// Jarvis panel. Renders with DOM APIs only (textContent, never innerHTML).
'use strict';

const tabs = [
  ['overview', '概览', 'Jarvis 现在怎么样、有什么等你。'],
  ['config', '配置', '在这里改 config.yaml。标着「实时生效」的保存后约 10 秒内生效；其余保存后点「重启 Jarvis」生效。'],
  ['playbook', '手册', '告诉 Jarvis 去哪查什么。你的手册和它学到的条目，每一轮都会交给大脑。'],
  ['conversations', '会话', '监听哪些会话、每个会话用什么模式，以及最近 7 天的活跃度。'],
  ['rules', '规则', '你在 Bot 私聊里定下的主动规则，以及它们最近的触发。'],
  ['work', '事项', '待审批、读取授权、提醒、等待中的条件和 Agent 的运行记录。'],
  ['topics', '话题', '长期跟进的工作领域，以及 Jarvis 记下的事实。'],
  ['audit', '审计', '每次对外动作、审批和设置变化。正文和令牌在写入时已去掉。'],
];
const tabNames = new Set(tabs.map(([id]) => id));

const labels = {
  health: { ok: '运行正常', stalled: '卡住了', lost: '不在运行' },
  kind: { p2p: '私聊', group: '群聊' },
  approval: { reply: '回复', clarify: '补充信息', action: '操作', read: '读取会话' },
  approvalStatus: { pending: '待审批', approved: '已同意', rejected: '已拒绝', expired: '已过期', cancelled: '已作废', superseded: '已替换' },
  task: { open: '待处理', working: '处理中', waiting_owner: '等你', done: '完成', failed: '失败', uncertain: '结果不明' },
  ticket: { open: '进行中', ended: '已结束', stopped: '已停止' },
  ruleMode: { shadow: '只记录', confirm: '要确认', auto: '自动' },
  ruleRun: { queued: '排队', running: '运行中', shadow: '只记录', proposed: '待你确认', approved: '已同意', declined: '已拒绝', done: '完成', refused: '被拒', failed: '失败' },
  worker: { running: '运行中', succeeded: '成功', failed: '失败' },
  source: { lark: '飞书', owner: '你', github: 'GitHub' },
  applies: { live: '实时生效', restart: '需重启' },
};
const label = (group, key) => (labels[group] && labels[group][key]) || String(key);

let token = sessionStorage.getItem('jarvis-panel-token');
let current = 'overview';
let data = null;
let auditFilter = '';
/** Unsaved settings: path → value. */
let draft = new Map();
/** Unsaved playbook text, or null. */
let playbookDraft = null;
/** The learned note being edited, or null. */
let editingNote = null;
/** Discovered MCP tools per server index during this panel session: index -> { loading, tools, error }. */
const mcpProbeState = new Map();
/** Unsubmitted text in the quick MCP paste-import box. */
let mcpImportText = '';
/** Local Claude/Codex scan state for one-click import. */
const localMcpState = {
  scanning: false,
  importing: false,
  scanned: false,
  items: [],
  selected: new Set(),
  result: null,
  error: null,
};

const dirty = () => draft.size > 0 || playbookDraft !== null || editingNote !== null || [...mcpProbeState.values()].some((s) => s.loading) || localMcpState.importing;

/** A token in the address (a fresh `jarvis ui` link) replaces the stored one; a tab name opens that tab. */
function readHash() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash.length >= 16 && !tabNames.has(hash)) {
    token = hash;
    sessionStorage.setItem('jarvis-panel-token', token);
    history.replaceState(null, '', `${location.pathname}#${current}`);
    return true;
  }
  if (tabNames.has(hash)) current = hash;
  return false;
}
readHash();

// -- helpers -------------------------------------------------------------------

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'value') node.value = value;
    else if (key === 'checked') node.checked = Boolean(value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const pad = (n) => String(n).padStart(2, '0');
function time(ms) {
  if (ms === null || ms === undefined) return '—';
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function ago(ms) {
  const diff = Date.now() - ms;
  const m = Math.round(Math.abs(diff) / 60000);
  if (m < 1) return '刚刚';
  const text = m < 60 ? `${m} 分钟` : m < 1440 ? `${Math.round(m / 60)} 小时` : `${Math.round(m / 1440)} 天`;
  return diff < 0 ? `${text}后` : `${text}前`;
}
function when(ms) {
  if (ms === null || ms === undefined) return h('span', { class: 'empty' }, '—');
  return h('span', { class: 'when', title: new Date(ms).toLocaleString() }, time(ms), h('span', { class: 'rel' }, ` · ${ago(ms)}`));
}

const badge = (text, tone) => h('span', { class: `badge ${tone || ''}` }, text);
const empty = (text) => h('p', { class: 'empty' }, text || '没有');
const note = (text) => h('p', { class: 'note' }, text);

function sheet(title, count, ...children) {
  return h('section', { class: 'sheet' },
    h('div', { class: 'sheet-head' }, h('h2', {}, title, count === null || count === undefined ? null : h('span', { class: 'n' }, String(count)))),
    ...children);
}

function table(headers, rows, emptyText) {
  if (rows.length === 0) return empty(emptyText);
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((head) => h('th', {}, head)))),
    h('tbody', {}, rows.map((row) => h('tr', {}, row.map((cell) => h('td', {}, cell)))))));
}

function tile(name, value, tone, hint) {
  return h('div', { class: `tile ${tone || ''}` }, h('div', { class: 'tile-value' }, String(value)), h('div', { class: 'tile-name' }, name), hint ? h('div', { class: 'tile-hint' }, hint) : null);
}

function seg(options, value, onpick) {
  return h('div', { class: 'seg' }, options.map(([key, text]) => h('button', {
    type: 'button',
    class: `${key === value ? 'on' : ''} ${key === 'auto' ? 'auto' : ''}`,
    onclick: () => { if (key !== value) onpick(key); },
  }, text)));
}

let toastTimer = null;
function toast(text, error) {
  const node = document.getElementById('toast');
  node.textContent = text;
  node.className = `toast show ${error ? 'error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.className = 'toast'; }, error ? 7000 : 4000);
}

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
  let reply = {};
  try { reply = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(reply.error || `保存失败（${res.status}）`);
  return reply;
}

async function save(path, body, done) {
  try {
    await post(path, body);
    toast(done);
    return true;
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), true);
    return false;
  }
}

const confirmAuto = (what) => window.confirm(`把${what}改成 auto？\n\nauto 下，Jarvis 把握足够时会以你的身份直接发送回复，不再逐条等你确认。`);

// -- overview --------------------------------------------------------------------

function overview(d) {
  const o = d.overview;
  const tone = { ok: 'good', stalled: 'warn', lost: 'bad' }[o.health.status];
  return [
    restartBanner(),
    sheet('运行', null,
      h('div', { class: 'tiles' },
        tile('健康', label('health', o.health.status), tone),
        tile('开关', o.paused ? '已暂停' : '运行中', o.paused ? 'warn' : 'good'),
        tile('模式', o.mode || '—', o.mode === 'auto' ? 'warn' : '', o.mode === 'auto' ? '把握足够时自动发送' : '每条回复都等你确认'),
        tile('监听会话', o.watched + (o.allP2p ? ' +' : ''), '', o.allP2p ? '另有全部私聊' : ''),
        tile('决策播报', o.reportAllDecisions === null ? '—' : o.reportAllDecisions ? '开' : '关'),
      ),
      h('ul', { class: 'list' },
        o.health.reasons.map((r) => h('li', { class: 'alert' }, r)),
        o.health.facts.map((f) => h('li', {}, f)),
        h('li', {}, o.lease ? `单实例锁：${o.lease.holder}，到期 ${time(o.lease.expiresAt)}` : '单实例锁：无')),
    ),
    sheet('现在要关注的', null,
      h('div', { class: 'tiles' },
        tile('待审批', o.pendingApprovals, o.pendingApprovals > 0 ? 'warn' : ''),
        tile('等你的任务', o.waitingTasks, o.waitingTasks > 0 ? 'warn' : ''),
        tile('待处理 / 处理中', o.openTasks),
        tile('结果不明', o.uncertainTasks, o.uncertainTasks > 0 ? 'bad' : '', o.uncertainTasks > 0 ? '用 jarvis resolve 确认' : ''),
        tile('运行中的 Agent', o.runningWorkers),
        tile('进行中的事项', o.openTickets),
      ),
    ),
    h('div', { class: 'grid2' },
      sheet('最近 7 天的任务', null, table(['状态', '数量'], Object.entries(d.stats.tasks).map(([state, n]) => [label('task', state), n]))),
      sheet('最近 7 天的审批', null, table(['类型', '结果', '数量'], d.stats.approvals.map((a) => [label('approval', a.kind), label('approvalStatus', a.status), a.count]))),
    ),
  ];
}

// -- config ----------------------------------------------------------------------

function settingValue(setting) {
  return draft.has(setting.path) ? draft.get(setting.path) : setting.value;
}

function setDraft(setting, value) {
  const same = JSON.stringify(value) === JSON.stringify(setting.value);
  if (same) draft.delete(setting.path); else draft.set(setting.path, value);
  render();
}

function textValue(setting, shown) {
  const kind = setting.type.kind;
  if (shown === null || shown === undefined) return '';
  if (kind === 'list') return shown.join(kind === 'list' && shown.some((item) => item.length > 30) ? '\n' : ', ');
  if (kind === 'map') return Object.entries(shown).map(([key, value]) => `${key} = ${value}`).join('\n');
  return String(shown);
}

function parseText(setting, raw) {
  const kind = setting.type.kind;
  const text = raw.trim();
  if (text === '') return setting.optional ? null : kind === 'list' ? [] : '';
  if (kind === 'list') return text.split(/[,，\n]/u).map((item) => item.trim()).filter(Boolean);
  if (kind === 'map') {
    const out = {};
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      const at = line.indexOf('=');
      if (at < 0) throw new Error(`「${line.trim()}」缺少 =`);
      out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return out;
  }
  return kind === 'text' || kind === 'yaml' ? raw : text;
}

const wide = (setting) => ['text', 'map', 'yaml', 'mcp_servers'].includes(setting.type.kind) || (setting.type.kind === 'list' && (settingValue(setting) || setting.fallback || []).some((item) => String(item).length > 30));

function cloneMcpServers(list) {
  return (Array.isArray(list) ? list : []).map((server) => ({
    id: typeof server.id === 'string' ? server.id : '',
    transport: server.transport === 'http' ? 'http' : server.transport === 'stdio' ? 'stdio' : (server.url !== undefined ? 'http' : 'stdio'),
    ...(server.command !== undefined ? { command: server.command } : {}),
    ...(Array.isArray(server.args) ? { args: [...server.args] } : {}),
    ...(Array.isArray(server.env_keys) ? { env_keys: [...server.env_keys] } : {}),
    ...(server.url !== undefined ? { url: server.url } : {}),
    ...(server.headers_env && typeof server.headers_env === 'object' ? { headers_env: { ...server.headers_env } } : {}),
    ...(server.timeout_seconds !== undefined ? { timeout_seconds: server.timeout_seconds } : {}),
    tools: server.tools && typeof server.tools === 'object'
      ? Object.fromEntries(Object.entries(server.tools).map(([k, v]) => [k, { ...(v || {}) }]))
      : {},
  }));
}

const mcpReadOnlyHint = /(?:^|[_.-])(get|list|search|read|query|fetch|describe|find|check|status|view|show|inspect|lookup|count|stats|detail|details|info|ping)(?:$|[_.-])/iu;
const mcpWriteHint = /(?:^|[_.-])(create|add|new|update|edit|modify|patch|set|put|post|delete|remove|drop|approve|reject|send|reply|merge|close|cancel|submit|write|run|exec|execute|trigger|deploy|publish|grant|revoke)(?:$|[_.-])/iu;

function isLikelyReadOnlyTool(name) {
  return mcpReadOnlyHint.test(name) && !mcpWriteHint.test(name);
}

function slugMcpId(raw, fallback) {
  const clean = String(raw || '').toLowerCase().replace(/^@[^/]+\//u, '').replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32);
  return /^[a-z0-9][a-z0-9_-]{0,31}$/u.test(clean) ? clean : fallback;
}

function splitCommandLine(line) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/u.test(ch)) {
      if (cur !== '') { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur !== '') tokens.push(cur);
  return tokens;
}

function parseMcpQuickImport(rawText, existingIds) {
  const trimmed = rawText.trim().replace(/^```(?:json|sh|bash)?\s*/iu, '').replace(/\s*```$/u, '').trim();
  if (trimmed === '') throw new Error('请粘贴 MCP JSON 配置、HTTP 地址或启动命令');
  const extractedEnvKeys = [];
  const warnings = [];
  const nextId = (preferred) => {
    const base = slugMcpId(preferred, 'mcp-server');
    if (!existingIds.has(base)) { existingIds.add(base); return base; }
    for (let n = 2; n < 50; n += 1) {
      const candidate = `${base.slice(0, 28)}-${n}`;
      if (!existingIds.has(candidate)) { existingIds.add(candidate); return candidate; }
    }
    return base;
  };

  const fromSpec = (idHint, spec) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('MCP 配置项格式不对');
    if (typeof spec.url === 'string' && spec.url.trim() !== '') {
      const url = spec.url.trim();
      let hostHint = idHint;
      if (!hostHint) {
        try { hostHint = new URL(url).hostname.split('.')[0]; } catch { hostHint = 'http-mcp'; }
      }
      const headersEnv = {};
      if (spec.headers_env && typeof spec.headers_env === 'object') {
        for (const [k, v] of Object.entries(spec.headers_env)) {
          if (typeof v === 'string' && v.trim() !== '') headersEnv[k] = v.trim();
        }
      }
      if (spec.headers && typeof spec.headers === 'object' && Object.keys(spec.headers).length > 0) {
        warnings.push('检测到 HTTP headers，未写入明文值；如需鉴权请在「高级选项」用 headers_env 指向环境变量名');
      }
      return {
        id: nextId(hostHint),
        transport: 'http',
        url,
        ...(Object.keys(headersEnv).length > 0 ? { headers_env: headersEnv } : {}),
        timeout_seconds: 30,
        tools: {},
      };
    }
    if (typeof spec.command === 'string' && spec.command.trim() !== '') {
      const args = Array.isArray(spec.args) ? spec.args.filter((a) => typeof a === 'string' && a.trim() !== '') : [];
      const envKeys = new Set(Array.isArray(spec.env_keys) ? spec.env_keys.filter((k) => typeof k === 'string' && /^[A-Z_][A-Z0-9_]{0,63}$/u.test(k)) : []);
      if (spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) {
        for (const key of Object.keys(spec.env)) {
          if (/^[A-Z_][A-Z0-9_]{0,63}$/u.test(key)) {
            envKeys.add(key);
            extractedEnvKeys.push(key);
          }
        }
      }
      const pkgArg = args.find((a) => !a.startsWith('-'));
      return {
        id: nextId(idHint || pkgArg || spec.command.split('/').pop()),
        transport: 'stdio',
        command: spec.command.trim(),
        ...(args.length > 0 ? { args } : {}),
        ...(envKeys.size > 0 ? { env_keys: [...envKeys] } : {}),
        timeout_seconds: 30,
        tools: {},
      };
    }
    throw new Error('缺少 command 或 url 字段');
  };

  // 1) JSON format: { mcpServers: { ... } }, { name: { command/url } }, or { command/url }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { throw new Error('JSON 格式有误，请检查括号与引号'); }
    const servers = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) servers.push(fromSpec(item && item.id, item));
    } else if (parsed && typeof parsed === 'object') {
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
        for (const [name, spec] of Object.entries(parsed.mcpServers)) servers.push(fromSpec(name, spec));
      } else if (typeof parsed.command === 'string' || typeof parsed.url === 'string') {
        servers.push(fromSpec(parsed.id, parsed));
      } else {
        for (const [name, spec] of Object.entries(parsed)) {
          if (spec && typeof spec === 'object' && (typeof spec.command === 'string' || typeof spec.url === 'string')) {
            servers.push(fromSpec(name, spec));
          }
        }
      }
    }
    if (servers.length === 0) throw new Error('未在 JSON 中找到包含 command 或 url 的 MCP 配置');
    return { servers, extractedEnvKeys: [...new Set(extractedEnvKeys)], warnings };
  }

  // 2) Single HTTP URL
  if (/^https?:\/\/\S+$/iu.test(trimmed)) {
    return { servers: [fromSpec('', { url: trimmed })], extractedEnvKeys, warnings };
  }

  // 3) Shell command line (e.g. `npx -y @org/some-mcp --readonly`)
  const tokens = splitCommandLine(trimmed.replace(/\s*\n\s*/gu, ' '));
  if (tokens.length === 0) throw new Error('无法识别输入内容');
  return { servers: [fromSpec('', { command: tokens[0], args: tokens.slice(1) })], extractedEnvKeys, warnings };
}

function mcpServersControl(setting, shown) {
  const servers = cloneMcpServers(shown);
  const commit = (next) => {
    setDraft(setting, next.length === 0 ? null : next);
  };
  const updateAt = (index, mutator) => {
    const next = cloneMcpServers(servers);
    mutator(next[index]);
    commit(next);
  };
  const probeServer = async (index, server) => {
    mcpProbeState.set(index, { loading: true, tools: [], error: null });
    render();
    try {
      const reply = await post('/api/mcp-probe', {
        transport: server.transport,
        command: server.command || '',
        args: server.args || [],
        env_keys: server.env_keys || [],
        url: server.url || '',
        headers_env: server.headers_env || {},
        timeout_seconds: server.timeout_seconds || 15,
      });
      const tools = Array.isArray(reply.tools) ? reply.tools : [];
      mcpProbeState.set(index, { loading: false, tools, error: null });
      const roCount = tools.filter((t) => isLikelyReadOnlyTool(t.name)).length;
      toast(`已连接，发现 ${tools.length} 个工具（其中 ${roCount} 个只读）；可一键全选只读工具`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      mcpProbeState.set(index, { loading: false, tools: [], error: msg });
      toast(msg, true);
    }
    render();
  };

  const handleQuickImport = async () => {
    try {
      const existingIds = new Set(servers.map((s) => s.id).filter(Boolean));
      const { servers: imported, extractedEnvKeys, warnings } = parseMcpQuickImport(mcpImportText, existingIds);
      const startIndex = servers.length;
      const next = [...cloneMcpServers(servers), ...imported];
      mcpImportText = '';
      commit(next);
      if (extractedEnvKeys.length > 0) {
        toast(`已导入 ${imported.length} 个 MCP（仅提取环境变量名 ${extractedEnvKeys.join(', ')}，密钥请存入钥匙串）`);
      } else if (warnings.length > 0) {
        toast(warnings[0], true);
      } else {
        toast(`已导入 ${imported.length} 个 MCP，正在连接拉取工具列表…`);
      }
      if (imported.length === 1) {
        await probeServer(startIndex, imported[0]);
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), true);
    }
  };

  const renderToolRow = (serverIndex, toolName, policy) => {
    const riskVal = policy.risk === 0 || policy.risk === 1 || policy.risk === 2 ? String(policy.risk) : '0';
    const scopeVal = policy.scope === 'all' ? 'all' : 'owner';
    return h('div', { class: 'mcp-tool-row' },
      h('input', {
        type: 'text',
        class: 'mcp-tool-name mono',
        value: toolName,
        placeholder: '远端工具名',
        onchange: (e) => {
          const renamed = e.target.value.trim();
          if (renamed === '' || renamed === toolName) { render(); return; }
          updateAt(serverIndex, (srv) => {
            if (srv.tools[renamed]) { toast(`工具「${renamed}」已存在`, true); return; }
            const entries = Object.entries(srv.tools).map(([k, v]) => (k === toolName ? [renamed, v] : [k, v]));
            srv.tools = Object.fromEntries(entries);
          });
        },
      }),
      h('select', {
        class: 'mcp-select',
        value: riskVal,
        onchange: (e) => updateAt(serverIndex, (srv) => { srv.tools[toolName].risk = Number(e.target.value); }),
      },
        h('option', { value: '0', selected: riskVal === '0' }, 'L0 只读'),
        h('option', { value: '1', selected: riskVal === '1' }, 'L1 低风险写'),
        h('option', { value: '2', selected: riskVal === '2' }, 'L2 需审批'),
      ),
      h('select', {
        class: 'mcp-select',
        value: scopeVal,
        onchange: (e) => updateAt(serverIndex, (srv) => { srv.tools[toolName].scope = e.target.value; }),
      },
        h('option', { value: 'owner', selected: scopeVal === 'owner' }, '仅主人'),
        h('option', { value: 'all', selected: scopeVal === 'all' }, '全部会话'),
      ),
      h('button', {
        type: 'button',
        class: 'btn danger small',
        title: '移出白名单',
        onclick: () => updateAt(serverIndex, (srv) => { delete srv.tools[toolName]; }),
      }, '×'),
    );
  };

  const renderServer = (server, index) => {
    const isHttp = server.transport === 'http';
    const probe = mcpProbeState.get(index) || null;
    const toolEntries = Object.entries(server.tools || {});
    const argsText = (server.args || []).join(' ');
    const envKeysText = (server.env_keys || []).join(', ');
    const headersText = Object.entries(server.headers_env || {}).map(([k, v]) => `${k} = ${v}`).join('\n');
    const discoveredTools = (probe && probe.tools) || [];
    const readOnlyTools = discoveredTools.filter((t) => isLikelyReadOnlyTool(t.name));
    const writeTools = discoveredTools.filter((t) => !isLikelyReadOnlyTool(t.name));

    const renderPick = (t, defaultRisk) => {
      const enabled = Boolean(server.tools && server.tools[t.name]);
      return h('label', { class: `mcp-pick ${enabled ? 'on' : ''}` },
        h('input', {
          type: 'checkbox',
          checked: enabled,
          onchange: (e) => updateAt(index, (srv) => {
            if (e.target.checked) {
              if (!srv.tools[t.name]) srv.tools[t.name] = { risk: defaultRisk, scope: 'owner', taints: true };
            } else {
              delete srv.tools[t.name];
            }
          }),
        }),
        h('code', {}, t.name),
        t.description ? h('span', { class: 'mcp-pick-desc' }, t.description) : null,
      );
    };

    const hasAdvanced = (server.env_keys && server.env_keys.length > 0)
      || (server.headers_env && Object.keys(server.headers_env).length > 0)
      || (server.timeout_seconds && server.timeout_seconds !== 30);

    return h('div', { class: 'mcp-card' },
      h('div', { class: 'mcp-head' },
        h('div', { class: 'mcp-head-left' },
          h('input', {
            type: 'text',
            class: 'mcp-id mono',
            value: server.id,
            placeholder: '服务器 ID（如 lark-office）',
            onchange: (e) => updateAt(index, (srv) => { srv.id = e.target.value.trim(); }),
          }),
          seg([['stdio', '本地命令'], ['http', 'HTTP']], server.transport, (picked) => {
            updateAt(index, (srv) => {
              srv.transport = picked;
              if (picked === 'stdio') {
                delete srv.url;
                delete srv.headers_env;
                if (srv.command === undefined) srv.command = '';
              } else {
                delete srv.command;
                delete srv.args;
                delete srv.env_keys;
                if (srv.url === undefined) srv.url = '';
              }
            });
            mcpProbeState.delete(index);
          }),
        ),
        h('div', { class: 'mcp-head-right' },
          h('button', {
            type: 'button',
            class: 'btn danger small',
            onclick: () => {
              if (!window.confirm(`删除外部 MCP「${server.id || '未命名'}」？`)) return;
              const next = cloneMcpServers(servers);
              next.splice(index, 1);
              mcpProbeState.clear();
              commit(next);
            },
          }, '删除'),
        ),
      ),
      isHttp
        ? h('div', { class: 'mcp-grid' },
          h('label', { class: 'mcp-field' },
            h('span', {}, '服务地址（URL）'),
            h('input', {
              type: 'text',
              class: 'mono',
              value: server.url || '',
              placeholder: 'https://mcp.example.com/v1',
              onchange: (e) => updateAt(index, (srv) => { srv.url = e.target.value.trim(); }),
            }),
          ),
        )
        : h('div', { class: 'mcp-grid' },
          h('label', { class: 'mcp-field' },
            h('span', {}, '启动命令'),
            h('input', {
              type: 'text',
              class: 'mono',
              value: server.command || '',
              placeholder: '如 npx 或 /usr/local/bin/lark-mcp',
              onchange: (e) => updateAt(index, (srv) => { srv.command = e.target.value.trim(); }),
            }),
          ),
          h('label', { class: 'mcp-field' },
            h('span', {}, '参数'),
            h('input', {
              type: 'text',
              class: 'mono',
              value: argsText,
              placeholder: '如 -y @org/mcp-server',
              onchange: (e) => {
                const parts = splitCommandLine(e.target.value.trim());
                updateAt(index, (srv) => {
                  if (parts.length === 0) delete srv.args;
                  else srv.args = parts;
                });
              },
            }),
          ),
        ),
      h('div', { class: 'mcp-tools-head' },
        h('span', { class: 'mcp-tools-title' }, `已勾选工具（${toolEntries.length}）`),
        h('div', { class: 'mcp-tools-actions' },
          h('button', {
            type: 'button',
            class: 'btn primary small',
            disabled: probe && probe.loading,
            onclick: () => probeServer(index, server),
          }, probe && probe.loading ? '连接中…' : '连接并拉取工具'),
          h('button', {
            type: 'button',
            class: 'btn ghost small',
            onclick: () => {
              const name = window.prompt('输入远端工具名（例如 approval_get）：');
              if (name === null) return;
              const clean = name.trim();
              if (clean === '') return;
              updateAt(index, (srv) => {
                if (!srv.tools[clean]) srv.tools[clean] = { risk: isLikelyReadOnlyTool(clean) ? 0 : 2, scope: 'owner', taints: true };
              });
            },
          }, '+ 手动加工具'),
        ),
      ),
      probe && probe.error ? h('div', { class: 'banner bad mcp-probe-msg' }, probe.error) : null,
      discoveredTools.length > 0
        ? h('div', { class: 'mcp-discovered' },
          h('div', { class: 'mcp-discovered-head' },
            h('span', {}, `发现 ${discoveredTools.length} 个工具（只读 ${readOnlyTools.length} / 写操作 ${writeTools.length}）`),
            h('div', { class: 'mcp-tools-actions' },
              readOnlyTools.length > 0 ? h('button', {
                type: 'button',
                class: 'btn ghost small',
                onclick: () => updateAt(index, (srv) => {
                  for (const t of readOnlyTools) {
                    if (!srv.tools[t.name]) srv.tools[t.name] = { risk: 0, scope: 'owner', taints: true };
                  }
                }),
              }, `一键全选只读（${readOnlyTools.length}）`) : null,
              h('button', { type: 'button', class: 'link', onclick: () => { mcpProbeState.delete(index); render(); } }, '收起'),
            ),
          ),
          readOnlyTools.length > 0
            ? h('div', { class: 'mcp-discovered-list' }, readOnlyTools.map((t) => renderPick(t, 0)))
            : null,
          writeTools.length > 0
            ? h('details', { class: 'mcp-write-group', open: readOnlyTools.length === 0 || undefined },
              h('summary', {}, `写操作 / 其他工具（${writeTools.length}，勾选后默认 L2 需你点卡审批）`),
              h('div', { class: 'mcp-discovered-list' }, writeTools.map((t) => renderPick(t, 2))),
            )
            : null,
        )
        : null,
      toolEntries.length === 0
        ? h('p', { class: 'empty' }, '点「连接并拉取工具」即可一键勾选；保存前至少勾选 1 个工具。')
        : h('div', { class: 'mcp-tools-list' }, toolEntries.map(([name, policy]) => renderToolRow(index, name, policy))),
      h('details', { class: 'mcp-adv', open: hasAdvanced || undefined },
        h('summary', {}, '高级选项（密钥环境变量 / 超时）'),
        h('div', { class: 'mcp-grid' },
          isHttp
            ? h('label', { class: 'mcp-field' },
              h('span', {}, '认证头 → 环境变量名（每行 Header = ENV_VAR）'),
              h('textarea', {
                class: 'small-area mono',
                rows: 2,
                value: headersText,
                placeholder: 'Authorization = DOCS_MCP_TOKEN',
                onchange: (e) => {
                  const out = {};
                  for (const line of e.target.value.split('\n')) {
                    if (line.trim() === '') continue;
                    const at = line.indexOf('=');
                    if (at < 0) { toast(`「${line.trim()}」缺少 =`, true); return; }
                    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
                  }
                  updateAt(index, (srv) => {
                    if (Object.keys(out).length === 0) delete srv.headers_env;
                    else srv.headers_env = out;
                  });
                },
              }),
            )
            : h('label', { class: 'mcp-field' },
              h('span', {}, '透传环境变量名（逗号分隔，密钥值放钥匙串）'),
              h('input', {
                type: 'text',
                class: 'mono',
                value: envKeysText,
                placeholder: '如 LARK_OFFICE_TOKEN',
                onchange: (e) => {
                  const keys = e.target.value.split(/[,，\s]+/u).map((x) => x.trim()).filter(Boolean);
                  updateAt(index, (srv) => {
                    if (keys.length === 0) delete srv.env_keys;
                    else srv.env_keys = keys;
                  });
                },
              }),
            ),
          h('label', { class: 'mcp-field' },
            h('span', {}, '超时（1–120 秒，默认 30）'),
            h('input', {
              type: 'number',
              min: 1,
              max: 120,
              value: String(server.timeout_seconds || 30),
              onchange: (e) => {
                const n = Number(e.target.value);
                if (!Number.isFinite(n) || n < 1 || n > 120) { toast('超时要在 1–120 秒之间', true); render(); return; }
                updateAt(index, (srv) => { srv.timeout_seconds = n; });
              },
            }),
          ),
        ),
      ),
    );
  };

  const handleScanLocal = async () => {
    localMcpState.scanning = true;
    localMcpState.error = null;
    localMcpState.result = null;
    render();
    try {
      const reply = await post('/api/mcp-import-scan', {});
      const items = Array.isArray(reply.items) ? reply.items : [];
      localMcpState.items = items;
      localMcpState.scanned = true;
      localMcpState.selected = new Set(
        items
          .filter((item) => !item.alreadyConfigured && !item.disabled && !item.unsupportedReason)
          .map((item) => item.sourceKey),
      );
      toast(items.length === 0 ? '未在本地 Claude / Codex / Cursor / Antigravity 配置中发现 MCP' : `扫描到 ${items.length} 个本地 MCP（仅读取配置结构，未读取登录凭据）`);
    } catch (error) {
      localMcpState.error = error instanceof Error ? error.message : String(error);
      toast(localMcpState.error, true);
    } finally {
      localMcpState.scanning = false;
      render();
    }
  };

  const handleImportLocal = async () => {
    const sourceKeys = [...localMcpState.selected];
    if (sourceKeys.length === 0) {
      toast('请至少勾选 1 个本地 MCP', true);
      return;
    }
    if (draft.size > 0) {
      toast('你有尚未保存的配置修改，请先保存或撤销后再导入本地 MCP', true);
      return;
    }
    localMcpState.importing = true;
    localMcpState.error = null;
    localMcpState.result = null;
    render();
    try {
      const reply = await post('/api/mcp-import-apply', {
        version: data.versions.config,
        sourceKeys,
      });
      localMcpState.result = {
        imported: Array.isArray(reply.imported) ? reply.imported : [],
        manualPick: Array.isArray(reply.manualPick) ? reply.manualPick : [],
        needsOAuth: Array.isArray(reply.needsOAuth) ? reply.needsOAuth : [],
        failed: Array.isArray(reply.failed) ? reply.failed : [],
      };
      if (localMcpState.result.imported.length > 0) {
        toast(`已导入 ${localMcpState.result.imported.length} 个 MCP 并将在几秒内热加载生效（无需重启）`);
        await load();
        const fresh = await post('/api/mcp-import-scan', {});
        localMcpState.items = Array.isArray(fresh.items) ? fresh.items : [];
        localMcpState.selected = new Set(
          localMcpState.items
            .filter((item) => !item.alreadyConfigured && !item.disabled && !item.unsupportedReason)
            .map((item) => item.sourceKey),
        );
      } else if (localMcpState.result.manualPick.length > 0) {
        toast(`${localMcpState.result.manualPick.length} 个 MCP 连接成功但只有非只读工具，可点下方按钮载入后手动勾选`);
      } else if (localMcpState.result.needsOAuth.length > 0) {
        toast(`${localMcpState.result.needsOAuth.length} 个远程 MCP 需要独立 OAuth 授权`, true);
      } else {
        toast('没有成功导入的 MCP，请查看下方详情', true);
      }
    } catch (error) {
      localMcpState.error = error instanceof Error ? error.message : String(error);
      toast(localMcpState.error, true);
    } finally {
      localMcpState.importing = false;
      render();
    }
  };

  const handleLoadManualPick = async (item) => {
    try {
      let baseServers = cloneMcpServers(servers);
      if (item.hasSecretsToMigrate) {
        if (draft.size > 0) {
          toast('同步环境变量到钥匙串前，请先保存或撤销当前未保存的配置修改', true);
          return;
        }
        const migrated = await post('/api/mcp-import-migrate-env', {
          version: data.versions.config,
          sourceKey: item.sourceKey,
          id: item.id,
        });
        await load();
        const reloadedSetting = data.config.editable.find((s) => s.path === setting.path);
        baseServers = cloneMcpServers(reloadedSetting ? (reloadedSetting.value ?? reloadedSetting.fallback ?? []) : []);
        const keys = Array.isArray(migrated.migratedKeys) ? migrated.migratedKeys : [];
        if (keys.length > 0) toast(`已同步 ${keys.length} 项环境变量到钥匙串，请在下方勾选要启用的工具后点保存`);
      }
      const existingIdx = baseServers.findIndex((s) => s.id === item.draftServer.id);
      const targetIndex = existingIdx >= 0 ? existingIdx : baseServers.length;
      if (existingIdx < 0) baseServers.push(item.draftServer);
      mcpProbeState.set(targetIndex, { loading: false, tools: item.discoveredTools || [], error: null });
      if (localMcpState.result?.manualPick) {
        localMcpState.result.manualPick = localMcpState.result.manualPick.filter((m) => m.sourceKey !== item.sourceKey);
      }
      commit(baseServers);
      if (!item.hasSecretsToMigrate) toast(`已将「${item.id}」载入下方，请勾选需要的工具后点保存`);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), true);
    }
  };

  const renderLocalAuthBadge = (item) => {
    if (item.alreadyConfigured) return h('span', { class: 'mcp-tag ok' }, '已接入');
    if (item.unsupportedReason) return h('span', { class: 'mcp-tag bad' }, '不支持');
    if (item.disabled) return h('span', { class: 'mcp-tag' }, '原配置已禁用');
    if (item.authNote === 'keychain-migrate') {
      const envCount = item.secretEnvKeys?.length || 0;
      const hdrCount = item.secretHeaderNames?.length || 0;
      const label = envCount === 0 ? `${hdrCount} 项认证头` : `${envCount + hdrCount} 项环境变量`;
      return h('span', { class: 'mcp-tag warn' }, `含 ${label}→自动存钥匙串`);
    }
    if (item.authNote === 'possible-oauth') return h('span', { class: 'mcp-tag warn' }, '可能需要 OAuth');
    if (item.authNote === 'env') return h('span', { class: 'mcp-tag' }, '复用环境变量');
    return h('span', { class: 'mcp-tag ok' }, '无密钥直连');
  };

  const renderLocalImportBox = () => h('div', { class: 'mcp-local-import' },
    h('div', { class: 'mcp-import-head' },
      h('span', { class: 'mcp-tools-title' }, '从本地 Agent 一键导入（推荐）'),
      h('span', { class: 'fine' }, '扫描 Claude / Claude 插件 / Codex / Cursor / Antigravity；自动启用只读工具，热加载生效（无需重启）'),
    ),
    h('div', { class: 'mcp-import-actions' },
      h('button', {
        type: 'button',
        class: 'btn primary small',
        disabled: localMcpState.scanning || localMcpState.importing,
        onclick: handleScanLocal,
      }, localMcpState.scanning ? '正在扫描…' : (localMcpState.scanned ? '重新扫描本地 Agent' : '扫描本地 Claude / Codex / Cursor')),
      localMcpState.scanned && localMcpState.items.length > 0 ? h('button', {
        type: 'button',
        class: 'btn ghost small',
        disabled: localMcpState.importing || localMcpState.selected.size === 0,
        onclick: handleImportLocal,
      }, localMcpState.importing ? '正在探测并导入…' : `导入所选（${localMcpState.selected.size}）并热生效`) : null,
    ),
    localMcpState.error ? h('p', { class: 'banner bad mcp-probe-msg' }, localMcpState.error) : null,
    localMcpState.scanned && localMcpState.items.length === 0
      ? h('p', { class: 'empty' }, '未在本地 Claude / Claude 插件 / Codex / Cursor / Antigravity 配置中发现 MCP。')
      : null,
    localMcpState.items.length > 0 ? h('div', { class: 'mcp-local-list' }, localMcpState.items.map((item) => {
      const blocked = item.alreadyConfigured || Boolean(item.unsupportedReason);
      const checked = localMcpState.selected.has(item.sourceKey);
      const target = item.transport === 'http'
        ? (item.url || '')
        : [item.command || '', ...(item.args || [])].join(' ');
      return h('label', { class: `mcp-local-row ${checked ? 'on' : ''} ${blocked ? 'disabled' : ''}` },
        h('input', {
          type: 'checkbox',
          checked,
          disabled: blocked || localMcpState.importing,
          onchange: (e) => {
            if (e.target.checked) localMcpState.selected.add(item.sourceKey);
            else localMcpState.selected.delete(item.sourceKey);
            render();
          },
        }),
        h('div', { class: 'mcp-local-info' },
          h('div', { class: 'mcp-local-title' },
            h('code', { class: 'mono' }, item.suggestedId),
            h('span', { class: 'mcp-tag' }, item.sourceLabel),
            h('span', { class: 'mcp-tag' }, item.transport),
            renderLocalAuthBadge(item),
          ),
          h('div', { class: 'mcp-local-target mono' }, item.unsupportedReason || target),
        ),
      );
    })) : null,
    localMcpState.result ? h('div', { class: 'mcp-local-result' },
      ...localMcpState.result.imported.map((item) => h('p', { class: 'banner ok mcp-probe-msg' },
        `✅ ${item.id}：已启用 ${item.tools.length}/${item.totalDiscovered} 个只读工具`
        + (item.migratedKeys.length > 0 ? `，已将 ${item.migratedKeys.join(', ')} 存入钥匙串` : '')
        + '（几秒内热生效）',
      )),
      ...(localMcpState.result.manualPick || []).map((item) => h('div', { class: 'banner warn mcp-manual-row' },
        h('span', {}, `⚠ ${item.id}：${item.reason}（${(item.discoveredTools || []).map((t) => t.name).slice(0, 5).join('、')}${(item.discoveredTools || []).length > 5 ? ' 等' : ''}）`),
        h('button', {
          type: 'button',
          class: 'btn ghost small',
          onclick: () => handleLoadManualPick(item),
        }, item.hasSecretsToMigrate ? '载入下方手动勾选（同步环境变量）' : '载入下方手动勾选'),
      )),
      ...localMcpState.result.needsOAuth.map((item) => h('p', { class: 'banner warn mcp-probe-msg' },
        `🔐 ${item.id}：${item.reason}`,
      )),
      ...localMcpState.result.failed.map((item) => h('p', { class: 'banner bad mcp-probe-msg' },
        `❌ ${item.id}：${item.reason}`,
      )),
    ) : null,
  );

  return h('div', { class: 'mcp-editor' },
    renderLocalImportBox(),
    h('div', { class: 'mcp-import' },
      h('div', { class: 'mcp-import-head' },
        h('span', { class: 'mcp-tools-title' }, '或直接粘贴配置 / 命令 / URL'),
        h('span', { class: 'fine' }, '支持 Cursor / Claude JSON、npx 命令或 HTTP 地址'),
      ),
      h('textarea', {
        class: 'small-area mono',
        rows: 3,
        value: mcpImportText,
        placeholder: '例如：{"mcpServers":{"lark-mcp":{"command":"npx","args":["-y","@larksuiteoapi/lark-mcp","mcp"]}}}\n或直接贴：npx -y @org/mcp-server  /  https://mcp.example.com/v1',
        oninput: (e) => { mcpImportText = e.target.value; },
      }),
      h('div', { class: 'mcp-import-actions' },
        h('button', { type: 'button', class: 'btn primary small', onclick: handleQuickImport }, '识别并拉取工具'),
        h('button', {
          type: 'button',
          class: 'btn ghost small',
          onclick: () => {
            const next = cloneMcpServers(servers);
            next.push({ id: '', transport: 'stdio', command: '', args: [], env_keys: [], timeout_seconds: 30, tools: {} });
            commit(next);
          },
        }, '+ 手动新建空白项'),
      ),
    ),
    servers.length === 0 ? empty('还没有配置外部 MCP。在上面粘贴一段 JSON 或命令即可 10 秒接入。') : servers.map(renderServer),
  );
}

function control(setting) {
  const value = settingValue(setting);
  const shown = value === null ? setting.fallback : value;
  const type = setting.type;
  if (type.kind === 'mcp_servers') {
    return mcpServersControl(setting, shown);
  }
  if (type.kind === 'enum') {
    return seg(type.options.map((o) => [o, o]), shown, (picked) => {
      if (setting.path === 'mode' && picked === 'auto' && !confirmAuto('全局模式')) return;
      setDraft(setting, picked);
    });
  }
  if (type.kind === 'boolean') {
    return h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: Boolean(shown), onchange: (e) => setDraft(setting, e.target.checked) }), h('span', {}));
  }
  if (type.kind === 'number') {
    return h('input', { type: 'number', step: 'any', min: type.min, max: type.max, value: shown === null ? '' : String(shown), onchange: (e) => {
      const n = Number(e.target.value);
      if (e.target.value.trim() === '' || !Number.isFinite(n)) { toast('请填数字', true); render(); return; }
      // The same range the config accepts: refused here, before anything is saved.
      if (n < type.min || n > type.max) { toast(`${setting.label}要在 ${type.min}–${type.max} 之间`, true); render(); return; }
      setDraft(setting, n);
    } });
  }
  const onchange = (e) => {
    try {
      setDraft(setting, parseText(setting, e.target.value));
    } catch (error) {
      toast(error.message, true);
    }
  };
  const text = textValue(setting, value === null ? (setting.type.kind === 'list' || setting.type.kind === 'map' ? null : setting.fallback) : value);
  const placeholder = value === null && setting.fallback !== null ? `默认：${textValue(setting, setting.fallback) || '空'}` : setting.optional ? '留空为默认' : '';
  if (wide(setting)) {
    return h('textarea', { class: `small-area ${setting.type.kind === 'yaml' || setting.type.kind === 'map' ? 'mono' : ''}`, value: text, placeholder, rows: Math.min(12, Math.max(3, text.split('\n').length + 1)), onchange });
  }
  return h('input', { type: 'text', value: text, placeholder, onchange });
}

function pendingRestart() {
  try { return JSON.parse(sessionStorage.getItem('jarvis-panel-restart') || '[]'); } catch { return []; }
}
function setPendingRestart(paths) {
  sessionStorage.setItem('jarvis-panel-restart', JSON.stringify(paths));
}

async function restartJarvis() {
  if (!window.confirm('重启 Jarvis？\n\n正在进行的处理会中断，launchd 会立刻把它拉起来，几秒后恢复。')) return;
  if (await save('/api/restart', {}, '已请求重启，几秒后恢复')) {
    setPendingRestart([]);
    render();
    setTimeout(() => load(), 6000);
  }
}

function restartBanner() {
  const paths = pendingRestart();
  if (paths.length === 0) return null;
  return h('div', { class: 'banner warn restart' },
    h('span', {}, `已保存，但这些设置要重启后才生效：${paths.join('、')}`),
    h('button', { type: 'button', class: 'btn primary small', onclick: restartJarvis }, '重启 Jarvis'));
}

async function saveSettings(d) {
  const edits = [...draft].map(([path, value]) => ({ path, value }));
  const settings = new Map(d.config.editable.map((s) => [s.path, s]));
  const risky = edits.map((e) => settings.get(e.path)).filter((s) => s && s.sensitive);
  if (risky.length > 0 && !window.confirm(`这些是敏感设置，确认要改？\n\n${risky.map((s) => `· ${s.label}：${s.sensitive}`).join('\n')}`)) return;
  if (draft.has('owner.open_id')) {
    const again = window.prompt('改 open_id 会改变谁是主人。请再输入一遍新的 open_id 确认：');
    if (again === null) return;
    if (again.trim() !== draft.get('owner.open_id')) { toast('两次输入的 open_id 不一致，没有保存', true); return; }
  }
  const restartPaths = edits.filter((e) => settings.get(e.path)?.applies === 'restart').map((e) => e.path);
  const message = restartPaths.length > 0 ? '已保存。其中有需重启的设置，点「重启 Jarvis」后生效' : '已保存。Jarvis 约 10 秒内读取新配置，并在 Bot 私聊告诉你结果';
  if (await save('/api/config', { version: d.versions.config, edits }, message)) {
    if (restartPaths.length > 0) setPendingRestart([...new Set([...pendingRestart(), ...restartPaths])]);
    draft = new Map();
    await load();
  }
}

function config(d) {
  const c = d.config;
  const editable = c.editable;
  const field = (setting) => {
    const value = settingValue(setting);
    const isDefault = value === null;
    const changed = draft.has(setting.path);
    return h('div', { class: `field ${changed ? 'dirty' : ''} ${wide(setting) ? 'block' : ''}` },
      h('div', {},
        h('div', { class: 'field-label' }, setting.label),
        setting.hint ? h('div', { class: 'field-hint' }, setting.hint) : null,
        h('div', { class: 'field-path' },
          h('code', { class: 'id' }, setting.path),
          // Most settings need a restart; the few that apply at once say so.
          setting.applies === 'live' ? badge('实时生效', 'good') : null,
          setting.sensitive ? h('span', { class: 'badge warn', title: setting.sensitive }, '敏感') : null,
          isDefault ? badge('默认', '') : setting.optional ? h('button', { type: 'button', class: 'link', onclick: () => setDraft(setting, null) }, '恢复默认') : null),
        // What a sensitive change means, once it is being changed (the save asks again for all of them).
        setting.sensitive && changed ? h('div', { class: 'field-warn' }, setting.sensitive) : null),
      h('div', { class: 'field-control' }, control(setting)));
  };
  const groups = [];
  for (const setting of editable) {
    let group = groups.find((g) => g.name === setting.group);
    if (!group) { group = { name: setting.group, items: [] }; groups.push(group); }
    group.items.push(setting);
  }
  // Rarely changed settings sit folded under each group; open while one of them is being changed.
  const body = (g) => {
    const everyday = g.items.filter((s) => !s.advanced);
    const rare = g.items.filter((s) => s.advanced);
    return [
      ...everyday.map(field),
      rare.length === 0 ? null : h('details', { class: 'advanced', open: rare.some((s) => draft.has(s.path)) || undefined },
        h('summary', {}, `高级（${rare.length}）`), ...rare.map(field)),
    ];
  };
  const notes = {
    'Codex': 'Codex 的沙箱边界。改动前想清楚它能碰到什么。',
    '委派': 'Codex 与 Claude 共用的设置。',
    '外部 MCP': '按工具名白名单接入外部 MCP（未勾选的工具绝不暴露给大脑）；密钥请只填环境变量名，再在下方「运行与日志 → 从钥匙串读取的变量」补齐。',
  };
  const bar = h('div', { class: 'bar', hidden: draft.size === 0 },
    h('span', {}, `${draft.size} 项改动未保存`),
    h('div', { class: 'bar-actions' },
      h('button', { type: 'button', class: 'btn ghost small', onclick: () => { draft = new Map(); render(); } }, '放弃'),
      h('button', { type: 'button', class: 'btn primary small', onclick: () => saveSettings(d) }, '保存')));
  const paths = editable.flatMap((s) => (s.legacyPath ? [s.path, s.legacyPath] : [s.path]));
  const editableSet = new Set(paths);
  const others = c.settings.filter((s) => !editableSet.has(s.path) && !paths.some((p) => s.path.startsWith(`${p}.`) || s.path.startsWith(`${p}[`)));
  return [
    c.error ? h('div', { class: 'banner bad' }, `配置有问题：${c.error}`) : null,
    restartBanner(),
    sheet('服务', null,
      h('div', { class: 'service-row' },
        h('div', {}, h('div', { class: 'field-label' }, '重启 Jarvis'), h('div', { class: 'note' }, '让没标「实时生效」的设置生效。只在 Jarvis 由 launchd 托管时可用（jarvis service install）。')),
        h('button', { type: 'button', class: 'btn ghost', onclick: restartJarvis }, '重启'))),
    editable.length === 0 ? sheet('设置', null, empty('配置文件读不了或有错误，先在文件里改对。')) : null,
    groups.map((g) => sheet(g.name, g.items.length, notes[g.name] ? note(notes[g.name]) : null, body(g))),
    others.length === 0 ? null : sheet('文件里的其他设置', others.length, table(['设置', '值'], others.map((s) => [h('code', {}, s.path), h('span', { class: 'wrap' }, s.value)]))),
    c.raw === null ? null : sheet('原文', null,
      h('span', { class: 'path' }, c.file),
      h('details', {}, h('summary', {}, '展开 config.yaml（像凭据的行已隐藏）'), h('pre', {}, c.raw))),
    bar,
  ];
}

// -- playbook --------------------------------------------------------------------

function playbook(d) {
  const p = d.playbook;
  const text = playbookDraft !== null ? playbookDraft : p.text || '';
  const area = h('textarea', {
    value: text,
    disabled: !p.editable,
    placeholder: '# 去哪查\n- 国内站指标：监控面板「国内站总览」\n- 日志：kubectl logs，集群 …',
    oninput: (e) => {
      playbookDraft = e.target.value === (p.text || '') ? null : e.target.value;
      document.getElementById('pb-actions').hidden = playbookDraft === null;
    },
  });
  const learnedVersion = d.versions.learned;
  const saveNotes = async (edits, done) => {
    if (await save('/api/learned', { version: learnedVersion, edits }, done)) {
      editingNote = null;
      await load();
    }
  };
  const noteRow = (n) => {
    if (editingNote === n.id) {
      const input = h('input', { type: 'text', value: n.text, onkeydown: (e) => { if (e.key === 'Enter') e.target.closest('li').querySelector('.btn.primary').click(); if (e.key === 'Escape') { editingNote = null; render(); } } });
      setTimeout(() => input.focus(), 0);
      return h('li', { class: 'editing' }, h('span', { class: 'nid' }, n.id), input,
        h('div', { class: 'acts' },
          h('button', { type: 'button', class: 'btn ghost small', onclick: () => { editingNote = null; render(); } }, '取消'),
          h('button', { type: 'button', class: 'btn primary small', onclick: () => saveNotes([{ id: n.id, text: input.value }], `已修改 ${n.id}`) }, '保存')));
    }
    return h('li', {}, h('span', { class: 'nid' }, n.id), h('span', { class: 'wrap' }, n.text),
      h('div', { class: 'acts' },
        n.hidden ? null : h('button', { type: 'button', class: 'btn ghost small', onclick: () => { editingNote = n.id; render(); } }, '编辑'),
        h('button', { type: 'button', class: 'btn danger small', onclick: () => { if (window.confirm(`删除 ${n.id}？\n\n${n.text}`)) saveNotes([{ id: n.id, text: null }], `已删除 ${n.id}`); } }, '删除')));
  };
  const addInput = h('input', { type: 'text', placeholder: '新增一条，例如：压测报告在 example/perf 仓库的 reports 目录', onkeydown: (e) => { if (e.key === 'Enter') e.target.nextSibling.click(); } });
  return [
    sheet('你的手册', null,
      h('span', { class: 'path' }, p.file),
      p.editable ? null : h('div', { class: 'banner warn' }, '手册里有像凭据的行（已隐藏），为免保存时丢失，这里不能编辑。请直接改文件，把密钥本身去掉。'),
      p.text === null && playbookDraft === null ? note('还没有手册。在下面写，保存后就会创建这个文件，下一轮起生效。') : null,
      area,
      h('div', { class: 'row', id: 'pb-actions', hidden: playbookDraft === null },
        h('button', { type: 'button', class: 'btn ghost', onclick: () => { playbookDraft = null; render(); } }, '放弃'),
        h('button', { type: 'button', class: 'btn primary', onclick: async () => {
          if (await save('/api/playbook', { version: d.versions.playbook, text: playbookDraft }, '手册已保存，下一轮起生效')) {
            playbookDraft = null;
            await load();
          }
        } }, '保存手册'))),
    sheet('学习手册', `${p.learned.length} / ${p.limits.maxNotes}`,
      note('Jarvis 学到的条目，也可以在 Bot 私聊里说「删掉手册 n2」。每条一行，最多 ' + p.limits.noteChars + ' 字。'),
      p.learned.length === 0 ? empty('还没有条目') : h('ul', { class: 'notes' }, p.learned.map(noteRow)),
      h('div', { class: 'add' }, addInput, h('button', { type: 'button', class: 'btn primary small', onclick: () => {
        const value = addInput.value.trim();
        if (value === '') return;
        saveNotes([{ id: null, text: value }], '已新增一条');
      } }, '添加'))),
    sheet('等你采纳的提议', p.proposals.length,
      note('来自同事会话或助手报告的条目，要在 Bot 私聊的「手册提议」卡片上采纳。'),
      table(['提议', '来源'], p.proposals.map((x) => [h('span', { class: 'wrap' }, x.text), x.source]))),
  ];
}

// -- conversations ---------------------------------------------------------------

function conversations(d) {
  const c = d.conversations;
  const setMode = async (x, mode) => {
    if (mode === 'auto' && !confirmAuto(`「${x.name}」`)) return;
    if (await save('/api/config', { version: d.versions.config, edits: [{ path: `conversations.${x.id}.mode`, value: mode }] }, `「${x.name}」已改为${mode === null ? '跟随全局' : ` ${mode}`}，约 10 秒内生效`)) await load();
  };
  return [
    sheet('监听的会话', c.listed.length,
      note(`全局模式是 ${d.overview.mode || '—'}；单个会话可以覆盖。`),
      table(['会话', '类型', '模式', '7 天消息', '请求', '最近活动'], c.listed
        .slice().sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
        .map((x) => [
          h('div', {}, h('div', {}, x.name), h('code', { class: 'id' }, x.id)),
          label('kind', x.kind),
          seg([['inherit', '跟随全局'], ['ask', 'ask'], ['auto', 'auto']], x.ownMode === null ? 'inherit' : x.ownMode, (picked) => setMode(x, picked === 'inherit' ? null : picked)),
          x.messages, x.requests, when(x.lastAt)]))),
    sheet('其他', null,
      h('ul', { class: 'list' },
        h('li', {}, c.allP2p ? `全部私聊：开（模式 ${c.allP2p.mode}，排除 ${c.allP2p.excluded} 个）` : '全部私聊：关'),
        h('li', {}, `未列出的会话 7 天内有 ${c.others.messages} 条消息，来自 ${c.others.conversations} 个会话（全部私聊自动发现，或已移除的会话）`),
        h('li', {}, '增减监听的群：在 Bot 私聊里说，确认卡片后生效。'))),
  ];
}

// -- rules, work, topics, audit ---------------------------------------------------

function rules(d) {
  return [
    sheet('规则', d.rules.length,
      note('修改或删除规则请在 Bot 私聊里说。'),
      table(['规则', '触发', '方式', '今天触发', '创建'], d.rules.map((r) => [h('span', { class: 'wrap' }, r.text), r.trigger, badge(label('ruleMode', r.mode), r.mode === 'auto' ? 'warn' : ''), r.firedDay ? `${r.firedCount} 次` : '0', when(r.createdAt)]))),
    sheet('最近 7 天的触发', d.ruleRuns.length,
      table(['规则', '结果', '方式', '摘要', '时间'], d.ruleRuns.slice().reverse().map((r) => [h('span', { class: 'wrap' }, r.rule), label('ruleRun', r.state), label('ruleMode', r.mode), h('span', { class: 'wrap' }, r.summary || '—'), when(r.createdAt)]))),
  ];
}

function work(d) {
  const w = d.work;
  return [
    sheet('待审批', w.approvals.length,
      note('在飞书的卡片上处理。'),
      table(['类型', '会话', '发出', '过期'], w.approvals.map((a) => [badge(label('approval', a.kind), 'warn'), a.conversation, when(a.createdAt), when(a.expiresAt)]))),
    h('div', { class: 'grid2' },
      sheet('读取授权', w.readGrants.length,
        table(['任务', '可读会话'], w.readGrants.map((g) => [h('code', { class: 'id' }, g.taskId), g.conversations.join('、')]))),
      sheet('结果不明', w.uncertain.length,
        table(['会话', '原因', '时间'], w.uncertain.map((u) => [h('div', {}, u.conversation, h('br'), h('code', { class: 'id' }, u.taskId)), u.outcome || '—', when(u.updatedAt)])))),
    h('div', { class: 'grid2' },
      sheet('提醒', w.followUps.length, table(['事情', '到期'], w.followUps.map((f) => [h('span', { class: 'wrap' }, f.what || '（已清理）'), when(f.dueAt)]))),
      sheet('等待的条件', w.waits.length, table(['条件', '截止'], w.waits.map((x) => [x.what, when(x.deadlineAt)])))),
    sheet('事项', w.tickets.length,
      note('进行中的，以及最近 7 天建立的。'),
      table(['标题', '状态', '来源', '更新'], w.tickets.map((t) => [h('span', { class: 'wrap' }, t.title), badge(label('ticket', t.state), t.state === 'open' ? 'good' : ''), label('source', t.source), when(t.updatedAt)]))),
    sheet('Agent 运行', w.workerRuns.length,
      table(['Agent', '仓库', '会话', '结果', '开始', '用时'], w.workerRuns.map((r) => [r.worker, r.repo || '—', r.conversation, badge(label('worker', r.status), r.status === 'failed' ? 'bad' : r.status === 'running' ? 'warn' : 'good'), when(r.createdAt), r.finishedAt ? `${Math.max(1, Math.round((r.finishedAt - r.createdAt) / 60000))} 分钟` : '—']))),
  ];
}

function topics(d) {
  if (d.topics.length === 0) return [sheet('话题', 0, empty('还没有话题'))];
  return d.topics.map((t) => sheet(t.name, null,
    h('ul', { class: 'list' },
      h('li', {}, `会话：${t.conversations.join('、') || '—'}`),
      h('li', {}, `仓库：${t.repos.join('、') || '—'}`),
      h('li', {}, `关键词：${t.keywords.join('、') || '—'}`)),
    h('h3', {}, '记下的事实'),
    table(['事实', '时间'], t.facts.map((f) => [h('span', { class: 'wrap' }, f.text), when(f.createdAt)]))));
}

function audit(d) {
  const rows = d.audit.slice().reverse().filter((a) => auditFilter === '' || a.type.includes(auditFilter) || (a.taskId || '').includes(auditFilter));
  return [sheet('最近记录', d.audit.length,
    h('input', { type: 'search', id: 'audit-filter', placeholder: '按类型或任务过滤，例如 reply、panel、playbook', value: auditFilter, oninput: (e) => { auditFilter = e.target.value; render(); const f = document.getElementById('audit-filter'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); } }),
    table(['时间', '类型', '任务', '内容'], rows.map((a) => [when(a.at), h('code', {}, a.type), a.taskId ? h('code', { class: 'id' }, a.taskId) : '—', h('code', { class: 'id wrap' }, JSON.stringify(a.data))])))];
}

const renderers = { overview, config, playbook, conversations, rules, work, topics, audit };

// -- shell -----------------------------------------------------------------------

function renderTabs() {
  const nav = document.getElementById('tabs');
  nav.replaceChildren(...tabs.map(([id, name]) => {
    let count = 0;
    if (data && id === 'work') count = data.overview.pendingApprovals;
    if (data && id === 'playbook') count = data.playbook.proposals.length;
    return h('a', { href: `#${id}`, class: id === current ? 'active' : '', onclick: (event) => {
      event.preventDefault();
      if (id === current) return;
      if (dirty() && !window.confirm('有没保存的修改，确定离开？')) return;
      draft = new Map(); playbookDraft = null; editingNote = null; mcpProbeState.clear();
      current = id;
      history.replaceState(null, '', `#${id}`);
      render();
      window.scrollTo(0, 0);
    } }, h('span', {}, name), count > 0 ? h('span', { class: 'count' }, String(count)) : null);
  }));
  const tab = tabs.find(([id]) => id === current);
  document.getElementById('title').textContent = tab[1];
  document.getElementById('subtitle').textContent = tab[2];
  if (data) {
    const health = document.getElementById('health');
    const status = data.overview.health.status;
    health.replaceChildren(h('span', { class: `dot ${status}` }), h('span', {}, data.overview.paused ? '已暂停' : label('health', status)));
  }
}

function render() {
  renderTabs();
  if (data === null) return;
  const y = window.scrollY;
  document.getElementById('main').replaceChildren(...renderers[current](data).flat(2).filter(Boolean));
  window.scrollTo(0, y);
}

async function load(auto) {
  const status = document.getElementById('status');
  if (!token) {
    status.textContent = '缺少令牌：请用终端里 jarvis ui 打印的地址打开';
    return;
  }
  if (auto && dirty()) return;
  try {
    const res = await fetch('/api/panel', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (res.status === 401) {
      status.textContent = '令牌无效：jarvis ui 重启后会换新令牌，请用终端里的新地址打开';
      return;
    }
    if (!res.ok) throw new Error(await res.text());
    data = await res.json();
    status.textContent = `更新于 ${new Date(data.generatedAt).toLocaleTimeString()}`;
    render();
  } catch (error) {
    status.textContent = `读取失败（jarvis ui 还在运行吗？）`;
    document.getElementById('health').replaceChildren(h('span', { class: 'dot lost' }), h('span', {}, '面板已断开'));
    console.warn(error);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('refresh').addEventListener('click', () => {
    if (dirty() && !window.confirm('刷新会丢掉没保存的修改，确定？')) return;
    draft = new Map(); playbookDraft = null; editingNote = null;
    load();
  });
  setInterval(() => {
    if (document.getElementById('auto').checked && document.visibilityState === 'visible') load(true);
  }, 15000);
  window.addEventListener('hashchange', () => { if (readHash()) load(); else render(); });
  window.addEventListener('beforeunload', (e) => { if (dirty()) e.preventDefault(); });
  renderTabs();
  load();
});
