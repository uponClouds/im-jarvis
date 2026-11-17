import { readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { describePlaybookEdit, isPaused, looksLikeCredential, playbookLimits, redact } from '@im-jarvis/kernel';
import type { PlaybookEdit, PlaybookNote, RuleTrigger, Store, WaitSpec } from '@im-jarvis/kernel';
import { parseConfig } from './config.ts';
import { editableSettings, playbookPaths, versionOf } from './panelEdit.ts';
import { learnedPlaybookFile } from './playbook.ts';
import type { JarvisConfig } from './config.ts';
import { assessHealth } from './health.ts';
import type { HealthReport } from './health.ts';

/**
 * The local read-only panel's view of Jarvis: settings, playbooks, watched
 * conversations, rules, open work and recent audit. Counts and metadata only
 * for conversations: no message bodies, no drafts, no worker briefs or
 * reports, and anything that looks like a credential is hidden.
 */

const day = 24 * 60 * 60_000;
const hidden = '[疑似凭据，已隐藏]';

/** Free text shown on the panel, with credentials hidden. */
const safe = (text: string): string => (looksLikeCredential(text) ? hidden : text);

/** Whether a config path takes effect while Jarvis runs, or only after a restart (mirrors `reload.ts`). */
export function configApplies(path: string): 'live' | 'restart' {
  if (path === 'conversations' || path.startsWith('conversations.')) return 'live';
  const setting = editableSettings.find((candidate) => path === candidate.path || path.startsWith(`${candidate.path}.`));
  return setting?.applies ?? 'restart';
}

export interface PanelInput {
  store: Store;
  configFile: string;
  /** Null when the file cannot be read. */
  configText: string | null;
  playbook: { file: string; text: string | null };
  learned: { file: string; notes: PlaybookNote[] };
  /** Versions of the files as read, so edits can be refused when a file changed since. */
  versions?: { config: string; playbook: string; learned: string };
  now: number;
}

interface Setting {
  path: string;
  value: string;
  applies: 'live' | 'restart';
}

function scalar(value: unknown): string {
  if (typeof value === 'string') return safe(value);
  return value === null ? 'null' : String(value as number | boolean);
}

/** Flattens the YAML into dotted paths; conversations have their own section. */
function flatten(raw: unknown, prefix: string, out: Setting[]): void {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      if (path === 'conversations') continue;
      flatten(value, path, out);
    }
    return;
  }
  const value = Array.isArray(raw)
    ? raw.every((item) => typeof item !== 'object' || item === null)
      ? raw.map(scalar).join(', ')
      : safe(JSON.stringify(raw))
    : scalar(raw);
  out.push({ path: prefix, value, applies: configApplies(prefix) });
}

function describeTrigger(trigger: RuleTrigger): string {
  if (trigger.kind === 'daily') return `每天 ${trigger.at}`;
  if (trigger.kind === 'topic') return `话题「${trigger.topic}」有新消息`;
  return `GitHub ${trigger.events.join('/')}${trigger.repo === null ? '' : `（${trigger.repo}）`}`;
}

function describeWait(spec: WaitSpec): string {
  if (spec.kind === 'http_ok') return `等 ${spec.url} 返回正常`;
  return `${spec.kind === 'pr_merged' ? '等合并' : '等检查跑完'}：${spec.repo}#${spec.number}`;
}

function parseJson<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function panelData(input: PanelInput) {
  const { store, now } = input;
  const since = now - 7 * day;

  let config: JarvisConfig | null = null;
  let configError: string | null = null;
  const settings: Setting[] = [];
  if (input.configText === null) {
    configError = `找不到配置文件 ${input.configFile}`;
  } else {
    try {
      config = parseConfig(input.configText);
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }
    try {
      flatten(parse(input.configText) as unknown, '', settings);
    } catch { /* the parse error is already in configError */ }
  }
  const raw = input.configText === null ? null : input.configText.trim().split('\n').map(safe).join('\n');
  let editable: (Omit<(typeof editableSettings)[number], 'type'> & { type: unknown; value: unknown })[] = [];
  if (input.configText !== null && configError === null) {
    const js = parse(input.configText) as unknown;
    const at = (path: string): unknown => path.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), js);
    const clean = (value: unknown): unknown => {
      if (typeof value === 'string') return value.split('\n').map(safe).join('\n');
      if (Array.isArray(value)) return value.map(clean);
      if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]));
      return value;
    };
    editable = editableSettings.map((setting) => {
      const value = at(setting.path) ?? (setting.legacyPath === undefined ? undefined : at(setting.legacyPath));
      const shown = value === undefined ? null : setting.type.kind === 'yaml' ? clean(stringify(value).trimEnd()) : clean(value);
      return { ...setting, value: shown };
    });
  }
  const playbookText = input.playbook.text === null ? null : input.playbook.text.split('\n').map(safe).join('\n');

  const names = new Map<string, string>();
  for (const [id, entry] of config?.conversations.listed ?? []) names.set(id, entry.name);
  const nameOf = (id: string) => names.get(id) ?? '未列出的会话';

  const activity = new Map(store.conversationActivity(since).map((row) => [row.conversationId, row]));
  const listed = [...(config?.conversations.listed ?? [])].map(([id, entry]) => {
    const seen = activity.get(id);
    return { id, name: entry.name, kind: entry.kind, mode: entry.mode ?? config?.mode ?? 'ask', ownMode: entry.mode ?? null, messages: seen?.messages ?? 0, requests: seen?.requests ?? 0, lastAt: seen?.lastAt ?? null };
  });
  const others = [...activity.values()].filter((row) => !names.has(row.conversationId));

  const taskConversation = (taskId: string) => {
    const task = store.getTask(taskId);
    return task === null ? '未知' : nameOf(task.conversationId);
  };

  const pending = store.pendingApprovals();
  const uncertain = store.tasksInState('uncertain');
  const running = store.runningWorkerRuns();
  const health: HealthReport = assessHealth(store, now);

  const proposals = parseJson<{ items?: { edit: PlaybookEdit; source: string }[] }>(store.getSetting('playbook.proposals'))?.items ?? [];
  const rules = store.rules();
  const ruleText = new Map(rules.map((rule) => [rule.id, rule.text]));

  return {
    generatedAt: now,
    overview: {
      health,
      paused: isPaused(store),
      mode: config?.mode ?? null,
      reportAllDecisions: config?.reportAllDecisions ?? null,
      watched: listed.length,
      allP2p: config?.conversations.allP2p !== null && config?.conversations.allP2p !== undefined,
      pendingApprovals: pending.length,
      openTasks: store.tasksInState('open').length + store.tasksInState('working').length,
      waitingTasks: store.tasksInState('waiting_owner').length,
      uncertainTasks: uncertain.length,
      runningWorkers: running.length,
      openTickets: store.openTickets().length,
      lease: store.leaseInfo(),
    },
    versions: input.versions ?? null,
    config: { file: input.configFile, error: configError, raw, settings, editable },
    playbook: {
      file: input.playbook.file,
      text: playbookText,
      /** False when a line had to be hidden: saving the shown text would lose it. */
      editable: playbookText === input.playbook.text,
      learnedFile: input.learned.file,
      learned: input.learned.notes.map((note) => ({ id: note.id, text: safe(note.text), hidden: looksLikeCredential(note.text) })),
      proposals: proposals.map((item) => ({ text: safe(describePlaybookEdit(item.edit, input.learned.notes)), source: item.source })),
      limits: playbookLimits,
    },
    conversations: {
      listed,
      allP2p: config?.conversations.allP2p === null || config === null ? null : { mode: config.conversations.allP2p.mode ?? config.mode, excluded: config.conversations.allP2p.exclude.length },
      others: { conversations: others.length, messages: others.reduce((sum, row) => sum + row.messages, 0) },
    },
    rules: rules.map((rule) => ({ id: rule.id, text: safe(rule.text), trigger: describeTrigger(rule.trigger), mode: rule.mode, firedCount: rule.firedCount, firedDay: rule.firedDay, createdAt: rule.createdAt })),
    ruleRuns: store.ruleRuns(since).map((run) => ({ rule: safe(ruleText.get(run.ruleId) ?? '已删除的规则'), state: run.state, mode: run.mode, summary: run.summary === null ? null : safe(run.summary), createdAt: run.createdAt })),
    work: {
      tickets: [...new Map([...store.openTickets(), ...store.ticketsCreatedSince(since)].map((ticket) => [ticket.id, ticket])).values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((ticket) => ({ id: ticket.id, title: safe(ticket.title), state: ticket.state, source: ticket.basis.source, createdAt: ticket.createdAt, updatedAt: ticket.updatedAt })),
      approvals: pending.map((approval) => ({ kind: approval.kind, conversation: taskConversation(approval.taskId), taskId: approval.taskId, createdAt: approval.createdAt, expiresAt: approval.expiresAt })),
      readGrants: store.settingsWithPrefix('read.grant.').map(({ key, value }) => ({
        taskId: key.slice('read.grant.'.length),
        conversations: (parseJson<unknown[]>(value) ?? []).filter((id): id is string => typeof id === 'string').map(nameOf),
      })),
      followUps: store.openFollowUps().map((followUp) => ({ what: followUp.what === null ? null : safe(followUp.what), dueAt: followUp.dueAt })),
      waits: store.openWaits().map((wait) => ({ what: safe(describeWait(wait.spec)), deadlineAt: wait.deadlineAt, checkedAt: wait.checkedAt })),
      uncertain: uncertain.map((task) => ({ taskId: task.id, conversation: nameOf(task.conversationId), outcome: task.outcome, updatedAt: task.updatedAt })),
      workerRuns: store.recentWorkerRuns(20).map((run) => ({ worker: run.worker, repo: run.repo, status: run.status, conversation: taskConversation(run.taskId), createdAt: run.createdAt, finishedAt: run.finishedAt })),
    },
    topics: store.topics().map((topic) => ({
      name: topic.name,
      conversations: topic.conversations.map(nameOf),
      repos: topic.repos,
      keywords: topic.keywords,
      facts: store.topicFacts(topic.id, 10).map((fact) => ({ text: safe(fact.text), createdAt: fact.createdAt })),
    })),
    stats: { tasks: store.taskStateCounts(since), approvals: store.approvalStats(since) },
    audit: store.auditLog(200).map((record) => ({ seq: record.seq, at: record.at, type: record.type, taskId: record.taskId, data: redact(record.data) })),
  };
}

export type PanelData = ReturnType<typeof panelData>;

/**
 * Reads the config and both playbooks afresh for each panel request, with
 * their versions; the playbook lives where the config says, else next to the
 * config file.
 */
export function createPanelLoader(store: Store, configFile: string, clock: () => number = Date.now): () => PanelData {
  const read = (path: string): string | null => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  };
  return () => {
    const configText = read(configFile);
    const paths = playbookPaths(configFile);
    const playbookRaw = read(paths.playbook);
    const learnedRaw = read(paths.learned);
    return panelData({
      store,
      configFile,
      configText,
      playbook: { file: paths.playbook, text: playbookRaw === null || playbookRaw.trim() === '' ? null : playbookRaw.replace(/\n$/u, '') },
      learned: { file: paths.learned, notes: learnedPlaybookFile(paths.learned).notes() },
      versions: { config: versionOf(configText), playbook: versionOf(playbookRaw), learned: versionOf(learnedRaw) },
      now: clock(),
    });
  };
}
