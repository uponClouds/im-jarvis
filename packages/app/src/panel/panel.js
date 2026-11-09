// Jarvis panel. Renders with DOM APIs only (textContent, never innerHTML).
'use strict';

const tabs = [
  ['overview', '概览', 'Jarvis 现在怎么样、有什么等你。'],
  ['config', '配置', '实时生效的设置可以在这里改；其余的在 config.yaml 里改，改完重启。'],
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

const dirty = () => draft.size > 0 || playbookDraft !== null || editingNote !== null;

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

function control(setting) {
  const value = settingValue(setting);
  const shown = value === null ? setting.fallback : value;
  const type = setting.type;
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
    return h('input', { type: 'number', step: 'any', value: shown === null ? '' : String(shown), onchange: (e) => {
      const n = Number(e.target.value);
      if (e.target.value.trim() === '' || !Number.isFinite(n)) { toast('请填数字', true); render(); return; }
      setDraft(setting, n);
    } });
  }
  const text = Array.isArray(shown) ? shown.join(', ') : shown === null ? '' : String(shown);
  return h('input', { type: 'text', value: text, placeholder: setting.optional ? '留空为默认' : '', onchange: (e) => {
    const raw = e.target.value.trim();
    if (type.kind === 'list') setDraft(setting, raw === '' ? (setting.optional ? null : []) : raw.split(/[,，]/u).map((s) => s.trim()).filter(Boolean));
    else setDraft(setting, raw === '' && setting.optional ? null : raw);
  } });
}

function config(d) {
  const c = d.config;
  const editable = c.editable;
  const fields = editable.map((setting) => {
    const value = settingValue(setting);
    const isDefault = value === null;
    return h('div', { class: `field ${draft.has(setting.path) ? 'dirty' : ''}` },
      h('div', {},
        h('div', { class: 'field-label' }, setting.label),
        h('div', { class: 'field-path' }, h('code', { class: 'id' }, setting.path),
          isDefault ? badge('默认', '') : setting.optional ? h('button', { type: 'button', class: 'link', onclick: () => setDraft(setting, null) }, '恢复默认') : null)),
      h('div', { class: 'field-control' }, control(setting)));
  });
  const bar = h('div', { class: 'bar', hidden: draft.size === 0 },
    h('span', {}, `${draft.size} 项改动未保存`),
    h('div', { class: 'bar-actions' },
      h('button', { type: 'button', class: 'btn ghost small', onclick: () => { draft = new Map(); render(); } }, '放弃'),
      h('button', { type: 'button', class: 'btn primary small', onclick: async () => {
        const edits = [...draft].map(([path, value]) => ({ path, value }));
        if (await save('/api/config', { version: d.versions.config, edits }, '已保存。Jarvis 约 10 秒内读取新配置，并在 Bot 私聊告诉你结果')) {
          draft = new Map();
          await load();
        }
      } }, '保存')));
  const editableSet = new Set(editable.map((s) => s.path));
  const others = c.settings.filter((s) => !editableSet.has(s.path));
  return [
    c.error ? h('div', { class: 'banner bad' }, `配置有问题：${c.error}`) : null,
    sheet('可以在这里改', editable.length,
      note('都是实时生效的设置：保存后 Jarvis 自动读取，并通过 Bot 私聊告诉你是否生效。'),
      editable.length === 0 ? empty('配置文件读不了或有错误，先在文件里改对。') : fields,
      bar),
    sheet('文件里的其他设置', others.length,
      note('「需重启」的改完运行 launchctl kickstart -k gui/$(id -u)/com.im-jarvis.run。'),
      table(['设置', '值', '生效'], others.map((s) => [h('code', {}, s.path), h('span', { class: 'wrap' }, s.value), badge(label('applies', s.applies), s.applies === 'live' ? 'good' : '')]))),
    c.raw === null ? null : sheet('原文', null,
      h('span', { class: 'path' }, c.file),
      h('details', {}, h('summary', {}, '展开 config.yaml（像凭据的行已隐藏）'), h('pre', {}, c.raw))),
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
      draft = new Map(); playbookDraft = null; editingNote = null;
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
  document.getElementById('main').replaceChildren(...renderers[current](data).filter(Boolean));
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
