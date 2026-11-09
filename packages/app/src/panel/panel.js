// Jarvis read-only panel. Renders with DOM APIs only (textContent, never innerHTML).
'use strict';

const tabs = [
  ['overview', '概览'],
  ['config', '配置'],
  ['playbook', '手册'],
  ['conversations', '会话'],
  ['rules', '规则'],
  ['work', '事项'],
  ['topics', '话题'],
  ['audit', '审计'],
];
const tabNames = new Set(tabs.map(([id]) => id));

const labels = {
  health: { ok: '正常', stalled: '卡住了', lost: '不在运行' },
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

(function readHash() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash.length >= 16 && !tabNames.has(hash)) {
    token = hash;
    sessionStorage.setItem('jarvis-panel-token', token);
    history.replaceState(null, '', location.pathname + '#overview');
  } else if (tabNames.has(hash)) {
    current = hash;
  }
})();

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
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
  if (ms === null || ms === undefined) return '—';
  const diff = Date.now() - ms;
  const future = diff < 0;
  const m = Math.round(Math.abs(diff) / 60000);
  const text = m < 1 ? '刚刚' : m < 60 ? `${m} 分钟` : m < 1440 ? `${Math.round(m / 60)} 小时` : `${Math.round(m / 1440)} 天`;
  if (text === '刚刚') return text;
  return future ? `${text}后` : `${text}前`;
}
const when = (ms) => h('span', { title: ms ? new Date(ms).toLocaleString() : '' }, time(ms), h('span', { class: 'muted' }, ` · ${ago(ms)}`));

function badge(text, tone) {
  return h('span', { class: `badge ${tone || ''}` }, text);
}

function section(title, ...children) {
  return h('section', {}, h('h2', {}, title), ...children);
}

function empty(text) {
  return h('p', { class: 'muted empty' }, text);
}

function table(headers, rows) {
  if (rows.length === 0) return empty('没有');
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((head) => h('th', {}, head)))),
    h('tbody', {}, rows.map((row) => h('tr', {}, row.map((cell) => h('td', {}, cell)))))));
}

function stat(name, value, tone, hint) {
  return h('div', { class: `stat ${tone || ''}` }, h('div', { class: 'stat-value' }, String(value)), h('div', { class: 'stat-name' }, name), hint ? h('div', { class: 'muted small' }, hint) : null);
}

// -- sections ----------------------------------------------------------------

function overview(d) {
  const o = d.overview;
  const healthTone = { ok: 'good', stalled: 'warn', lost: 'bad' }[o.health.status];
  return [
    section('运行',
      h('div', { class: 'stats' },
        stat('健康', label('health', o.health.status), healthTone),
        stat('开关', o.paused ? '已暂停' : '运行中', o.paused ? 'warn' : 'good'),
        stat('模式', o.mode || '—', o.mode === 'auto' ? 'warn' : '', o.mode === 'auto' ? '把握足够时自动发送' : '每条回复都要你确认'),
        stat('监听会话', o.watched + (o.allP2p ? ' + 全部私聊' : '')),
        stat('决策播报', o.reportAllDecisions === null ? '—' : o.reportAllDecisions ? '开' : '关'),
      ),
      o.health.reasons.length > 0 ? h('ul', { class: 'warnlist' }, o.health.reasons.map((r) => h('li', {}, r))) : null,
      h('ul', { class: 'facts muted' }, o.health.facts.map((f) => h('li', {}, f)), h('li', {}, o.lease ? `单实例锁：${o.lease.holder}，到期 ${time(o.lease.expiresAt)}` : '单实例锁：无')),
    ),
    section('现在要关注的',
      h('div', { class: 'stats' },
        stat('待审批', o.pendingApprovals, o.pendingApprovals > 0 ? 'warn' : ''),
        stat('等你的任务', o.waitingTasks, o.waitingTasks > 0 ? 'warn' : ''),
        stat('待处理 / 处理中', o.openTasks),
        stat('结果不明', o.uncertainTasks, o.uncertainTasks > 0 ? 'bad' : '', o.uncertainTasks > 0 ? '用 jarvis resolve 确认' : ''),
        stat('运行中的 Agent', o.runningWorkers),
        stat('进行中的事项', o.openTickets),
      ),
    ),
    section('最近 7 天',
      h('div', { class: 'two' },
        h('div', {}, h('h3', {}, '任务'), table(['状态', '数量'], Object.entries(d.stats.tasks).map(([state, n]) => [label('task', state), n]))),
        h('div', {}, h('h3', {}, '审批'), table(['类型', '结果', '数量'], d.stats.approvals.map((a) => [label('approval', a.kind), label('approvalStatus', a.status), a.count]))),
      ),
    ),
  ];
}

function config(d) {
  const c = d.config;
  return [
    section('配置文件',
      h('p', {}, h('code', {}, c.file)),
      c.error ? h('div', { class: 'banner bad' }, `配置有问题：${c.error}`) : null,
      h('p', { class: 'muted' }, '「实时生效」的改了保存即可，Jarvis 会发卡片告诉你；「需重启」的改完运行 launchctl kickstart -k gui/$(id -u)/com.im-jarvis.run。没写的项用默认值。'),
      table(['设置', '值', '生效'], c.settings.map((s) => [h('code', {}, s.path), h('span', { class: 'wrap' }, s.value), badge(label('applies', s.applies), s.applies === 'live' ? 'good' : '')])),
    ),
    c.raw === null ? null : section('原文', h('details', {}, h('summary', {}, '展开 config.yaml（疑似凭据的行已隐藏）'), h('pre', {}, c.raw))),
  ];
}

function playbook(d) {
  const p = d.playbook;
  return [
    section('你的手册',
      h('p', {}, h('code', {}, p.file)),
      p.text === null
        ? empty('还没有。新建这个文件，写「去哪查什么」，可参考仓库里的 docs/playbook.example.md；保存即生效。')
        : h('pre', { class: 'doc' }, p.text),
    ),
    section(`学习手册 · ${p.learned.length}/${p.limits.maxNotes} 条`,
      h('p', {}, h('code', {}, p.learnedFile)),
      h('p', { class: 'muted' }, '在 Bot 私聊里说「删掉手册 n2」「把 n1 改成 …」即可修改；也可以直接编辑文件。'),
      table(['编号', '内容'], p.learned.map((n) => [h('code', {}, n.id), h('span', { class: 'wrap' }, n.text)])),
    ),
    section(`等你采纳的提议 · ${p.proposals.length}`,
      p.proposals.length === 0 ? empty('没有') : table(['提议', '来源'], p.proposals.map((x) => [h('span', { class: 'wrap' }, x.text), x.source])),
    ),
  ];
}

function conversations(d) {
  const c = d.conversations;
  return [
    section(`监听的会话 · ${c.listed.length}`,
      table(['会话', '类型', '模式', '7 天消息', '其中请求', '最近活动', 'ID'], c.listed
        .slice().sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
        .map((x) => [x.name, label('kind', x.kind), badge(x.mode, x.mode === 'auto' ? 'warn' : ''), x.messages, x.requests, x.lastAt ? when(x.lastAt) : '—', h('code', { class: 'small' }, x.id)])),
    ),
    section('其他',
      h('ul', {},
        h('li', {}, c.allP2p ? `全部私聊：开（模式 ${c.allP2p.mode}，排除 ${c.allP2p.excluded} 个）` : '全部私聊：关'),
        h('li', {}, `未列出的会话 7 天内有 ${c.others.messages} 条消息，来自 ${c.others.conversations} 个会话（全部私聊自动发现，或已移除的会话）`),
      ),
    ),
  ];
}

function rules(d) {
  return [
    section(`规则 · ${d.rules.length}`,
      h('p', { class: 'muted' }, '在 Bot 私聊里定的规则。修改或删除也在 Bot 私聊里说。'),
      table(['规则', '触发', '方式', '今天触发', '创建'], d.rules.map((r) => [h('span', { class: 'wrap' }, r.text), r.trigger, badge(label('ruleMode', r.mode), r.mode === 'auto' ? 'warn' : ''), r.firedDay ? `${r.firedCount} 次（${r.firedDay}）` : '0', when(r.createdAt)])),
    ),
    section('最近 7 天的触发',
      table(['规则', '结果', '方式', '摘要', '时间'], d.ruleRuns.slice().reverse().map((r) => [h('span', { class: 'wrap' }, r.rule), label('ruleRun', r.state), label('ruleMode', r.mode), h('span', { class: 'wrap' }, r.summary || '—'), when(r.createdAt)])),
    ),
  ];
}

function work(d) {
  const w = d.work;
  return [
    section(`待审批 · ${w.approvals.length}`,
      table(['类型', '会话', '发出', '过期'], w.approvals.map((a) => [label('approval', a.kind), a.conversation, when(a.createdAt), when(a.expiresAt)])),
    ),
    section(`读取授权 · ${w.readGrants.length}`,
      h('p', { class: 'muted' }, '你在「申请读取会话」卡片上允许过的：某件事可以读哪些会话。'),
      table(['任务', '可读会话'], w.readGrants.map((g) => [h('code', { class: 'small' }, g.taskId), g.conversations.join('、')])),
    ),
    section('结果不明', table(['任务', '会话', '原因', '时间'], w.uncertain.map((u) => [h('code', { class: 'small' }, u.taskId), u.conversation, u.outcome || '—', when(u.updatedAt)]))),
    section('提醒', table(['事情', '到期'], w.followUps.map((f) => [h('span', { class: 'wrap' }, f.what || '（已清理）'), when(f.dueAt)]))),
    section('等待的条件', table(['条件', '截止', '上次检查'], w.waits.map((x) => [x.what, when(x.deadlineAt), when(x.checkedAt)]))),
    section('事项（进行中 + 最近 7 天）',
      table(['标题', '状态', '来源', '更新'], w.tickets.map((t) => [h('span', { class: 'wrap' }, t.title), badge(label('ticket', t.state), t.state === 'open' ? 'good' : ''), label('source', t.source), when(t.updatedAt)])),
    ),
    section('Agent 运行（最近 20 次）',
      table(['Agent', '仓库', '会话', '结果', '开始', '用时'], w.workerRuns.map((r) => [r.worker, r.repo || '—', r.conversation, badge(label('worker', r.status), r.status === 'failed' ? 'bad' : r.status === 'running' ? 'warn' : 'good'), when(r.createdAt), r.finishedAt ? `${Math.max(1, Math.round((r.finishedAt - r.createdAt) / 60000))} 分钟` : '—'])),
    ),
  ];
}

function topics(d) {
  if (d.topics.length === 0) return [section('话题', empty('没有话题'))];
  return d.topics.map((t) => section(t.name,
    h('ul', {},
      h('li', {}, `会话：${t.conversations.join('、') || '—'}`),
      h('li', {}, `仓库：${t.repos.join('、') || '—'}`),
      h('li', {}, `关键词：${t.keywords.join('、') || '—'}`),
    ),
    h('h3', {}, '记下的事实（最近 10 条）'),
    table(['事实', '时间'], t.facts.map((f) => [h('span', { class: 'wrap' }, f.text), when(f.createdAt)])),
  ));
}

function audit(d) {
  const rows = d.audit.slice().reverse().filter((a) => auditFilter === '' || a.type.includes(auditFilter) || (a.taskId || '').includes(auditFilter));
  const input = h('input', { type: 'search', placeholder: '按类型或任务过滤，例如 reply 或 playbook', value: auditFilter, oninput: (event) => { auditFilter = event.target.value; render(); document.getElementById('audit-filter').focus(); }, id: 'audit-filter' });
  return [section(`审计（最近 ${d.audit.length} 条）`,
    h('p', { class: 'muted' }, '每次对外动作、审批和设置变化都记在这里；正文和令牌在写入时已去掉。'),
    input,
    table(['时间', '类型', '任务', '内容'], rows.map((a) => [when(a.at), h('code', {}, a.type), a.taskId ? h('code', { class: 'small' }, a.taskId) : '—', h('code', { class: 'small wrap' }, JSON.stringify(a.data))])),
  )];
}

const renderers = { overview, config, playbook, conversations, rules, work, topics, audit };

// -- shell -------------------------------------------------------------------

function renderTabs() {
  const nav = document.getElementById('tabs');
  nav.replaceChildren(...tabs.map(([id, name]) => {
    let count = '';
    if (data && id === 'work' && data.overview.pendingApprovals > 0) count = String(data.overview.pendingApprovals);
    if (data && id === 'playbook' && data.playbook.proposals.length > 0) count = String(data.playbook.proposals.length);
    return h('a', { href: `#${id}`, class: id === current ? 'active' : '', onclick: (event) => { event.preventDefault(); current = id; history.replaceState(null, '', `#${id}`); render(); } }, name, count ? h('span', { class: 'count' }, count) : null);
  }));
}

function render() {
  renderTabs();
  const main = document.getElementById('main');
  if (data === null) return;
  main.replaceChildren(...renderers[current](data).filter(Boolean));
}

async function load() {
  const status = document.getElementById('status');
  if (!token) {
    status.textContent = '缺少令牌：请用终端里 jarvis ui 打印的地址打开';
    status.className = 'bad-text';
    return;
  }
  try {
    const res = await fetch('/api/panel', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (res.status === 401) {
      status.textContent = '令牌无效（jarvis ui 重启后会换新令牌）：请用终端里打印的新地址打开';
      status.className = 'bad-text';
      return;
    }
    if (!res.ok) throw new Error(await res.text());
    data = await res.json();
    status.textContent = `更新于 ${new Date(data.generatedAt).toLocaleTimeString()}`;
    status.className = 'muted';
    render();
  } catch (error) {
    status.textContent = `读取失败：${error instanceof Error ? error.message : String(error)}（jarvis ui 还在运行吗？）`;
    status.className = 'bad-text';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('refresh').addEventListener('click', load);
  setInterval(() => {
    if (document.getElementById('auto').checked && document.visibilityState === 'visible') load();
  }, 15000);
  renderTabs();
  load();
});
