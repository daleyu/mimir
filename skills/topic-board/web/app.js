// Topic board front end: a plain ES module, no build step.
// Org text is only ever placed with textContent / DOM construction, never innerHTML.
//
import { createKeys } from './keys.js';

// Sections: utilities · api/sse · state · org renderer · items + focus · render (board, topics,
// inbox, panel, doc) · drafts · picker · editor · keymap (keys.js) + which-key · bindings · themes · boot.

// =============================================================================== utilities

const $ = (sel, root = document) => root.querySelector(sel);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const WHICHKEY_DELAY = 350;

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

function firstLines(text, n = 3) {
  const lines = String(text || '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
  return lines.slice(0, n).join('\n') + (lines.length > n ? '\n…' : '');
}

function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

let toastSeq = 0;
function toast(msg, kind = 'info', ms) {
  const node = h('div', { class: `toast ${kind}`, text: msg, onclick: () => node.remove() });
  $('#toasts').append(node);
  const id = ++toastSeq;
  node.dataset.id = id;
  setTimeout(() => node.remove(), ms ?? (kind === 'error' ? 9000 : kind === 'warn' ? 7000 : 4000));
  return node;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

// =============================================================================== api / sse

let TOKEN = document.querySelector('meta[name="board-token"]')?.content || '';

// The server makes a new token each time it starts; a tab opened before a
// restart re-reads it from the page once instead of failing every write.
async function refreshToken() {
  const html = await (await fetch('/', { cache: 'no-store' })).text();
  const m = html.match(/name="board-token" content="([^"]+)"/);
  if (!m || m[1] === TOKEN) return false;
  TOKEN = m[1];
  return true;
}

class HttpError extends Error {
  constructor(status, body) {
    super((body && body.error) || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function api(method, path, body, retried = false) {
  const opts = { method, headers: {} };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.headers['X-Board-Token'] = TOKEN;
    opts.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 403 && method !== 'GET' && !retried && await refreshToken().catch(() => false)) {
    return api(method, path, body, true);
  }
  if (!res.ok) throw new HttpError(res.status, data);
  return data;
}

function applyState(s) {
  if (!s || !Array.isArray(s.topics)) return false;
  S.data = s;
  if (S.panel && !topicById(S.panel)) S.panel = null;
  render();
  return true;
}

async function loadState() {
  try {
    applyState(await api('GET', '/api/state'));
  } catch (e) {
    toast(`Could not load topics: ${e.message}`, 'error');
  }
}

// POST an edit carrying the current version; on 409 reload and say so.
async function mutate(path, body = {}) {
  try {
    const r = await api('POST', path, { ...body, version: S.data?.version });
    if (!applyState(r?.state ?? r)) await loadState();
    return true;
  } catch (e) {
    if (e.status === 409) {
      toast('The topics file changed on disk; reloaded. Try again.', 'warn');
      await loadState();
    } else {
      toast(`Failed: ${e.message}`, 'error');
    }
    return false;
  }
}

let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    await loadState();
    if (S.doc) await loadDoc(S.doc.topic, { quiet: true });
  }, 60);
}

function connect() {
  const es = new EventSource('/events');
  S.conn = 'connecting';
  es.addEventListener('open', () => { S.conn = 'open'; renderStatus(); });
  es.addEventListener('change', () => scheduleRefresh());
  es.addEventListener('error', () => {
    if (es.readyState === EventSource.CLOSED) {
      S.conn = 'closed';
      setTimeout(connect, 3000);
    } else {
      S.conn = 'retry';
    }
    renderStatus();
  });
}

// =============================================================================== state

const TABS = [
  { id: 'board', label: 'Board' },
  { id: 'topics', label: 'Topics' },
  { id: 'inbox', label: 'Inbox' },
];
const STATUS_IDS = ['backlog', 'in-progress', 'needs-you', 'in-review', 'waiting-merge', 'done'];
// Document views (Topics tab, sidebar) list what needs the user first.
const GROUP_ORDER = ['needs-you', 'in-progress', 'in-review', 'waiting-merge', 'backlog', 'done'];
const DRAFTS_KEY = 'topicBoard.drafts';

const S = {
  data: null,
  conn: 'connecting',
  tab: localStorage.getItem('topicBoard.tab') || 'board',
  panel: null, // topic id shown in the side panel
  doc: null, // {topic, path, text, version, loading, error}
  focus: {}, // context -> item key
  focusIdx: {}, // context -> last index, for when the key disappears
  nav: { ctx: 'board', els: [], cols: null },
  meta: new Map(), // item key -> meta
  filter: '',
  drafts: loadDrafts(),
  showAll: localStorage.getItem('topicBoard.showAll') === '1',
  collapsed: new Set(),
  layers: [], // modal key handlers, top last
  pending: [],
  count: '',
  timer: null,
  wkTimer: null,
  submitting: false,
  editorMode: '',
  filterMode: false,
  pendingStr: '',
  jumps: [],
  jumpIdx: 0,
  visited: [],
  marks: (() => { try { return JSON.parse(localStorage.getItem('topicBoard.marks') || '{}'); } catch { return {}; } })(),
  pins: (() => { try { return JSON.parse(localStorage.getItem('topicBoard.pins') || '[]'); } catch { return []; } })(),
  compact: localStorage.getItem('topicBoard.compact') === '1',
  lastPicker: null,
  sidebar: localStorage.getItem('topicBoard.sidebar') !== '0',
  sideFocus: false,
  outline: [],
  renderedAt: null,
  ui: {
    hidden: new Set(), // topics hidden for this session
    doneShown: new Set(), // topics showing done actions
    qaShown: new Set(), // topics showing answered questions
    extraOpen: new Set(), // "<topic>|<n>" long sections expanded
    status: new Set(), // status chip filters (empty = all)
    keepShown: new Set(), // "<topic>|action:<n>" toggled this session, kept listed even when done
    onlyQ: false,
    hideDone: localStorage.getItem('topicBoard.hideDone') === '1',
  },
};
if (!TABS.some((t) => t.id === S.tab)) S.tab = 'board';

const topics = () => S.data?.topics || [];
const topicById = (id) => topics().find((t) => t.id === id) || null;
const statusOf = (t) => (STATUS_IDS.includes(t.status) ? t.status : 'backlog');
const statuses = () => S.data?.statuses?.length ? S.data.statuses : STATUS_IDS.map((id) => ({ id, label: id }));
const statusLabel = (id) => statuses().find((s) => s.id === id)?.label || id;

function visibleTopics() {
  const q = S.filter.trim().toLowerCase();
  if (!q) return topics();
  return topics().filter((t) =>
    [t.title, t.id, t.tldr, t.status].some((s) => String(s || '').toLowerCase().includes(q)));
}

// Topics shown in the Topics tab and its sidebar: text filter plus the sidebar's toggles.
function docTopics() {
  return visibleTopics().filter((t) =>
    !S.ui.hidden.has(t.id)
    && (!S.ui.status.size || S.ui.status.has(statusOf(t)))
    && (!S.ui.onlyQ || (t.questions || []).some((q) => !q.answered))
    && (!S.ui.hideDone || statusOf(t) !== 'done'));
}

const sidebarShown = () => !S.panel && (S.doc || S.tab === 'topics');

function ctx() {
  if (S.panel) return 'panel';
  if (S.sideFocus && sidebarShown() && S.sidebar) return 'side';
  if (S.doc) return 'doc';
  return S.tab;
}

// =============================================================================== org renderer

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
const KEYWORDS = /^(TODO|DONE|QUESTION|ANSWERED|FEEDBACK|ADDRESSED)\s+/;

// Resolve a link path against `baseDir` (relative to the topics dir) to a /files/ URL, or null.
function assetUrl(path, baseDir = '') {
  let p = path.replace(/^file:/, '');
  if (!p || p.startsWith('/') || p.startsWith('~') || /^[a-z]+:/i.test(p)) return null;
  const parts = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      if (seg.startsWith('.')) return null;
      parts.push(seg);
    }
  }
  if (!parts.length) return null;
  return '/files/' + parts.map(encodeURIComponent).join('/');
}

// Parse Org text into blocks. Small and forgiving; unknown constructs become paragraphs.
function parseOrg(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let title = null;
  let caption = null;
  let para = [];
  let paraLine = 0;
  const push = (b) => {
    if (caption && (b.t === 'image' || b.t === 'table')) b.caption = caption;
    caption = null;
    blocks.push(b);
  };
  const flush = () => {
    if (!para.length) return;
    const joined = para.join('\n');
    const m = /^\[\[([^\]]+)\](?:\[([^\]]*)\])?\]$/.exec(joined.trim());
    if (m && IMAGE_EXT.test(m[1]) && !/^https?:/i.test(m[1])) push({ t: 'image', src: m[1], alt: m[2] || '', line: paraLine });
    else push({ t: 'para', text: joined, line: paraLine });
    para = [];
  };
  const LI = /^(\s*)([-+]|\d+[.)]|(?<=^\s+)\*)\s+(.*)$/;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (/^\s*$/.test(line)) { flush(); i++; continue; }
    if ((m = /^(\*+)\s+(.*)$/.exec(line))) {
      flush();
      push({ t: 'heading', level: m[1].length, text: m[2], line: i + 1 });
      i++;
      continue;
    }
    if ((m = /^\s*#\+begin_(\w+)(?:\s+(.*))?$/i.exec(line))) {
      flush();
      const kind = m[1].toLowerCase();
      const end = new RegExp(`^\\s*#\\+end_${kind}\\s*$`, 'i');
      let j = i + 1;
      while (j < lines.length && !end.test(lines[j])) j++;
      const body = lines.slice(i + 1, j);
      const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length), 99);
      const code = body.map((l) => l.slice(indent === 99 ? 0 : indent).replace(/^(\s*),(\*|#\+)/, '$1$2')).join('\n');
      if (kind === 'src') push({ t: 'src', lang: (m[2] || '').split(/\s+/)[0], code, line: i + 1 });
      else if (kind === 'quote') push({ t: 'quote', text: code, line: i + 1 });
      else push({ t: 'example', code, line: i + 1 });
      i = j + 1;
      continue;
    }
    if ((m = /^\s*#\+(\w+):\s*(.*)$/.exec(line))) {
      flush();
      const key = m[1].toLowerCase();
      if (key === 'title') title = m[2];
      else if (key === 'caption') caption = m[2];
      i++;
      continue;
    }
    if (/^\s*#(\s|$)/.test(line)) { flush(); i++; continue; }
    if (/^\s*:[\w-]+:\s*$/.test(line) && !/^\s*:END:\s*$/i.test(line)) {
      let j = i + 1;
      while (j < lines.length && !/^\s*:END:\s*$/i.test(lines[j]) && !/^\*+\s/.test(lines[j])) j++;
      if (j < lines.length && /^\s*:END:\s*$/i.test(lines[j])) { flush(); i = j + 1; continue; }
    }
    if (/^\s*\|/.test(line)) {
      flush();
      const rows = [];
      const rowLines = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const l = lines[i].trim();
        if (/^\|-/.test(l)) rows.push('sep');
        else rows.push(l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
        rowLines.push(i + 1);
        i++;
      }
      push({ t: 'table', rows, rowLines });
      continue;
    }
    if (/^\s*-{5,}\s*$/.test(line)) { flush(); push({ t: 'hr' }); i++; continue; }
    if (/^\s*:(\s|$)/.test(line)) {
      flush();
      const out = [];
      const start = i + 1;
      while (i < lines.length && /^\s*:(\s|$)/.test(lines[i])) out.push(lines[i++].replace(/^\s*:\s?/, ''));
      push({ t: 'example', code: out.join('\n'), line: start });
      continue;
    }
    if (LI.test(line)) {
      flush();
      const entries = [];
      let base = null;
      while (i < lines.length) {
        const l = lines[i];
        const lm = LI.exec(l);
        const ind = l.match(/^\s*/)[0].length;
        const ordered = lm ? /^\d/.test(lm[2]) : false;
        if (lm && base !== null && ind === base && entries.length && ordered !== /^\d/.test(entries[0].bullet)) break; // new list type
        if (lm && (base === null || ind >= base)) {
          if (base === null) base = ind;
          entries.push({ indent: ind, bullet: lm[2], text: lm[3], line: i + 1 });
          i++;
        } else if (/^\s*$/.test(l)) {
          const next = lines[i + 1];
          if (next !== undefined && next.trim() && next.match(/^\s*/)[0].length > base && !/^\s*#\+begin_/i.test(next)) i++;
          else break;
        } else if (ind > base && entries.length && !/^\s*#\+begin_/i.test(l)) {
          entries[entries.length - 1].text += '\n' + l.trim();
          i++;
        } else break;
      }
      push({ t: 'list', list: buildList(entries) });
      continue;
    }
    if (!para.length) paraLine = i + 1;
    para.push(line.trim());
    i++;
  }
  flush();
  return { title, blocks };
}

function buildList(entries) {
  const mk = (e) => ({ ordered: /^\d/.test(e.bullet), items: [] });
  const root = mk(entries[0]);
  const stack = [{ indent: entries[0].indent, list: root }];
  for (const e of entries) {
    while (stack.length > 1 && e.indent < stack[stack.length - 1].indent) stack.pop();
    let top = stack[stack.length - 1];
    if (e.indent > top.indent && top.list.items.length) {
      const sub = mk(e);
      top.list.items[top.list.items.length - 1].children = sub;
      stack.push({ indent: e.indent, list: sub });
      top = stack[stack.length - 1];
    }
    let text = e.text;
    let checkbox = null;
    const cb = /^\[([ Xx-])\]\s*/.exec(text);
    if (cb) { checkbox = cb[1].toUpperCase(); text = text.slice(cb[0].length); }
    let term = null;
    const dt = /^(.*?)\s+::(?:\s+|$)/.exec(text);
    if (dt && !top.list.ordered) { term = dt[1]; text = text.slice(dt[0].length); }
    top.list.items.push({ text, checkbox, term, children: null, line: e.line });
  }
  return root;
}

const INLINE = /\[\[([^\]]+)\](?:\[((?:[^\]]|\](?!\]))+)\])?\]|(?<=^|[\s\-({'"])([*/=~+_])(\S(?:[^\n]*?\S)?)\3(?=[\s\-.,:!?;'")}\]]|$)/g;

// Inline Org markup -> DOM nodes.
function renderInline(text, opts = {}) {
  const frag = document.createDocumentFragment();
  const s = String(text || '').replace(/\n/g, ' ');
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    if (m.index > last) frag.append(s.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      frag.append(renderLink(m[1], m[2], opts));
      continue;
    }
    const mark = m[3];
    const inner = m[4];
    if (mark === '=') frag.append(h('span', { class: 'verbatim', text: inner }));
    else if (mark === '~') frag.append(h('code', { text: inner }));
    else {
      const tag = { '*': 'strong', '/': 'em', '+': 'del', '_': 'u' }[mark];
      const node = h(tag);
      node.append(renderInline(inner, opts));
      frag.append(node);
    }
  }
  if (last < s.length) frag.append(s.slice(last));
  return frag;
}

function renderLink(target, desc, opts) {
  const isImage = IMAGE_EXT.test(target) && !/^https?:/i.test(target);
  if (isImage && !desc) {
    const url = assetUrl(target, opts.baseDir);
    if (url) return imageEl(url, target);
  }
  if (/^(https?:|mailto:)/i.test(target)) {
    return h('a', { href: target, target: '_blank', rel: 'noopener noreferrer', text: desc || target });
  }
  return h('span', { class: 'file-link', title: target, text: desc || target.replace(/^file:/, '') });
}

function imageEl(url, alt) {
  const img = h('img', { src: url, alt: alt || '', loading: 'lazy' });
  img.addEventListener('click', (e) => { e.stopPropagation(); openZoom(url, alt); });
  return img;
}

const CODE_TOKENS = /(\/\/.*$|#(?![!{]).*$|--\s.*$|;;.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)|\b(\d+(?:\.\d+)?)\b|\b(function|return|if|else|for|while|const|let|var|def|class|import|from|export|async|await|fn|pub|struct|impl|local|then|end|elif|in|not|and|or|true|false|null|None|True|False|nil|self|type|interface|package|func|go|match|case|use|mod)\b/gm;

function highlightCode(code, lang) {
  const frag = document.createDocumentFragment();
  if (!lang || /^(text|org|markdown|md|example)$/i.test(lang)) { frag.append(code); return frag; }
  let last = 0;
  for (const m of code.matchAll(CODE_TOKENS)) {
    if (m.index > last) frag.append(code.slice(last, m.index));
    last = m.index + m[0].length;
    const cls = m[1] ? 'tok-c' : m[2] ? 'tok-s' : m[3] ? 'tok-n' : 'tok-k';
    frag.append(h('span', { class: cls, text: m[0] }));
  }
  if (last < code.length) frag.append(code.slice(last));
  return frag;
}

// Render Org text. With opts.doc = {topic}, every navigable block becomes a commentable item
// with anchor doc:<n> (n counts items in document order).
function renderOrg(text, opts = {}) {
  const { title, blocks } = parseOrg(text);
  const root = h('div', { class: 'org' });
  const minLevel = Math.min(...blocks.filter((b) => b.t === 'heading').map((b) => b.level), 99);
  let n = 0;
  let heading = '';
  const outline = [];
  const reg = (el, kind, plain, line) => {
    if (!opts.doc) return el;
    const index = n++;
    const anchor = `doc:${index}`;
    if (kind === 'heading') outline.push({ key: keyOf(opts.doc.topic, anchor), text: heading, level: el.tagName });
    return item(el, {
      topic: opts.doc.topic,
      anchor,
      label: heading ? `doc §${heading}` : 'doc',
      quote: firstLines(plain, 3),
      kind,
      index,
      line,
      file: 'doc',
    });
  };
  const listEl = (list) => {
    const el = h(list.ordered ? 'ol' : 'ul');
    for (const it of list.items) {
      const li = h('li', { class: it.checkbox ? 'cb' : null });
      const line = h('div', { class: 'li-text' });
      if (it.checkbox) line.append(h('span', { class: `cbox${it.checkbox === 'X' ? ' on' : ''}`, text: `[${it.checkbox === 'X' ? 'x' : it.checkbox}]` }));
      if (it.term) line.append(h('span', { class: 'term' }, renderInline(it.term, opts)), ' — ');
      line.append(renderInline(it.text, opts));
      const plain = (it.checkbox ? `[${it.checkbox}] ` : '') + (it.term ? `${it.term} :: ` : '') + it.text;
      li.append(reg(line, 'li', plain, it.line));
      if (it.children) li.append(listEl(it.children));
      el.append(li);
    }
    return el;
  };
  for (const b of blocks) {
    switch (b.t) {
      case 'heading': {
        let t = b.text;
        const node = h(`h${clamp(b.level - minLevel + 2, 2, 6)}`);
        const kw = KEYWORDS.exec(t);
        if (kw) { node.append(h('span', { class: `pill h-kw kw-${kw[1].toLowerCase()}`, text: kw[1] })); t = t.slice(kw[0].length); }
        const tags = /\s+(:[\w@#%:]+:)\s*$/.exec(t);
        if (tags) t = t.slice(0, tags.index);
        node.append(renderInline(t, opts));
        if (tags) node.append(h('span', { class: 'h-tags', text: tags[1] }));
        heading = t.trim();
        root.append(reg(node, 'heading', b.text, b.line));
        break;
      }
      case 'para':
        root.append(reg(h('p', null, renderInline(b.text, opts)), 'para', b.text, b.line));
        break;
      case 'list':
        root.append(listEl(b.list));
        break;
      case 'src': {
        const copy = h('button', { class: 'code-copy', type: 'button', text: 'copy' });
        copy.addEventListener('click', async (e) => {
          e.stopPropagation();
          toast((await copyText(b.code)) ? 'Copied code block' : 'Copy failed', 'ok');
        });
        const box = h('div', { class: 'code' },
          h('div', { class: 'code-head' }, h('span', { text: b.lang || 'src' }), copy),
          h('pre', null, h('code', null, highlightCode(b.code, b.lang))));
        root.append(reg(box, 'code', b.code, b.line));
        break;
      }
      case 'example':
        root.append(reg(h('pre', { class: 'example', text: b.code }), 'code', b.code, b.line));
        break;
      case 'quote': {
        const q = h('blockquote');
        for (const sub of parseOrg(b.text).blocks) {
          if (sub.t === 'para' || sub.t === 'heading') q.append(h('p', null, renderInline(sub.text, opts)));
          else if (sub.t === 'list') q.append(h('p', { text: sub.list.items.map((x) => '• ' + x.text).join('\n') }));
        }
        root.append(reg(q, 'quote', b.text, b.line));
        break;
      }
      case 'image': {
        const url = assetUrl(b.src, opts.baseDir);
        if (!url) {
          root.append(reg(h('p', null, renderLink(b.src, b.alt, { ...opts, noImage: true })), 'para', b.src, b.line));
          break;
        }
        const fig = h('figure', null, imageEl(url, b.caption || b.alt || b.src));
        if (b.caption) fig.append(h('figcaption', null, renderInline(b.caption, opts)));
        const it = reg(fig, 'image', b.caption || b.alt || b.src, b.line);
        if (opts.doc) S.meta.get(it.dataset.key).open = () => openZoom(url, b.caption || b.alt || b.src);
        root.append(it);
        break;
      }
      case 'table': {
        const table = h('table');
        const sepAt = b.rows.indexOf('sep');
        const hasHead = sepAt > 0;
        const head = hasHead ? h('thead') : null;
        const body = h('tbody');
        b.rows.forEach((row, ri) => {
          if (row === 'sep') return;
          const isHead = hasHead && ri < sepAt;
          const tr = h('tr', null, row.map((c) => h(isHead ? 'th' : 'td', null, renderInline(c, opts))));
          (isHead ? head : body).append(reg(tr, 'row', row.join(' | '), b.rowLines[ri]));
        });
        if (head) table.append(head);
        table.append(body);
        if (b.caption) table.append(h('caption', null, renderInline(b.caption, opts)));
        root.append(table);
        break;
      }
      case 'hr':
        root.append(h('hr'));
        break;
      default:
        break;
    }
  }
  return { el: root, title, outline };
}

// =============================================================================== items + focus

const keyOf = (topic, anchor) => `${topic ?? '-'}|${anchor ?? '-'}`;

// Mark `el` as a focusable, commentable item.
function item(el, meta) {
  const key = meta.key || keyOf(meta.topic, meta.anchor);
  el.classList.add('item');
  el.dataset.key = key;
  S.meta.set(key, meta);
  el.addEventListener('click', (e) => {
    if (e.target.closest('button, a, .check, .chip.link, img, summary, .gutter')) return;
    if (S.nav.els.includes(el)) setFocus(el);
  });
  el.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a, .gutter')) return;
    S.meta.get(key)?.open?.();
  });
  return el;
}

function navRoot() {
  const c = ctx();
  if (c === 'panel') return $('#panel');
  if (c === 'side') return $('#side-body');
  return $('#main');
}

function rebuildNav() {
  const c = ctx();
  const root = navRoot();
  let cols = null;
  if (c === 'board') cols = [...root.querySelectorAll('.column')].map((col) => [...col.querySelectorAll('.item')]);
  const els = cols ? cols.flat() : [...root.querySelectorAll('.item')];
  S.nav = { ctx: c, els, cols };
  let idx = els.findIndex((e) => e.dataset.key === S.focus[c]);
  if (idx < 0 && els.length) idx = clamp(S.focusIdx[c] ?? 0, 0, els.length - 1);
  setFocus(idx >= 0 ? els[idx] : null);
}

function setFocus(el, { scroll = true, center = false } = {}) {
  for (const e of document.querySelectorAll('.item.focused')) e.classList.remove('focused');
  for (const g of document.querySelectorAll('.gutter')) g.remove();
  const c = S.nav.ctx;
  if (!el) { S.focus[c] = null; renderStatus(); return; }
  el.classList.add('focused');
  S.focus[c] = el.dataset.key;
  S.focusIdx[c] = S.nav.els.indexOf(el);
  if (c !== 'board' && c !== 'side') addGutter(el);
  if (scroll) el.scrollIntoView({ block: center ? 'center' : 'nearest' });
  if (c === 'side') {
    // keep the main pane's cursor in sync while browsing the sidebar
  } else if (sidebarShown()) {
    markSidebarCurrent();
  }
  renderStatus();
}

// L<line> / nvim / + buttons to the left of the focused block.
function addGutter(el) {
  const m = S.meta.get(el.dataset.key);
  if (!m) return;
  const path = m.file === 'doc' ? S.doc?.path : S.data?.path;
  const g = h('div', { class: 'gutter' });
  if (m.line && path) {
    g.append(h('button', { class: 'gbtn', type: 'button', title: `Copy ${path}:${m.line}`, text: `L${m.line}`, onclick: () => copyNote(`${path}:${m.line}`) }));
    g.append(h('button', { class: 'gbtn', type: 'button', title: 'Copy an nvim command for this line', text: 'nvim', onclick: () => copyNote(`nvim +${m.line} ${path}`) }));
  }
  if (m.topic !== undefined && m.kind !== 'side') g.append(h('button', { class: 'gbtn plus', type: 'button', title: 'Comment (␣ma)', text: '+', onclick: () => { setFocus(el, { scroll: false }); commentAdd(); } }));
  const host = el.tagName === 'TR' ? el.firstElementChild : el;
  if (host && g.childElementCount) host.append(g);
}

async function copyNote(text) {
  toast((await copyText(text)) ? `Copied: ${text}` : 'Copy failed', 'ok', 2500);
}

const focusedEl = () => S.nav.els.find((e) => e.dataset.key === S.focus[S.nav.ctx]) || null;
const focusedMeta = () => { const el = focusedEl(); return el ? S.meta.get(el.dataset.key) : null; };

function focusKey(c, key, opts) {
  S.focus[c] = key;
  if (S.nav.ctx === c) {
    const el = S.nav.els.find((e) => e.dataset.key === key);
    if (el) setFocus(el, opts);
  }
}

function locate(el) {
  const { cols } = S.nav;
  if (!cols || !el) return [-1, -1];
  for (let ci = 0; ci < cols.length; ci++) {
    const ri = cols[ci].indexOf(el);
    if (ri >= 0) return [ci, ri];
  }
  return [-1, -1];
}

function currentList() {
  const { cols, els } = S.nav;
  if (!cols) return els;
  const [ci] = locate(focusedEl());
  return ci >= 0 ? cols[ci] : els;
}

function moveBy(delta) {
  const list = currentList();
  if (!list.length) return;
  const i = list.indexOf(focusedEl());
  setFocus(list[clamp((i < 0 ? 0 : i) + delta, 0, list.length - 1)]);
}

// h/l: columns on the board; sidebar <-> main pane on Topics and in docs.
function moveCol(dir, count = 1) {
  const { cols } = S.nav;
  if (!cols) {
    if (!sidebarShown()) return;
    if (dir < 0 && !S.sideFocus) {
      if (!S.sidebar) { S.sidebar = true; localStorage.setItem('topicBoard.sidebar', '1'); }
      S.sideFocus = true;
      const cur = focusedMeta();
      if (cur) S.focus.side = S.doc ? sideKeyForDoc(cur) : `side|${cur.topic}`;
      render();
    } else if (dir > 0 && S.sideFocus) {
      S.sideFocus = false;
      render();
    }
    return;
  }
  let [ci, ri] = locate(focusedEl());
  if (ci < 0) { ci = dir > 0 ? -1 : cols.length; ri = 0; }
  let target = ci;
  for (let step = 0; step < count; step++) {
    let next = target + dir;
    while (next >= 0 && next < cols.length && !cols[next].length) next += dir;
    if (next < 0 || next >= cols.length) break;
    target = next;
  }
  if (target !== ci && cols[target]?.length) setFocus(cols[target][clamp(ri, 0, cols[target].length - 1)]);
}

function goEdge(last, count) {
  const list = currentList();
  if (!list.length) return;
  if (count) setFocus(list[clamp(count - 1, 0, list.length - 1)]);
  else setFocus(last ? list[list.length - 1] : list[0]);
}

function halfPage(dir, count) {
  const list = currentList();
  const cur = focusedEl();
  if (!list.length) return;
  if (!cur) return setFocus(list[0]);
  const scroller = cur.closest('.col-body, #panel, #side-body, #main') || $('#main');
  const dist = (scroller.clientHeight / 2) * (count || 1);
  const target = cur.getBoundingClientRect().top + dir * dist;
  const i = list.indexOf(cur);
  let best = i;
  let bestD = Infinity;
  for (let j = 0; j < list.length; j++) {
    if ((dir > 0 && j <= i) || (dir < 0 && j >= i)) continue;
    const d = Math.abs(list[j].getBoundingClientRect().top - target);
    if (d < bestD) { bestD = d; best = j; }
  }
  if (best === i) best = clamp(i + dir, 0, list.length - 1);
  scroller.scrollBy({ top: dir * dist, behavior: 'smooth' });
  setFocus(list[best], { scroll: false });
  setTimeout(() => list[best]?.isConnected && list[best].scrollIntoView({ block: 'nearest' }), 160);
}

// n / N: next item that needs the user (open question or action), wrapping.
function nextOpen(dir, count = 1) {
  const { els } = S.nav;
  if (!els.length) return;
  const open = (el) => S.meta.get(el.dataset.key)?.attention;
  let i = els.indexOf(focusedEl());
  let found = false;
  for (let c = 0; c < count; c++) {
    for (let step = 1; step <= els.length; step++) {
      const j = (((i + dir * step) % els.length) + els.length) % els.length;
      if (open(els[j])) { i = j; found = true; break; }
    }
  }
  if (found) setFocus(els[i]);
  else toast('Nothing open here.', 'warn', 2000);
}

// =============================================================================== render

function render() {
  S.meta.clear();
  S.renderedAt = new Date();
  renderTop();
  renderPageHead();
  const main = $('#main');
  if (!S.data) main.replaceChildren(h('div', { class: 'empty', text: 'Loading topics…' }));
  else if (S.doc) main.replaceChildren(viewDoc());
  else main.replaceChildren(VIEWS[S.tab]());
  main.dataset.view = S.doc ? 'doc' : S.tab;
  renderSidebar();
  renderPanel();
  decorateDrafts();
  document.body.classList.toggle('all-drafts', S.showAll);
  rebuildNav();
  renderStatus();
}

const fmtTime = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

function parseOrgTime(ts) {
  const m = /(\d{4})-(\d\d)-(\d\d)(?:\s+\w+)?(?:\s+(\d\d):(\d\d))?/.exec(ts || '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) : null;
}

function relTime(ts) {
  const d = parseOrgTime(ts);
  if (!d) return '';
  if (!/\d\d:\d\d/.test(ts)) {
    // Date-only stamps: count calendar days, not hours since midnight.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const days = Math.round((today - d) / 86400000);
    if (days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 45) return `${days}d ago`;
    return `${Math.floor(days / 30)}mo ago`;
  }
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 45) return `${Math.floor(s / 86400)}d ago`;
  return `${Math.floor(s / (86400 * 30))}mo ago`;
}

function btn(label, onclick, cls = '', disabled = false, title = null) {
  return h('button', { class: `btn ${cls}`, type: 'button', onclick, disabled, title }, label);
}

function renderTop() {
  $('#tabs').replaceChildren(...TABS.map((t) => h('button', {
    class: `tab${S.tab === t.id && !S.doc ? ' active' : ''}`, type: 'button',
    onclick: () => switchTab(t.id),
  }, t.label)));
  $('#where').textContent = `${location.hostname} · ${fmtTime(S.renderedAt || new Date())}`;
  const n = S.drafts.length;
  const theme = THEME_NAMES[document.documentElement.dataset.theme] || 'Mocha';
  $('#actions').replaceChildren(
    btn('↻ refresh', () => refreshAll(true)),
    btn(h('span', null, 'comments ', h('span', { class: 'bubble', text: String(n) })), listDrafts, n ? 'hot' : ''),
    btn(S.submitting ? 'Sending…' : 'Send to Mimir', submitDrafts, 'send', !n || S.submitting, 'Submit all draft comments (␣ms)'),
    btn('Find', topicPicker, '', false, '␣f'),
    btn('Commands', commandPalette, '', false, '␣p'),
    btn(h('span', null, h('span', { class: 'ring' }), theme), themeMenu, 'theme', false, 'Theme (␣tt cycles)'));
}

// Hint lines are built from the binding table, so they only ever name keys that are mapped.
const HINTS = {
  board: [[['h', 'l'], 'columns'], [['j', 'k'], 'cards'], [['<C-d>', '<C-u>'], 'half page'], [['gg', 'G'], 'first/last'],
    [['n', 'N'], 'next open'], [['zz'], 'center'], [['<CR>'], 'open'], [['i'], 'open items'], [['o'], 'doc'], [['<lt>', '>'], 'status'],
    [['<leader>ma'], 'comment'], [['<leader>mm'], 'actions'], [['<leader>ms'], 'send to Mimir'], [[']', '['], 'tabs'],
    [['<leader>f'], 'picker'], [['<leader>p'], 'commands'], [['g?'], 'help']],
  inbox: [[['j', 'k'], 'items'], [['<CR>'], 'go to topic'], [['x'], 'toggle action'], [['n', 'N'], 'next open'],
    [['<leader>ma'], 'comment'], [['<leader>me'], 'edit draft'], [['<leader>md'], 'delete draft'], [['<leader>ms'], 'send to Mimir'],
    [[']', '['], 'tabs'], [['<leader>f'], 'picker'], [['<leader>p'], 'commands'], [['g?'], 'help']],
};

function hintLine(view) {
  const mapped = new Set(BINDINGS.map((b) => b.lhs));
  return (HINTS[view] || [])
    .filter(([keys]) => keys.every((k) => mapped.has(k)))
    .map(([keys, label]) => `${keys.map((k) => dispKey(k).replace(/^<(C-.)>$/, '$1').replace(/^<CR>$/, 'Enter')).join('/')} ${label}`)
    .join(' · ');
}

function renderPageHead() {
  const show = !S.doc && S.tab !== 'topics';
  $('#pagehead').hidden = !show;
  $('#hints').hidden = !show;
  if (!show) return;
  $('#page-title').textContent = TABS.find((t) => t.id === S.tab)?.label || '';
  $('#hints').textContent = hintLine(S.tab);
  $('#filter').placeholder = S.tab === 'inbox' ? 'Filter inbox ( / )' : 'Filter cards ( / )';
}

// Status colours live in CSS (.st-<id> sets --sc); these are the pieces that use them.
const dot = (st) => h('span', { class: `dot st-${st}` });
const stHeader = (st, n, tag = 'div') => h(tag, { class: `st-head st-${st}` }, dot(st), h('span', { class: 'st-label', text: statusLabel(st) }), h('span', { class: 'st-count', text: String(n) }));
const chip = (text, cls = '') => h('span', { class: `chip ${cls}`, text });

function topicTags(t) {
  const tags = Array.isArray(t.tags) ? [...t.tags] : [];
  const repo = t.props?.REPO;
  if (repo) {
    const base = String(repo).replace(/^\[\[(?:file:)?|\]\]$/g, '').replace(/\/+$/, '').split('/').pop();
    if (base && !tags.includes(base)) tags.push(base);
  }
  return tags;
}

function counts(t) {
  return {
    actions: (t.actions || []).filter((a) => !a.done).length,
    questions: (t.questions || []).filter((q) => !q.answered).length,
    answered: (t.questions || []).filter((q) => q.answered).length,
    feedback: (t.comments || []).filter((c) => c.state !== 'addressed').length,
  };
}

function countPills(t) {
  const c = counts(t);
  return [
    c.actions ? h('span', { class: 'pill red', text: `${c.actions} action${c.actions === 1 ? '' : 's'}` }) : null,
    c.questions ? h('span', { class: 'pill yellow', text: `${c.questions} Q` }) : null,
    c.answered ? h('span', { class: 'pill teal', text: `${c.answered} Q&A` }) : null,
    c.feedback ? h('span', { class: 'pill mauve', text: `${c.feedback} FB` }) : null,
  ];
}

const needsAttention = (t) => { const c = counts(t); return c.actions > 0 || c.questions > 0; };

// ------------------------------------------------------------------------------- board

function viewBoard() {
  const list = visibleTopics();
  return h('div', { class: 'board' }, statuses().map((st) => {
    const cards = list.filter((t) => statusOf(t) === st.id);
    return h('section', { class: `column st-${st.id}${st.id === 'done' ? ' compact' : ''}` },
      stHeader(st.id, cards.length, 'header'),
      h('div', { class: 'col-body' }, cards.map(cardEl)));
  }));
}

function cardEl(t) {
  const nd = draftsOnTopic(t.id);
  const tags = topicTags(t);
  const plus = h('button', { class: 'card-plus', type: 'button', title: 'Comment (␣ma)', text: '+' });
  const el = h('article', { class: `card st-${statusOf(t)}` },
    h('div', { class: 'card-title', text: t.title }),
    h('div', { class: 'card-meta' },
      h('span', { class: 'slug mono', text: t.id }),
      t.updated ? h('span', { class: 'ago', text: relTime(t.updated) }) : null,
      countPills(t),
      t.doc ? h('span', { class: 'chip link', text: 'doc', title: 'Open doc (o)', onclick: (e) => { e.stopPropagation(); openDoc(t.id); } }) : null,
      nd ? h('span', { class: 'pill lav', text: `c${nd}` }) : null),
    tags.length ? h('div', { class: 'card-tags' }, tags.map((x) => chip(x))) : null,
    t.tldr ? h('div', { class: 'card-tldr serif' }, renderInline(firstLines(t.tldr, 4))) : null,
    plus);
  const node = item(el, {
    topic: t.id, anchor: 'topic', label: 'topic', quote: t.title, kind: 'topic', line: t.line,
    attention: needsAttention(t), open: () => jumpToTopics(t.id, 'topic'),
  });
  plus.addEventListener('click', (e) => { e.stopPropagation(); setFocus(node, { scroll: false }); commentAdd(); });
  return node;
}

// ------------------------------------------------------------------------------- topics (document view)

function kbd(...keys) {
  return keys.map((k) => h('kbd', { text: k }));
}

function helpParagraph(kind) {
  const p = h('p', { class: 'doc-help' });
  const parts = kind === 'doc'
    ? [['j', 'k'], ' block cursor; ', [']]', '[['], ' headings; ', ['h'], ' outline; ', ['Enter'], ' zoom an image; ', ['␣', 'm', 'a'], ' comment on the block; ', ['y'], ' yank; ', ['q'], ' back.']
    : ['Click a block (or ', ['j', 'k'], ') for the line cursor; its gutter copies the org line (', ['nvim'], ' for an nvim command), ', ['+'], ' comments. Keys: ',
      ['C-d', 'C-u'], ' ', ['gg', 'G'], ' move; ', ['h'], ' sidebar; ', ['Enter'], ' fold/open; ', ['o'], ' doc; ', ['x'], ' toggle action; ', ['/'], ' filter; ',
      [']g', '[g'], ' tabs; leader ', ['␣'], ': ', ['f'], ' topics, ', ['p'], ' commands, ', ['m', 'a'], ' comment on the cursor line, ', ['m', 's'], ' send to Mimir; ',
      ['y'], ' yank; ', ['z', 'z'], ' center (', ['Esc'], ' first if a control has focus).'];
  for (const x of parts) p.append(...(Array.isArray(x) ? kbd(...x) : [x]));
  return p;
}

function viewTopics() {
  const list = docTopics();
  const all = topics();
  const openQ = all.reduce((n, t) => n + counts(t).questions, 0);
  const page = h('div', { class: 'docpage' },
    h('h1', { class: 'serif doc-h1', text: 'Mimir topics' }),
    h('div', { class: 'doc-sub serif' },
      `updated ${latestUpdate(all) || '—'} · rendered ${fmtTime(S.renderedAt)} · ${all.length} topics`,
      openQ ? h('span', { class: 'pill yellow', text: `${openQ} open question${openQ === 1 ? '' : 's'}` }) : null),
    h('div', { class: 'doc-source mono' }, `source ${S.data?.path || ''} · `, h('span', { class: `live ${S.conn}`, text: S.conn === 'open' ? 'live' : S.conn })),
    helpParagraph('topics'),
    h('hr', { class: 'doc-rule' }));
  if (!list.length) page.append(h('div', { class: 'empty', text: all.length ? 'No topics match the filters.' : 'No topics yet.' }));
  for (const st of GROUP_ORDER) {
    const group = list.filter((t) => statusOf(t) === st);
    if (!group.length) continue;
    page.append(stHeader(st, group.length));
    for (const t of group) page.append(topicPanel(t));
  }
  return page;
}

function latestUpdate(list) {
  let best = null;
  for (const t of list) {
    const d = parseOrgTime(t.updated);
    if (d && (!best || d > best)) best = d;
  }
  return best ? fmtTime(best) : '';
}

function linkChip(label, value, onclick) {
  const v = String(value).replace(/^\[\[(?:file:)?|\]\]$/g, '').replace(/\]\[.*$/, '');
  return h('span', { class: 'chip link', title: v, onclick: onclick || (() => copyNote(v)) }, `${label} ${v.split('/').filter(Boolean).pop() || v}`);
}

function sectionLabel(text, ...extra) {
  return h('div', { class: 'sec-label' }, h('span', { text }), ...extra);
}

function togglePill(text, onclick) {
  return h('button', { class: 'tpill', type: 'button', text, onclick: (e) => { e.stopPropagation(); onclick(); } });
}

function flip(set, key) {
  if (set.has(key)) set.delete(key); else set.add(key);
  render();
}

function questionRow(t, q, extra) {
  return item(h('div', { class: `qrow${q.answered ? ' answered' : ''}` },
    h('div', { class: 'qline' }, h('span', { class: 'qbadge', text: 'Q' }),
      h('span', { class: 'qtext serif' }, renderInline(q.text)), extra || null),
    q.body ? h('div', { class: 'qbody serif' }, renderOrg(q.body).el) : null),
  { topic: t.id, anchor: `question:${q.index}`, label: `question:${q.index}`, quote: q.text, kind: 'question', line: q.line, attention: !q.answered, open: extra ? () => jumpToTopics(t.id, `question:${q.index}`) : null });
}

function actionRow(t, a, extra) {
  const check = h('span', { class: 'check', text: a.done ? '[x]' : '[ ]', title: 'toggle (x)', onclick: (e) => { e.stopPropagation(); toggleAction(t.id, a.index); } });
  return item(h('div', { class: `arow${a.done ? ' done' : ''}` }, check, h('span', { class: 'atext' }, renderInline(a.text)), extra || null),
    { topic: t.id, anchor: `action:${a.index}`, label: `action:${a.index}`, quote: a.text, kind: 'action', action: a.index, line: a.line, attention: !a.done, open: extra ? () => jumpToTopics(t.id, `action:${a.index}`) : null });
}

function topicPanel(t, { inPanel = false } = {}) {
  const st = statusOf(t);
  const c = counts(t);
  const sec = h('section', { class: `tpanel st-${st}` });
  sec.append(h('div', { class: 'tp-buttons' },
    st !== 'done' ? btn('mark done', () => mutate(`/api/topics/${encodeURIComponent(t.id)}/status`, { status: 'done' }), 'small') : null,
    inPanel ? btn('close', closePanel, 'small') : btn('hide', () => { S.ui.hidden.add(t.id); render(); toast(`Hidden ${t.title} for this session.`, 'info', 2500); }, 'small')));
  sec.append(h('div', { class: 'tp-pills' },
    h('span', { class: `pill outline st-${st}`, text: statusLabel(st) }),
    c.questions ? h('span', { class: 'pill yellow', text: `${c.questions} open Q` }) : null,
    c.actions ? h('span', { class: 'pill red', text: `${c.actions} action${c.actions === 1 ? '' : 's'}` }) : null,
    c.feedback ? h('span', { class: 'pill mauve', text: `${c.feedback} FB` }) : null));
  sec.append(item(h('h2', { class: 'tp-title', text: t.title }), {
    topic: t.id, anchor: 'topic', label: 'topic', quote: t.title, kind: 'topic', line: t.line,
    open: t.doc ? () => openDoc(t.id) : null,
  }));
  const props = Object.entries(t.props || {});
  sec.append(h('div', { class: 'tp-meta' },
    t.updated ? h('span', { class: 'mono muted', text: t.updated }) : null,
    chip(t.id, 'id'),
    topicTags(t).map((x) => chip(x)),
    t.props?.REPO ? linkChip('repo', t.props.REPO) : null,
    t.props?.PLAN ? linkChip('plan', t.props.PLAN) : null,
    t.doc ? linkChip('doc', t.doc, () => openDoc(t.id)) : null));
  if (props.length) {
    sec.append(h('details', { class: 'tp-props' }, h('summary', { text: `properties ${props.map(([k]) => k.toLowerCase()).join(' · ')}` }),
      h('div', { class: 'props mono' }, props.flatMap(([k, v]) => [h('span', { class: 'pk', text: k }), h('span', { class: 'pv', text: v })]))));
  }
  if (t.tldr) {
    sec.append(sectionLabel('TL;DR'));
    sec.append(item(h('div', { class: 'tldr serif' }, renderOrg(t.tldr).el),
      { topic: t.id, anchor: 'tldr', label: 'tldr', quote: firstLines(t.tldr), kind: 'tldr', line: t.tldr_line }));
  }
  const acts = t.actions || [];
  if (acts.length) {
    const done = acts.filter((a) => a.done);
    const showDone = S.ui.doneShown.has(t.id);
    sec.append(sectionLabel('Action items', done.length ? togglePill(showDone ? 'hide done' : `+${done.length} done`, () => flip(S.ui.doneShown, t.id)) : null));
    for (const a of acts) if (!a.done || showDone || S.ui.keepShown.has(`${t.id}|action:${a.index}`)) sec.append(actionRow(t, a));
  }
  const qs = t.questions || [];
  const openQs = qs.filter((q) => !q.answered);
  const answered = qs.filter((q) => q.answered);
  if (openQs.length) {
    sec.append(sectionLabel('Questions', h('span', { class: 'muted', text: `${answered.length} done` })));
    for (const q of openQs) sec.append(questionRow(t, q));
  }
  if (answered.length) {
    const shown = S.qaAll || S.ui.qaShown.has(t.id);
    sec.append(sectionLabel('Q&A', h('span', { class: 'muted', text: String(answered.length) }), togglePill(shown ? '▾ hide' : '▸ show', () => flip(S.ui.qaShown, t.id))));
    if (shown) for (const q of answered) sec.append(questionRow(t, q));
  }
  const comments = t.comments || [];
  if (comments.length) {
    sec.append(sectionLabel('Comments', h('span', { class: 'muted', text: `${c.feedback} open` })));
    for (const cm of comments) {
      const open = cm.state !== 'addressed';
      sec.append(item(h('div', { class: `crow${open ? '' : ' addressed'}` },
        h('div', { class: 'cline' }, h('span', { class: `pill ${open ? 'mauve' : 'outline'}`, text: open ? 'FEEDBACK' : 'ADDRESSED' }),
          h('span', { class: 'mono muted', text: [cm.anchor, cm.ts].filter(Boolean).join(' · ') })),
        cm.quote ? h('div', { class: 'quote serif', text: cm.quote }) : null,
        h('div', { class: 'cbody' }, renderOrg(cm.text).el),
        (cm.replies || []).map((r) => h('div', { class: 'reply' }, renderOrg(r).el))),
      { topic: t.id, anchor: `comment:${cm.index}`, label: `comment:${cm.index}`, quote: firstLines(cm.text, 2), kind: 'comment', line: cm.line }));
    }
  }
  (t.extra || []).forEach((x, i) => {
    const body = String(x.body || '');
    const nLines = body.split('\n').filter((l) => l.trim()).length;
    const key = `${t.id}|${i}`;
    const long = nLines > 8;
    const open = !long || S.ui.extraOpen.has(key);
    const meta = { topic: t.id, anchor: `extra:${i}`, label: x.title, quote: firstLines(body), kind: 'extra', line: x.line, open: long ? () => flip(S.ui.extraOpen, key) : null };
    if (!open) {
      sec.append(item(h('div', { class: 'fold', onclick: () => flip(S.ui.extraOpen, key) },
        h('span', { class: 'fold-arrow', text: '▸' }), h('b', { text: x.title }), h('span', { class: 'muted', text: ` (${nLines} lines)` }),
        h('span', { class: 'fold-hint', text: 'Enter to expand' })), meta));
    } else {
      sec.append(sectionLabel(x.title, long ? togglePill('▾ fold', () => flip(S.ui.extraOpen, key)) : null));
      sec.append(item(h('div', { class: 'extra serif' }, renderOrg(body).el), meta));
    }
  });
  if (inPanel && t.log?.length) {
    sec.append(sectionLabel('Log'));
    sec.append(h('ul', { class: 'log mono' }, t.log.slice(-8).map((l) => h('li', { text: l }))));
  }
  return sec;
}

function renderPanel() {
  const panel = $('#panel');
  const t = S.panel && topicById(S.panel);
  if (!t) { panel.hidden = true; panel.replaceChildren(); return; }
  panel.hidden = false;
  panel.replaceChildren(h('div', { class: 'panel-hint mono', text: 'open items · j/k move · x toggle · </> status · ␣ma comment · o doc · q close' }), topicPanel(t, { inPanel: true }));
}

function openPanel(id) {
  if (!topicById(id)) return;
  S.panel = id;
  S.focus.panel = keyOf(id, 'topic');
  S.focusIdx.panel = 0;
  render();
}

function closePanel() {
  S.panel = null;
  render();
}

// ------------------------------------------------------------------------------- sidebar

function sideKeyForDoc(meta) {
  // the outline entry of the heading at or above the focused block
  let best = S.outline[0]?.key;
  const idx = meta?.index ?? 0;
  for (const o of S.outline) {
    const m = /doc:(\d+)$/.exec(o.key);
    if (m && +m[1] <= idx) best = o.key;
  }
  return best ? `side|${best}` : null;
}

function renderSidebar() {
  const bar = $('#sidebar');
  const shown = sidebarShown();
  bar.hidden = !shown;
  document.body.classList.toggle('with-sidebar', shown);
  if (!shown) return;
  bar.classList.toggle('collapsed', !S.sidebar);
  $('#side-collapse').textContent = S.sidebar ? '«' : '»';
  const body = $('#side-body');
  if (!S.sidebar) { body.replaceChildren(); return; }
  $('#side-filter').hidden = !!S.doc;
  if (S.doc) {
    const t = topicById(S.doc.topic);
    body.replaceChildren(
      h('div', { class: 'side-title' }, h('button', { class: 'btn small', type: 'button', text: '← back', onclick: closeDoc }), h('span', { text: t?.title || '' })),
      h('div', { class: 'st-head plain', text: 'OUTLINE' }),
      ...S.outline.map((o) => item(h('div', { class: `side-entry outline-${o.level.toLowerCase()}`, onclick: () => jumpMain(o.key) }, o.text),
        { key: `side|${o.key}`, kind: 'side', open: () => jumpMain(o.key) })));
    return;
  }
  const all = visibleTopics().filter((t) => !S.ui.hidden.has(t.id));
  const chips = GROUP_ORDER.map((st) => {
    const n = all.filter((t) => statusOf(t) === st).length;
    return h('button', {
      class: `schip st-${st}${S.ui.status.has(st) ? ' on' : ''}`, type: 'button',
      onclick: () => { S.ui.status.has(st) ? S.ui.status.delete(st) : S.ui.status.add(st); render(); },
    }, `${statusLabel(st).toUpperCase()} ${n}`);
  });
  const check = (label, on, fn) => h('label', { class: 'scheck' },
    h('input', { type: 'checkbox', checked: on, onchange: (e) => { fn(e.target.checked); e.target.blur(); render(); } }), label);
  const list = docTopics();
  const groups = GROUP_ORDER.map((st) => [st, list.filter((t) => statusOf(t) === st)]).filter(([, g]) => g.length);
  body.replaceChildren(
    h('div', { class: 'schips' }, chips),
    check('only open questions', S.ui.onlyQ, (v) => { S.ui.onlyQ = v; }),
    check('hide done topics', S.ui.hideDone, (v) => { S.ui.hideDone = v; localStorage.setItem('topicBoard.hideDone', v ? '1' : '0'); }),
    ...(S.ui.hidden.size ? [h('button', { class: 'btn small', type: 'button', text: `show ${S.ui.hidden.size} hidden`, onclick: () => { S.ui.hidden.clear(); render(); } })] : []),
    ...groups.flatMap(([st, g]) => [stHeader(st, g.length), ...g.map((t) => {
      const c = counts(t);
      return item(h('div', { class: 'side-entry', onclick: () => jumpMain(keyOf(t.id, 'topic')) },
        h('span', { class: 'side-name', text: t.title }),
        h('span', { class: 'bubbles' },
          c.actions ? h('span', { class: 'bub red', text: String(c.actions) }) : null,
          c.questions ? h('span', { class: 'bub yellow', text: String(c.questions) }) : null)),
      { key: `side|${t.id}`, topic: t.id, anchor: 'topic', kind: 'side', attention: needsAttention(t), open: () => jumpMain(keyOf(t.id, 'topic')) });
    })]));
}

// Highlight the sidebar entry of whatever the main cursor is in.
function markSidebarCurrent() {
  const m = focusedMeta();
  for (const e of document.querySelectorAll('.side-entry.current')) e.classList.remove('current');
  if (!m) return;
  const key = S.doc ? sideKeyForDoc(m) : `side|${m.topic}`;
  const el = key && [...document.querySelectorAll('#side-body .item')].find((x) => x.dataset.key === key);
  if (el) { el.classList.add('current'); if (!S.sideFocus) el.scrollIntoView({ block: 'nearest' }); }
}

// From the sidebar: put the main cursor on `key` and go back to the main pane.
function jumpMain(key) {
  S.sideFocus = false;
  const c = S.doc ? 'doc' : S.tab;
  S.focus[c] = key;
  render();
  const el = S.nav.els.find((x) => x.dataset.key === key);
  if (el) setFocus(el, { center: true });
}

// ------------------------------------------------------------------------------- inbox

function viewInbox() {
  const list = visibleTopics().filter((t) => !S.ui.hidden.has(t.id));
  const page = h('div', { class: 'docpage inbox' });
  const topicChip = (t) => h('span', { class: 'chip link', text: t.title, onclick: (e) => { e.stopPropagation(); jumpToTopics(t.id, 'topic'); } });
  const qs = list.flatMap((t) => (t.questions || []).filter((q) => !q.answered).map((q) => [t, q]));
  const as = list.flatMap((t) => (t.actions || []).filter((a) => !a.done || S.ui.keepShown.has(`${t.id}|action:${a.index}`)).map((a) => [t, a]));
  const ny = list.filter((t) => statusOf(t) === 'needs-you');
  const group = (title, n) => h('div', { class: 'st-head plain' }, h('span', { class: 'st-label', text: title }), h('span', { class: 'st-count', text: String(n) }));
  if (!qs.length && !as.length && !ny.length && !S.drafts.length) {
    page.append(h('div', { class: 'empty', text: 'Nothing needs you.' }));
    return page;
  }
  if (qs.length) {
    page.append(group('QUESTIONS FOR YOU', qs.length));
    for (const [t, q] of qs) page.append(questionRow(t, q, topicChip(t)));
  }
  if (as.length) {
    page.append(group('ACTIONS FOR YOU', as.length));
    for (const [t, a] of as) page.append(actionRow(t, a, topicChip(t)));
  }
  if (ny.length) {
    page.append(group('NEEDS-YOU TOPICS', ny.length));
    for (const t of ny) {
      page.append(item(h('div', { class: `nyrow st-${statusOf(t)}` },
        h('div', { class: 'ny-title', text: t.title }),
        h('div', { class: 'card-meta' }, h('span', { class: 'slug mono', text: t.id }), t.updated ? h('span', { class: 'ago', text: relTime(t.updated) }) : null, countPills(t)),
        t.tldr ? h('div', { class: 'card-tldr serif' }, renderInline(firstLines(t.tldr, 3))) : null),
      { topic: t.id, anchor: 'topic', label: 'topic', quote: t.title, kind: 'topic', line: t.line, attention: true, open: () => jumpToTopics(t.id, 'topic') }));
    }
  }
  if (S.drafts.length) {
    page.append(group('YOUR DRAFT COMMENTS', S.drafts.length));
    for (const d of S.drafts) {
      page.append(item(h('div', { class: 'drow' },
        h('div', { class: 'cline' }, h('span', { class: 'pill lav', text: 'draft' }), h('span', { class: 'mono muted', text: draftWhere(d) }),
          h('span', { class: 'spacer' }),
          btn('edit', (e) => { e.stopPropagation(); editDraft(d.id); }, 'small'),
          btn('delete', (e) => { e.stopPropagation(); deleteDraft(d.id); }, 'small')),
        d.quote ? h('div', { class: 'quote serif', text: d.quote }) : null,
        d.text.split('\n').map((l) => h('div', { class: 'draft-line', text: l }))),
      { key: `draft|${d.id}`, topic: d.topic, anchor: d.anchor, label: d.label, quote: d.quote, kind: 'draft', draftId: d.id, open: () => editDraft(d.id) }));
    }
  }
  return page;
}

function jumpToTopics(topic, anchor) {
  S.panel = null;
  S.doc = null;
  S.sideFocus = false;
  S.ui.hidden.delete(topic);
  if (!docTopics().some((t) => t.id === topic)) { S.ui.status.clear(); S.ui.onlyQ = false; }
  if (anchor.startsWith('action:')) S.ui.doneShown.add(topic);
  if (anchor.startsWith('question:')) S.ui.qaShown.add(topic);
  S.tab = 'topics';
  localStorage.setItem('topicBoard.tab', 'topics');
  S.focus.topics = keyOf(topic, anchor);
  visit(topic, 'topic');
  render();
  const el = focusedEl();
  if (el) setFocus(el, { center: true });
}

// ------------------------------------------------------------------------------- doc view

async function loadDoc(id, { quiet = false } = {}) {
  try {
    const r = await api('GET', `/api/doc/${encodeURIComponent(id)}`);
    if (!S.doc || S.doc.topic !== id) return;
    if (quiet && S.doc.text === r.text && S.doc.path === r.path) return;
    S.doc = { topic: id, path: r.path, text: r.text, version: r.version };
  } catch (e) {
    if (!S.doc || S.doc.topic !== id) return;
    S.doc = { topic: id, error: e.status === 404 ? 'This topic has no doc (or the file is missing).' : e.message };
  }
  render();
}

function openDoc(id) {
  const t = topicById(id);
  if (!t) return;
  if (!t.doc) { toast('This topic has no doc. Add a :DOC: property pointing to docs/<id>.org.', 'warn'); return; }
  if (S.doc?.topic !== id) { S.focus.doc = null; S.focusIdx.doc = 0; }
  S.panel = null;
  S.sideFocus = false;
  S.doc = { topic: id, loading: true };
  visit(id, 'doc');
  render();
  $('#main').scrollTop = 0;
  loadDoc(id);
}

function closeDoc() {
  S.doc = null;
  S.sideFocus = false;
  render();
}

function viewDoc() {
  const t = topicById(S.doc.topic);
  const page = h('div', { class: 'docpage doc' });
  S.outline = [];
  page.append(h('div', { class: 'doc-source mono' },
    h('button', { class: 'btn small', type: 'button', text: '← q', onclick: closeDoc }), ' ',
    h('span', { class: 'chip', text: t ? t.title : S.doc.topic }), ' ',
    h('span', { text: S.doc.path || t?.doc || '' })));
  if (S.doc.loading) page.append(h('div', { class: 'empty', text: 'Loading doc…' }));
  else if (S.doc.error) page.append(h('div', { class: 'empty', text: S.doc.error }));
  else {
    // Image links resolve against the doc file's directory (t.doc is relative to the topics dir).
    const rel = String(t?.doc || '').replace(/^\[\[(?:file:)?|\]\]$/g, '').replace(/^\.\//, '');
    const dir = rel.includes('/') && !rel.startsWith('~') && !rel.startsWith('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const { el, title, outline } = renderOrg(S.doc.text, { doc: { topic: S.doc.topic }, baseDir: dir });
    S.outline = outline;
    page.append(h('h1', { class: 'serif doc-h1', text: title || t?.title || 'Doc' }), helpParagraph('doc'), h('hr', { class: 'doc-rule' }), h('div', { class: 'doc-body serif' }, el));
  }
  return page;
}

function nextHeading(dir, count = 1) {
  const { els } = S.nav;
  let i = els.indexOf(focusedEl());
  const isHead = (el) => {
    const m = S.meta.get(el.dataset.key);
    return m?.kind === 'heading' || m?.kind === 'topic';
  };
  for (let c = 0; c < count; c++) {
    let j = i + dir;
    while (j >= 0 && j < els.length && !isHead(els[j])) j += dir;
    if (j < 0 || j >= els.length) break;
    i = j;
  }
  if (i >= 0 && els[i]) setFocus(els[i]);
}

function openZoom(url, caption) {
  const img = h('img', { src: url, alt: caption || '' });
  const node = h('div', { class: 'zoom' }, img, caption ? h('div', { class: 'zoom-cap', text: caption }) : null);
  const layer = pushLayer({ name: 'zoom', mode: 'ZOOM', onKey: (e) => {
    if (['Escape', 'q', 'Enter', ' '].includes(e.key)) { e.preventDefault(); close(); }
  } });
  function close() { node.remove(); popLayer(layer); }
  node.addEventListener('click', close);
  $('#layers').append(node);
}

const VIEWS = { board: viewBoard, topics: viewTopics, inbox: viewInbox };

// ------------------------------------------------------------------------------- status line

function renderStatus() {
  const bar = $('#status');
  if (!bar) return;
  const top = S.layers[S.layers.length - 1];
  let mode = top?.mode || (S.filterMode ? 'FILTER' : S.nav.ctx === 'side' ? 'SIDEBAR' : S.doc ? 'DOC' : 'NORMAL');
  if (top?.name === 'editor' && S.editorMode) mode = `COMMENT · ${S.editorMode}`;
  const modeCls = mode.startsWith('COMMENT') ? 'm-comment' : ['PICK', 'FILTER', 'SIDEBAR'].includes(mode) ? 'm-pick' : mode === 'DOC' ? 'm-doc' : '';
  const m = focusedMeta();
  const t = m?.topic ? topicById(m.topic) : null;
  const where = m ? `${t ? t.title : m.topic || 'general'} · ${m.label || m.anchor || ''}${m.line ? ` · L${m.line}` : ''}` : (S.filter ? `filter: ${S.filter}` : '');
  const pending = dispKey(S.pendingStr || '');
  const pane = S.data?.target?.pane;
  bar.replaceChildren(
    h('span', { class: `mode ${modeCls}`, text: mode }),
    h('span', { class: 'pending', text: pending || ' ' }),
    h('span', { class: 'where', text: where }),
    h('span', { class: 'drafts-n', text: `▍${S.drafts.length} draft${S.drafts.length === 1 ? '' : 's'}${S.showAll ? ' (all)' : ''}` }),
    h('span', {
      class: `target${pane ? '' : ' none'}`, title: 'Delivery target (click to pick)',
      text: S.submitting ? '⟳ sending…' : pane ? `→ ${pane}` : '→ no target', onclick: () => pickTarget(),
    }),
    h('span', { class: `conn ${S.conn}`, text: S.conn === 'open' ? 'live' : S.conn }));
}

// =============================================================================== drafts

function loadDrafts() {
  try {
    const v = JSON.parse(localStorage.getItem(DRAFTS_KEY) || '[]');
    return Array.isArray(v) ? v.filter((d) => d && typeof d.text === 'string') : [];
  } catch {
    return [];
  }
}

function saveDrafts() {
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(S.drafts));
}

const draftsFor = (topic, anchor) => S.drafts.filter((d) => (d.topic ?? null) === (topic ?? null) && (d.anchor ?? null) === (anchor ?? null));
const draftsOnTopic = (id) => S.drafts.filter((d) => d.topic === id).length;

function draftWhere(d) {
  const t = d.topic ? topicById(d.topic) : null;
  return `${t ? t.title : d.topic || 'General'} · ${d.label || d.anchor || 'general'}`;
}

// Show drafts under their items: a ▍ sign on the item and ┃-prefixed lines after it.
function decorateDrafts() {
  for (const root of [$('#main'), $('#panel')]) {
    for (const el of root.querySelectorAll('.item')) {
      const m = S.meta.get(el.dataset.key);
      if (!m) continue;
      const marks = Object.entries(S.marks).filter(([, p]) => p.key === el.dataset.key && (p.doc || null) === (S.doc?.topic || null)).map(([c]) => c);
      if (marks.length) el.append(h('span', { class: 'markbadge', text: marks.join('') }));
      if (m.draftId) continue;
      const ds = draftsFor(m.topic, m.anchor);
      if (!ds.length) continue;
      el.classList.add('has-draft');
      const lines = ds.flatMap((d) => d.text.split('\n').map((l) => h('div', { class: 'draft-line', text: l })));
      if (el.tagName === 'TR') {
        el.after(h('tr', { class: 'drafts' }, h('td', { colspan: String(el.children.length) }, lines)));
      } else {
        el.after(h('div', { class: 'drafts' }, lines));
      }
    }
  }
}

function addDraft(meta, text) {
  S.drafts.push({
    id: uid(), topic: meta.topic ?? null, anchor: meta.anchor ?? null, label: meta.label || meta.anchor || null,
    quote: meta.quote || '', kind: meta.kind || null, line: meta.line || null, text, ts: new Date().toISOString(),
  });
  saveDrafts();
  render();
}

function editorTitle(topic, label) {
  const t = topic ? topicById(topic) : null;
  return `Comment · ${t ? t.title : topic || 'General'} · ${label || 'general'}`;
}

// Text selected with the mouse inside an item becomes the quote of a comment on that item.
function selectionTarget() {
  const sel = window.getSelection();
  const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
  if (!text) return null;
  const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  const el = node?.closest?.('.item');
  if (!el || !S.nav.els.includes(el)) return null;
  sel.removeAllRanges();
  return { el, text };
}

// What the comment is about, shown above the editor: a copy of the block as rendered.
function previewFromEl(el) {
  const c = el.cloneNode(true);
  for (const x of c.querySelectorAll('.gutter, .markbadge, .card-plus, .drafts, .code-copy')) x.remove();
  for (const x of [c, ...c.querySelectorAll('.item')]) {
    x.classList.remove('item', 'focused', 'has-draft', 'current');
    x.removeAttribute('data-key');
  }
  const node = c.tagName === 'TR' ? h('table', null, h('tbody', null, c)) : c.tagName === 'LI' ? h('ul', null, c) : c;
  return h('div', { class: 'org' }, node);
}

function previewFromQuote(quote, kind) {
  if (!quote) return null;
  if (kind === 'code') return h('div', { class: 'org' }, h('pre', { class: 'example', text: quote }));
  return renderOrg(quote).el;
}

function previewHeader(meta) {
  const t = meta.topic ? topicById(meta.topic) : null;
  return {
    header: `${t ? t.title : meta.topic || 'General'} · ${meta.label || meta.anchor || 'general'}${meta.line ? ` · L${meta.line}` : ''}`,
    status: t ? `st-${statusOf(t)}` : '',
  };
}

function commentAdd() {
  const picked = selectionTarget();
  if (picked) {
    setFocus(picked.el, { scroll: false });
    const base = S.meta.get(picked.el.dataset.key);
    if (base && !base.draftId) {
      const meta = { ...base, quote: picked.text, kind: 'selection' };
      return openEditor({
        title: editorTitle(meta.topic, meta.label || meta.anchor), ...previewHeader(meta),
        preview: previewFromQuote(picked.text), anchorEl: picked.el, onSave: (text) => addDraft(meta, text),
      });
    }
  }
  const m = focusedMeta();
  if (!m) return commentGeneral();
  if (m.draftId) return editDraft(m.draftId);
  const el = focusedEl();
  openEditor({
    title: editorTitle(m.topic, m.label || m.anchor), ...previewHeader(m),
    preview: el ? previewFromEl(el) : previewFromQuote(m.quote, m.kind), anchorEl: el,
    onSave: (text) => addDraft(m, text),
  });
}

function commentGeneral() {
  const m = focusedMeta();
  const topic = m?.topic && topicById(m.topic) ? m.topic : null;
  const meta = { topic, anchor: topic ? 'topic' : null, label: topic ? 'general' : 'general', quote: '' };
  openEditor({ title: editorTitle(topic, 'general'), anchorEl: null, onSave: (text) => addDraft(meta, text) });
}

function editDraft(id) {
  const d = S.drafts.find((x) => x.id === id);
  if (!d) return;
  const el = S.nav.els.find((e) => e.dataset.key === `draft|${id}` || e.dataset.key === keyOf(d.topic, d.anchor));
  openEditor({
    title: editorTitle(d.topic, d.label || d.anchor), ...previewHeader(d),
    preview: previewFromQuote(d.quote, d.kind), initial: d.text, anchorEl: el || null,
    onSave: (text) => {
      const cur = S.drafts.find((x) => x.id === id);
      if (cur) cur.text = text;
      else S.drafts.push({ ...d, text });
      saveDrafts();
      render();
    },
  });
}

function deleteDraft(id) {
  S.drafts = S.drafts.filter((d) => d.id !== id);
  saveDrafts();
  render();
}

// Drafts "under the cursor": the focused draft row, or those on the focused item.
function draftsUnderCursor() {
  const m = focusedMeta();
  if (!m) return [];
  if (m.draftId) return S.drafts.filter((d) => d.id === m.draftId);
  return draftsFor(m.topic, m.anchor);
}

function withDraftUnderCursor(verb, fn) {
  const ds = draftsUnderCursor();
  if (!ds.length) return toast('No draft comment here.', 'warn');
  if (ds.length === 1) return fn(ds[0].id);
  openPicker({
    title: `${verb} which draft?`,
    items: ds.map((d) => ({ label: firstLines(d.text, 1), detail: draftWhere(d), value: d.id })),
    onSelect: fn,
  });
}

function jumpDraft(dir, count = 1) {
  const { els } = S.nav;
  if (!els.length) return;
  const has = (el) => {
    const m = S.meta.get(el.dataset.key);
    return m && (m.draftId || draftsFor(m.topic, m.anchor).length);
  };
  let i = els.indexOf(focusedEl());
  let found = false;
  for (let c = 0; c < count; c++) {
    for (let step = 1; step <= els.length; step++) {
      const j = (((i + dir * step) % els.length) + els.length) % els.length;
      if (has(els[j])) { i = j; found = true; break; }
    }
  }
  if (found) setFocus(els[i]);
  else toast('No draft comments in this view.', 'warn');
}

function listDrafts() {
  if (!S.drafts.length) return toast('No draft comments.', 'warn');
  const items = () => S.drafts.map((d) => ({ label: firstLines(d.text, 1).slice(0, 60), detail: draftWhere(d), value: d.id }));
  openPicker({
    title: `Drafts (${S.drafts.length})`,
    items: items(),
    onSelect: (id) => revealDraft(id),
    onDelete: (id, picker) => { deleteDraft(id); picker.setItems(items()); },
  });
}

function revealDraft(id) {
  const d = S.drafts.find((x) => x.id === id);
  if (!d) return;
  if (!d.topic || !topicById(d.topic)) {
    S.doc = null; S.panel = null;
    switchTab('inbox');
    return focusKey('inbox', `draft|${id}`);
  }
  if (String(d.anchor).startsWith('doc:')) {
    S.focus.doc = keyOf(d.topic, d.anchor);
    if (S.doc?.topic === d.topic) return focusKey('doc', S.focus.doc);
    S.doc = { topic: d.topic, loading: true };
    render();
    return loadDoc(d.topic);
  }
  jumpToTopics(d.topic, d.anchor || 'topic');
}

function clearDrafts() {
  if (!S.drafts.length) return toast('No draft comments.', 'warn');
  confirm(`Delete all ${S.drafts.length} draft comment(s)?`, ['Delete all', 'Cancel'], (c) => {
    if (c !== 'Delete all') return;
    S.drafts = [];
    saveDrafts();
    render();
    toast('Deleted all drafts.', 'ok');
  });
}

function sendAnchor(d) {
  return String(d.anchor || '').startsWith('doc:') && d.label && d.label !== 'doc'
    ? `${d.anchor} ${d.label.replace(/^doc\s*/, '')}` : d.anchor;
}

// The same layout the server sends, so a copied review reads like a submitted one.
function formatDrafts(drafts) {
  const out = [`Topic board feedback: please address the following ${drafts.length} comment(s).`, ''];
  drafts.forEach((d, i) => {
    const t = d.topic ? topicById(d.topic) : null;
    out.push(d.topic ? `## ${i + 1}. ${t ? t.title : d.topic} (${d.topic}) · ${sendAnchor(d) || 'topic'}` : `## ${i + 1}. General`);
    if (d.quote) out.push(...d.quote.split('\n').map((l) => `> ${l}`), '');
    out.push(d.text, '');
  });
  return out.join('\n');
}

async function copyDrafts() {
  if (!S.drafts.length) return toast('No draft comments.', 'warn');
  const ok = await copyText(formatDrafts(S.drafts));
  toast(ok ? `Copied ${S.drafts.length} comment(s) to the clipboard.` : 'Copy failed.', ok ? 'ok' : 'error');
}

async function pickTarget(then) {
  let agents = [];
  try { agents = await api('GET', '/api/agents'); } catch (e) { toast(`Could not list agents: ${e.message}`, 'error'); }
  if (!Array.isArray(agents) || !agents.length) {
    toast('No herdr agents found.', 'warn');
    if (then) then();
    return;
  }
  openPicker({
    title: 'Deliver to which agent?',
    items: agents.map((a) => ({ label: a.pane, detail: [a.status, a.title, a.cwd].filter(Boolean).join(' · '), value: a.pane })),
    onSelect: async (pane) => {
      try {
        const r = await api('POST', '/api/target', { pane });
        applyState(r?.state ?? r);
        if (!S.data?.target || S.data.target.pane !== pane) await loadState();
        toast(`Delivery target: ${pane}`, 'ok');
      } catch (e) {
        toast(`Could not set target: ${e.message}`, 'error');
        return;
      }
      if (then) then();
    },
  });
}

async function submitDrafts() {
  if (S.submitting) return toast('Already submitting…', 'warn');
  if (!S.drafts.length) return toast('No draft comments to submit.', 'warn');
  if (!S.data?.target?.pane) return pickTarget(() => doSubmit());
  return doSubmit();
}

async function doSubmit() {
  const sending = S.drafts.map((d) => ({ ...d }));
  S.submitting = true;
  renderStatus();
  const note = toast(`Submitting ${sending.length} comment(s)…`, 'info', 20000);
  try {
    const r = await api('POST', '/api/submit', {
      comments: sending.map((d) => ({ topic: d.topic ?? null, anchor: sendAnchor(d) || 'topic', quote: d.quote || '', text: d.text })),
    });
    // Keep drafts added or edited while the request was in flight.
    const sent = new Map(sending.map((d) => [d.id, d.text]));
    S.drafts = S.drafts.filter((d) => sent.get(d.id) !== d.text);
    saveDrafts();
    if (!applyState(r?.state)) render();
    if (r?.delivered) toast(`Sent ${r.written} comment(s). ${r.detail || ''}`.trim(), 'ok');
    else toast(`Recorded ${r?.written ?? sending.length} comment(s) in Org, but not delivered: ${r?.detail || 'unknown'}`, 'warn', 12000);
  } catch (e) {
    toast(`Submit failed; drafts kept. ${e.message}`, 'error');
  } finally {
    note.remove();
    S.submitting = false;
    renderStatus();
  }
}

function toggleDraftView() {
  S.showAll = !S.showAll;
  localStorage.setItem('topicBoard.showAll', S.showAll ? '1' : '0');
  document.body.classList.toggle('all-drafts', S.showAll);
  renderStatus();
}

// =============================================================================== layers + picker

function pushLayer(layer) {
  S.layers.push(layer);
  resetPending();
  renderStatus();
  return layer;
}

function popLayer(layer) {
  const i = S.layers.indexOf(layer);
  if (i >= 0) S.layers.splice(i, 1);
  renderStatus();
}

function fuzzyScore(q, s) {
  if (!q) return 0;
  s = s.toLowerCase();
  const sub = s.indexOf(q);
  if (sub >= 0) return sub * 0.01;
  let pos = -1;
  let first = -1;
  for (const ch of q) {
    pos = s.indexOf(ch, pos + 1);
    if (pos < 0) return null;
    if (first < 0) first = pos;
  }
  return 1 + (pos - first) + first * 0.01;
}

// A Snacks-like picker: type to filter (insert), Esc to the list (normal: j/k, gg/G, dd, Enter, q).
function resumePicker() {
  if (!S.lastPicker) return toast('No picker to resume', 'warn', 1200);
  openPicker({ ...S.lastPicker.args, query: S.lastPicker.query });
}

function openPicker(args) {
  const { title, items, onSelect, onDelete, onCancel, startNormal = false, initial = 0, query = '', remember = !startNormal } = args;
  let all = items;
  let filtered = [];
  let sel = initial;
  let normal = startNormal;
  let pendingKey = '';
  const input = h('input', { class: 'picker-input', placeholder: 'filter…', spellcheck: 'false', autocomplete: 'off' });
  const list = h('div', { class: 'picker-list' });
  const foot = h('div', { class: 'float-foot', text: `<CR> select · <Esc> list/close · j/k${onDelete ? ' · dd delete' : ''}` });
  const box = h('div', { class: 'float picker' }, h('div', { class: 'float-title', text: ` ${title} ` }), input, list, foot);
  const back = h('div', { class: 'backdrop' }, box);
  back.addEventListener('mousedown', (e) => { if (e.target === back) cancel(); });
  const layer = pushLayer({ name: 'picker', mode: 'PICK', onKey });
  let done = false;

  function refilter() {
    const q = input.value.trim().toLowerCase();
    filtered = all
      .map((it, i) => ({ it, i, s: fuzzyScore(q, `${it.label} ${it.detail || ''}`) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => a.s - b.s || a.i - b.i)
      .map((x) => x.it);
    sel = clamp(sel, 0, Math.max(0, filtered.length - 1));
    draw();
  }
  function draw() {
    box.classList.toggle('normal', normal);
    list.replaceChildren(...(filtered.length ? filtered.map((it, i) => h('div', {
      class: `picker-row${i === sel ? ' sel' : ''}`,
      onclick: () => { sel = i; accept(); },
    }, h('span', { class: 'picker-label', text: it.label }), it.detail ? h('span', { class: 'picker-detail', text: it.detail }) : null))
      : [h('div', { class: 'picker-empty', text: 'no matches' })]));
    list.children[sel]?.scrollIntoView({ block: 'nearest' });
  }
  function finish() {
    if (done) return false;
    done = true;
    back.remove();
    popLayer(layer);
    return true;
  }
  function accept() {
    const it = filtered[sel];
    if (!it) return;
    if (finish()) onSelect(it.value);
  }
  function cancel() {
    if (finish() && onCancel) onCancel();
  }
  function moveSel(d) { sel = clamp(sel + d, 0, Math.max(0, filtered.length - 1)); draw(); }
  function del() {
    const it = filtered[sel];
    if (it && onDelete) onDelete(it.value, api_);
  }
  function onKey(e) {
    const k = e.key;
    const ctrl = e.ctrlKey;
    if (k === 'Enter') { e.preventDefault(); return accept(); }
    if (k === 'ArrowDown' || (ctrl && (k === 'n' || k === 'j'))) { e.preventDefault(); return moveSel(1); }
    if (k === 'ArrowUp' || (ctrl && (k === 'p' || k === 'k'))) { e.preventDefault(); return moveSel(-1); }
    if (ctrl && k === 'x') { e.preventDefault(); return del(); }
    if (!normal) {
      if (k === 'Escape') { e.preventDefault(); normal = true; input.blur(); draw(); }
      return; // typing goes to the input
    }
    if (e.target === input) return;
    e.preventDefault();
    const pk = pendingKey;
    pendingKey = '';
    if (k === 'Escape' || k === 'q') return cancel();
    if (k === 'j') return moveSel(1);
    if (k === 'k') return moveSel(-1);
    if (k === 'G') { sel = Math.max(0, filtered.length - 1); return draw(); }
    if (k === 'g') { if (pk === 'g') { sel = 0; draw(); } else pendingKey = 'g'; return; }
    if (k === 'd') { if (pk === 'd') del(); else pendingKey = 'd'; return; }
    if (k === 'i' || k === '/' || k === 'a') { normal = false; input.focus(); draw(); }
  }
  const api_ = {
    setItems(next) {
      all = next;
      if (!all.length) return cancel();
      refilter();
    },
  };
  input.value = query;
  input.addEventListener('input', () => { sel = 0; refilter(); if (remember) S.lastPicker = { args, query: input.value }; });
  if (remember) S.lastPicker = { args, query };
  input.addEventListener('focus', () => { if (normal) { normal = false; draw(); } });
  $('#layers').append(back);
  refilter();
  if (!normal) input.focus();
  else document.activeElement?.blur?.();
  return api_;
}

function confirm(title, choices, cb) {
  openPicker({
    title,
    items: choices.map((c) => ({ label: c, value: c })),
    onSelect: cb,
    onCancel: () => cb(null),
    startNormal: true,
  });
}

// =============================================================================== editor

let CMV; // undefined: not tried; false: failed; module otherwise
let ACTIVE_EDITOR = null;

async function loadCM() {
  if (CMV !== undefined) return CMV;
  try {
    CMV = await import('./vendor/cm-vim.mjs');
    const { Vim } = CMV;
    const later = (fn) => setTimeout(fn, 0); // let vim finish handling the ex command first
    Vim.defineEx('write', 'w', () => later(() => ACTIVE_EDITOR?.save()));
    Vim.defineEx('wq', 'wq', () => later(() => ACTIVE_EDITOR?.save()));
    Vim.defineEx('xit', 'x', () => later(() => ACTIVE_EDITOR?.save()));
    const quit = (_cm, p) => {
      const bang = String(p?.argString || '').trim().startsWith('!');
      later(() => (bang ? ACTIVE_EDITOR?.discard() : ACTIVE_EDITOR?.quit()));
    };
    Vim.defineEx('quit', 'q', quit);
    Vim.defineEx('close', 'clo', quit);
  } catch (e) {
    console.warn('CodeMirror bundle unavailable, using a textarea', e);
    CMV = false;
  }
  return CMV;
}

// The comment editor, monku-style: a small rounded float near the item, vim keys, starts in insert.
async function openEditor({ title, preview, header, status, initial = '', anchorEl, onSave }) {
  if (ACTIVE_EDITOR) return;
  const ed = { closed: false, asking: false };
  ACTIVE_EDITOR = ed; // claim it before awaiting so a second trigger is ignored
  const cm = await loadCM();
  const host = h('div', { class: 'editor-host' });
  const box = h('div', { class: 'float editor' },
    h('div', { class: 'float-title', text: ` ${title} ` }),
    preview ? h('div', { class: `editor-preview ${status || ''}` }, h('div', { class: 'ep-head mono', text: header || '' }), h('div', { class: 'ep-body serif' }, preview)) : null,
    host,
    h('div', { class: 'float-foot', text: cm ? ' <CR> or :w save · q or :q close ' : ' <C-s> save · <Esc> close ' }));
  const back = h('div', { class: 'backdrop clear' }, box);
  $('#layers').append(back);

  // Place under the item (or above it if there is no room); general comments sit at the bottom.
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(720, Math.floor(vw * 0.9));
  box.style.width = `${width}px`;
  const height = () => box.getBoundingClientRect().height || 300;
  // Below the item if it fits, else above it, else centred; never off screen.
  const place = () => {
    const r = anchorEl?.isConnected ? anchorEl.getBoundingClientRect() : null;
    const hgt = height();
    let top;
    let left = (vw - width) / 2;
    if (r) {
      const below = r.bottom + 14;
      const above = r.top - hgt - 14;
      if (below + hgt <= vh - 40) top = below;
      else if (above >= 50) top = above;
      else top = (vh - hgt) / 2;
      left = clamp(r.left, 12, vw - width - 12);
    } else {
      top = vh - hgt - 44;
    }
    const bottomLimit = vh - (document.getElementById('status')?.offsetHeight || 22) - 10; // stay above the status line
    top = clamp(top, 10, Math.max(10, bottomLimit - hgt));
    box.style.top = `${top}px`;
    box.style.left = `${left}px`;
  };

  const layer = pushLayer({ name: 'editor', mode: 'COMMENT', onKey: () => {} });
  let view = null;
  let ta = null;
  const text = () => (view ? view.state.doc.toString() : ta.value).trim();
  const original = initial.trim();

  function close() {
    if (ed.closed) return;
    ed.closed = true;
    view?.destroy();
    back.remove();
    popLayer(layer);
    S.editorMode = '';
    if (ACTIVE_EDITOR === ed) ACTIVE_EDITOR = null;
    renderStatus();
  }
  ed.save = () => {
    if (ed.closed) return;
    const t = text();
    close();
    if (t) onSave(t);
  };
  ed.discard = close;
  const refocus = () => (view ? view.focus() : ta.focus());
  ed.quit = () => {
    if (ed.closed || ed.asking) return;
    if (text() === original) return close();
    ed.asking = true;
    // Save first so that accepting straight away saves, like monku.
    confirm('Save this comment?', ['Save', 'Discard', 'Keep editing'], (choice) => {
      ed.asking = false;
      if (choice === 'Save') ed.save();
      else if (choice === 'Discard') close();
      else refocus();
    });
  };

  back.addEventListener('mousedown', (e) => { if (e.target === back) { e.preventDefault(); ed.quit(); } });

  if (cm) {
    view = new cm.EditorView({
      parent: host,
      state: cm.EditorState.create({
        doc: initial,
        extensions: [cm.vim({ status: true }), cm.minimalSetup, cm.EditorView.lineWrapping,
          cm.EditorView.updateListener.of((u) => { if (u.heightChanged) place(); })],
      }),
    });
    const cmv = cm.getCM(view);
    cmv.on('vim-mode-change', (ev) => {
      S.editorMode = String(ev?.mode || 'normal').toUpperCase() + (ev?.subMode ? `-${ev.subMode.toUpperCase()}` : '');
      renderStatus();
    });
    // Editor-level keys, checked before vim sees them: <C-s> always; <CR>, q, <Esc> in plain normal mode.
    box.addEventListener('keydown', (e) => {
      if (ed.asking) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); e.stopPropagation(); ed.save(); return; }
      if (!view.contentDOM.contains(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
      const vs = cmv.state.vim;
      if (!vs || vs.insertMode || vs.visualMode) return;
      const is = vs.inputState;
      if (is && (is.keyBuffer?.length || is.operator || is.prefixRepeat?.length || is.motionRepeat?.length || is.registerName)) return;
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); ed.save(); }
      else if (e.key === 'Escape' || e.key === 'q') { e.preventDefault(); e.stopPropagation(); ed.quit(); }
    }, true);
    place();
    view.focus();
    if (initial) {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      cm.Vim.handleKey(cmv, 'A', 'mapping');
    } else {
      cm.Vim.handleKey(cmv, 'i', 'mapping');
    }
    S.editorMode = 'INSERT';
  } else {
    ta = h('textarea', { spellcheck: 'true' });
    ta.value = initial;
    host.append(ta);
    ta.addEventListener('keydown', (e) => {
      if (ed.asking) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); ed.save(); }
      else if (e.key === 'Escape') { e.preventDefault(); ed.quit(); }
    });
    place();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    S.editorMode = 'INSERT';
  }
  renderStatus();
}

// =============================================================================== keymap (keys.js) + which-key

// The key engine (keys.js) owns the tries, counts, <leader>, timeouts and which-key timing.
// Overlays (picker, editor, help, zoom) take keys through S.layers instead; see the listener below.
const KEYS = createKeys({
  leader: ' ',
  timeoutlen: 300,
  onPending: (s) => { S.pendingStr = s; renderStatus(); },
  onWhichKey: (wk) => (wk ? showWhichKey(wk) : hideWhichKey()),
  onUnknown: (seq) => { S.pendingStr = ''; renderStatus(); if (seq.length > 1) toast(`No mapping: ${seq}`, 'warn', 1200); },
});

const dispKey = (k) => String(k).replace(/<leader>/g, '␣').replace(/<Space>/g, '␣').replace(/<lt>/g, '<');

function resetPending() {
  KEYS.reset();
  S.pendingStr = '';
  hideWhichKey();
}

function showWhichKey({ prefix, items }) {
  const box = $('#whichkey');
  box.replaceChildren(h('div', { class: 'wk-title', text: dispKey(prefix) }),
    ...items.flatMap((it) => [h('span', { class: 'wk-key', text: dispKey(it.key) }),
      h('span', { class: it.isGroup ? 'wk-group' : '', text: it.isGroup ? `+${it.desc || 'more'}` : it.desc })]));
  box.hidden = false;
}

function hideWhichKey() {
  const box = $('#whichkey');
  if (box) box.hidden = true;
}

function isTyping(t) {
  return t instanceof Element && !!t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .cm-editor');
}

// One keydown listener: overlays first, then nothing while typing, then the engine.
document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const top = S.layers[S.layers.length - 1];
  if (top) { top.onKey(e); return; }
  if (isTyping(e.target)) return;
  if (e.altKey || e.metaKey) return;
  KEYS.handle(e);
});

// =============================================================================== bindings

function switchTab(id) {
  if (!TABS.some((t) => t.id === id)) return;
  S.tab = id;
  S.panel = null;
  S.doc = null;
  S.sideFocus = false;
  localStorage.setItem('topicBoard.tab', id);
  render();
  focusedEl()?.scrollIntoView({ block: 'center' });
}

function cycleTab(d, count = 1) {
  const i = TABS.findIndex((t) => t.id === S.tab);
  const n = TABS.length;
  switchTab(TABS[(((i + d * count) % n) + n) % n].id);
}

function closeTop() {
  if (S.sideFocus) { S.sideFocus = false; return render(); }
  if (S.panel) return closePanel();
  if (S.doc) return closeDoc();
  if (S.filter) { setFilter(''); }
}

function moveStatus(dir) {
  const m = focusedMeta();
  if (!m?.topic || S.doc) return;
  const t = topicById(m.topic);
  if (!t) return;
  const i = STATUS_IDS.indexOf(statusOf(t));
  const next = STATUS_IDS[i + dir];
  if (!next) return;
  mutate(`/api/topics/${encodeURIComponent(t.id)}/status`, { status: next });
}

function toggleAction(topic, index) {
  S.ui.keepShown.add(`${topic}|action:${index}`); // keep it listed (struck) so x again undoes it
  mutate(`/api/topics/${encodeURIComponent(topic)}/actions/${index}/toggle`);
}

function toggleFocusedAction() {
  const m = focusedMeta();
  if (!m || m.action === undefined) return toast('Focus an action to toggle it.', 'warn');
  toggleAction(m.topic, m.action);
}

function openFocused() {
  const m = focusedMeta();
  if (m?.open) m.open();
}

function openItems() {
  const m = focusedMeta();
  if (!m?.topic || !topicById(m.topic)) return toast('Focus a topic first.', 'warn');
  openPanel(m.topic);
}

function openFocusedDoc() {
  const m = focusedMeta();
  const id = m?.topic || S.panel;
  if (!id) return toast('Focus a topic first.', 'warn');
  openDoc(id);
}

function setFilter(v) {
  S.filter = v;
  $('#filter').value = v;
  $('#side-filter').value = v;
  render();
}

function focusFilter() {
  const f = sidebarShown() && S.sidebar && !S.doc ? $('#side-filter') : $('#filter');
  if (f.closest('[hidden]')) return;
  f.focus();
  f.select();
}

function centerFocused() {
  focusedEl()?.scrollIntoView({ block: 'center' });
}

async function yankFocused() {
  const m = focusedMeta();
  const el = focusedEl();
  if (!m && !el) return;
  const text = m?.quote && m.kind !== 'code' ? m.quote : (el?.innerText || '').trim();
  const ok = await copyText(text);
  toast(ok ? `Yanked ${text.split('\n').length} line(s)` : 'Copy failed', ok ? 'ok' : 'error', 1800);
}

function toggleSidebar() {
  if (!sidebarShown()) return toast('The sidebar is on the Topics tab and in docs.', 'warn', 2000);
  S.sidebar = !S.sidebar;
  if (!S.sidebar) S.sideFocus = false;
  localStorage.setItem('topicBoard.sidebar', S.sidebar ? '1' : '0');
  render();
}

async function refreshAll(say) {
  await loadState();
  if (S.doc) await loadDoc(S.doc.topic, { quiet: true });
  if (say) toast('Reloaded', 'ok', 1200);
}

function topicPicker() {
  openPicker({
    title: 'Find topic',
    items: topics().flatMap((t) => [{ label: t.title, detail: `${statusLabel(statusOf(t))} · ${t.id}`, value: t.id },
      ...(t.doc ? [{ label: `${t.title} — doc`, detail: `doc · ${t.doc}`, value: `doc:${t.id}` }] : [])]),
    onSelect: (id) => {
      pushJump();
      if (id.startsWith('doc:')) return openDoc(id.slice(4));
      if (S.tab === 'board' && !S.doc && !S.panel) {
        if (S.filter) setFilter('');
        return focusKey('board', keyOf(id, 'topic'), { center: true });
      }
      jumpToTopics(id, 'topic');
    },
  });
}

function themeMenu() {
  const cur = document.documentElement.dataset.theme;
  const items = THEMES.map((id) => ({ label: `${id === cur ? '● ' : '○ '}${THEME_NAMES[id]}`, value: id }));
  openPicker({ title: 'Theme', items, onSelect: (id) => setTheme(id), startNormal: true, initial: THEMES.indexOf(cur) });
}

// ------------------------------------------------------------------------------- jumps, buffers, marks, pins

const here = () => ({ tab: S.tab, doc: S.doc?.topic || null, key: S.focus[S.doc ? 'doc' : S.tab] || null });

function pushJump() {
  const h0 = here();
  S.jumps = S.jumps.slice(0, S.jumpIdx + 1);
  const last = S.jumps[S.jumps.length - 1];
  if (!last || last.key !== h0.key || last.tab !== h0.tab || last.doc !== h0.doc) S.jumps.push(h0);
  if (S.jumps.length > 100) S.jumps.shift();
  S.jumpIdx = S.jumps.length;
}

function goPlace(p) {
  if (!p) return;
  S.panel = null;
  S.sideFocus = false;
  if (p.doc) {
    S.focus.doc = p.key;
    if (S.doc?.topic === p.doc) { render(); return focusKey('doc', p.key, { center: true }); }
    S.doc = { topic: p.doc, loading: true };
    render();
    return loadDoc(p.doc);
  }
  S.doc = null;
  S.tab = p.tab;
  S.focus[p.tab] = p.key;
  render();
  const el = focusedEl();
  if (el) setFocus(el, { center: true });
}

function jumpOlder(count = 1) {
  if (S.jumpIdx >= S.jumps.length) { pushJump(); S.jumpIdx = S.jumps.length - 1; }
  const i = S.jumpIdx - count;
  if (i < 0) return toast('Start of jump list', 'warn', 1200);
  S.jumpIdx = i;
  goPlace(S.jumps[i]);
}

function jumpNewer(count = 1) {
  const i = S.jumpIdx + count;
  if (i >= S.jumps.length) return toast('End of jump list', 'warn', 1200);
  S.jumpIdx = i;
  goPlace(S.jumps[i]);
}

// "Buffers": topics and docs opened, most recent first.
function visit(topic, kind) {
  const id = `${kind}:${topic}`;
  S.visited = [id, ...S.visited.filter((x) => x !== id)].slice(0, 30);
}

function openVisited(id) {
  const [kind, topic] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  if (!topicById(topic)) return;
  if (kind === 'doc') openDoc(topic); else jumpToTopics(topic, 'topic');
}

function alternate() {
  const cur = S.doc ? `doc:${S.doc.topic}` : null;
  const alt = S.visited.find((x) => x !== cur && x !== S.visited[0]) || S.visited[1];
  if (!alt) return toast('No alternate topic', 'warn', 1200);
  pushJump();
  openVisited(alt);
}

function cycleVisited(dir) {
  if (S.visited.length < 2) return toast('Only one opened topic', 'warn', 1200);
  const order = [...S.visited].sort();
  const cur = S.visited[0];
  const i = order.indexOf(cur);
  const next = order[(i + dir + order.length) % order.length];
  openVisited(next);
}

function visitedPicker() {
  if (!S.visited.length) return toast('No opened topics yet', 'warn', 1200);
  openPicker({
    title: 'Opened topics',
    items: S.visited.filter((id) => topicById(id.slice(id.indexOf(':') + 1))).map((id) => {
      const t = topicById(id.slice(id.indexOf(':') + 1));
      return { label: t.title, detail: id.startsWith('doc:') ? `doc · ${t.doc}` : `topic · ${t.id}`, value: id };
    }),
    onSelect: (id) => { pushJump(); openVisited(id); },
  });
}

function setMark(letter) {
  S.marks[letter] = here();
  localStorage.setItem('topicBoard.marks', JSON.stringify(S.marks));
  toast(`Mark ${letter}`, 'ok', 900);
  render();
}

function gotoMark(letter) {
  const p = S.marks[letter];
  if (!p) return toast(`Mark not set: ${letter}`, 'warn', 1200);
  pushJump();
  goPlace(p);
}

function pinTopic() {
  const m = focusedMeta();
  const id = S.doc?.topic || m?.topic;
  if (!id || !topicById(id)) return toast('Focus a topic first.', 'warn');
  if (S.pins.includes(id)) S.pins = S.pins.filter((x) => x !== id);
  else S.pins.push(id);
  localStorage.setItem('topicBoard.pins', JSON.stringify(S.pins));
  toast(S.pins.includes(id) ? `Pinned as ${S.pins.indexOf(id) + 1}` : 'Unpinned', 'ok', 1200);
}

function gotoPin(n) {
  const id = S.pins[n - 1];
  if (!id || !topicById(id)) return toast(`No pin ${n}`, 'warn', 1200);
  pushJump();
  jumpToTopics(id, 'topic');
}

function pinMenu() {
  if (!S.pins.length) return toast('No pins (␣a pins the focused topic)', 'warn', 1500);
  openPicker({
    title: 'Pins',
    items: S.pins.filter(topicById).map((id, i) => ({ label: `${i + 1}  ${topicById(id).title}`, detail: id, value: id })),
    onSelect: (id) => { pushJump(); jumpToTopics(id, 'topic'); },
    onDelete: (id, p) => {
      S.pins = S.pins.filter((x) => x !== id);
      localStorage.setItem('topicBoard.pins', JSON.stringify(S.pins));
      p.setItems(S.pins.filter(topicById).map((x, i) => ({ label: `${i + 1}  ${topicById(x).title}`, detail: x, value: x })));
    },
  });
}

// ------------------------------------------------------------------------------- screen + search motions

function visibleItems() {
  const list = currentList();
  return list.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight - 30 && r.height > 0;
  });
}

function screenPos(where) {
  const vis = visibleItems();
  if (!vis.length) return;
  setFocus(where === 'top' ? vis[0] : where === 'bottom' ? vis[vis.length - 1] : vis[Math.floor(vis.length / 2)], { scroll: false });
}

function scrollRows(dir, count = 1) {
  const el = focusedEl();
  const scroller = el?.closest('.col-body, #panel, #side-body, #main') || $('#main');
  scroller.scrollBy({ top: dir * 7 * 20 * count, behavior: 'smooth' });
}

function scrollFocused(block) {
  focusedEl()?.scrollIntoView({ block, behavior: 'smooth' });
}

function firstLastColumn(last) {
  const { cols } = S.nav;
  if (!cols) return goEdge(last, null);
  const idx = cols.map((c, i) => [c, i]).filter(([c]) => c.length);
  const pick = last ? idx[idx.length - 1] : idx[0];
  if (pick) setFocus(pick[0][0]);
}

// n/N: with a filter, next/prev block whose text matches it (smartcase); else next open item.
function searchNext(dir, count = 1) {
  const q = S.filter.trim();
  if (!q) { pushJump(); nextOpen(dir, count); return centerFocused(); }
  const smart = /[A-Z]/.test(q);
  const match = (el) => (smart ? el.textContent.includes(q) : el.textContent.toLowerCase().includes(q.toLowerCase()));
  const { els } = S.nav;
  let i = els.indexOf(focusedEl());
  let found = false;
  for (let c = 0; c < count; c++) {
    for (let step = 1; step <= els.length; step++) {
      const j = (((i + dir * step) % els.length) + els.length) % els.length;
      if (match(els[j])) { i = j; found = true; break; }
    }
  }
  if (!found) return toast(`Pattern not found: ${q}`, 'warn', 1500);
  pushJump();
  setFocus(els[i], { center: true });
}

function grepPicker() {
  const items = [];
  const add = (t, anchor, text, label) => {
    for (const line of String(text || '').split('\n')) {
      if (line.trim()) items.push({ label: line.trim().slice(0, 140), detail: `${t.title} · ${label || anchor}`, value: { t: t.id, anchor } });
    }
  };
  for (const t of topics()) {
    add(t, 'topic', t.title);
    add(t, 'tldr', t.tldr);
    (t.actions || []).forEach((a) => add(t, `action:${a.index}`, a.text));
    (t.questions || []).forEach((q) => add(t, `question:${q.index}`, `${q.text}\n${q.body || ''}`));
    (t.comments || []).forEach((c) => add(t, `comment:${c.index}`, c.text));
    (t.extra || []).forEach((x, i) => add(t, `extra:${i}`, x.body, x.title));
  }
  if (S.doc?.text) {
    const t = topicById(S.doc.topic);
    for (const line of S.doc.text.split('\n')) if (line.trim()) items.push({ label: line.trim().slice(0, 140), detail: `doc · ${t?.title || S.doc.topic}`, value: { docLine: line } });
  }
  openPicker({
    title: 'Grep topics',
    items,
    onSelect: (v) => {
      pushJump();
      if (v.docLine !== undefined) {
        const el = S.nav.els.find((e) => e.textContent.includes(v.docLine.replace(/^[*\-+|#:\s]+/, '').slice(0, 30)));
        if (el) setFocus(el, { center: true });
        return;
      }
      if (v.anchor.startsWith('extra:')) S.ui.extraOpen.add(`${v.t}|${v.anchor.slice(6)}`);
      jumpToTopics(v.t, v.anchor);
    },
  });
}

function copyLocation() {
  const m = focusedMeta();
  const path = m?.file === 'doc' ? S.doc?.path : S.data?.path;
  if (!m?.line || !path) return toast('No org line for this block', 'warn', 1500);
  copyNote(`${path}:${m.line}`);
}

function copyItemLink() {
  const m = focusedMeta();
  if (!m) return;
  const t = m.topic ? topicById(m.topic) : null;
  copyNote(`${t ? t.title : 'General'} (${m.topic || 'general'}) · ${m.label || m.anchor}`);
}

function toggleCompact() {
  S.compact = !S.compact;
  document.body.classList.toggle('compact', S.compact);
  localStorage.setItem('topicBoard.compact', S.compact ? '1' : '0');
}

function showHelp() {
  const sections = new Map();
  for (const b of BINDINGS) {
    if (b.hidden) continue;
    if (!sections.has(b.section)) sections.set(b.section, []);
    sections.get(b.section).push(b);
  }
  sections.set('Marks', [{ lhs: 'm{a-z}', desc: 'set mark' }, { lhs: "'{a-z}", desc: 'jump to mark' }]);
  sections.set('Picker', [
    { lhs: 'type', desc: 'filter (fuzzy)' }, { lhs: '<CR>', desc: 'select' }, { lhs: '<Esc>', desc: 'to list, then close' },
    { lhs: 'j/k', desc: 'move (also <C-n>/<C-p>)' }, { lhs: 'dd', desc: 'delete (draft list; also <C-x>)' }, { lhs: 'i', desc: 'back to filter' },
  ]);
  sections.set('Comment editor', [
    { lhs: '<CR>', desc: 'save (normal mode)' }, { lhs: '<C-s>', desc: 'save' }, { lhs: ':w :wq :x', desc: 'save' },
    { lhs: 'q <Esc>', desc: 'close (normal mode); asks if text would be lost' }, { lhs: ':q', desc: 'close, asking' }, { lhs: ':q!', desc: 'close and discard' },
  ]);
  const body = h('div', { class: 'help-body' });
  for (const [name, list] of sections) {
    body.append(h('h3', { text: name }), h('div', { class: 'help-grid' },
      list.flatMap((b) => [h('span', { class: 'k', text: dispKey(b.lhs) }), h('span', { class: 'd', text: b.desc })])));
  }
  const box = h('div', { class: 'float help' }, h('div', { class: 'float-title', text: ' Keys · leader is Space ' }), body,
    h('div', { class: 'float-foot', text: ' q / g? / <Esc> close ' }));
  const back = h('div', { class: 'backdrop' }, box);
  const layer = pushLayer({ name: 'help', mode: 'HELP', onKey: (e) => {
    if (['Escape', 'q', '?'].includes(e.key)) { e.preventDefault(); close(); }
    else if (e.key === 'j') { e.preventDefault(); body.scrollBy({ top: 60 }); }
    else if (e.key === 'k') { e.preventDefault(); body.scrollBy({ top: -60 }); }
  } });
  function close() { back.remove(); popLayer(layer); }
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  $('#layers').append(back);
}

function commandPalette() {
  const list = BINDINGS.filter((b) => !b.hidden);
  openPicker({
    title: 'Commands',
    items: list.map((b, i) => ({ label: dispKey(b.lhs), detail: `${b.desc}  · ${b.section}`, value: i })),
    onSelect: (i) => list[i].fn({ count: null, count1: 1 }),
  });
}

const ACTIONS = [
  ['add', 'Add a comment on the focused item', commentAdd],
  ['general', 'Add a general comment (on the current topic, if any)', commentGeneral],
  ['edit', 'Edit the draft under the cursor', () => withDraftUnderCursor('Edit', editDraft)],
  ['delete', 'Delete the draft under the cursor', () => withDraftUnderCursor('Delete', deleteDraft)],
  ['next', 'Jump to the next item with a draft', () => jumpDraft(1)],
  ['prev', 'Jump to the previous item with a draft', () => jumpDraft(-1)],
  ['list', 'List all drafts and jump to one', listDrafts],
  ['toggle', 'Show all drafts inline, or only the focused one', toggleDraftView],
  ['copy', 'Copy all drafts to the clipboard', copyDrafts],
  ['submit', 'Send all drafts to the agent', submitDrafts],
  ['clear', 'Delete all drafts', clearDrafts],
  ['target', 'Choose the agent pane to deliver to', () => pickTarget()],
];

function actionPicker() {
  openPicker({
    title: 'Topic board',
    items: ACTIONS.map(([name, desc]) => ({ label: name, detail: desc, value: name })),
    onSelect: (name) => ACTIONS.find((a) => a[0] === name)?.[2](),
  });
}

// One table of bindings (keymap.md is the source): [lhs, desc, fn({count, count1}), section, opts].
const J = (fn) => (a) => { pushJump(); return fn(a); }; // record a jump first
const BINDINGS = [
  // Bare ] and [ are also prefixes (]g ]r ]] ]b); keys.js fires them after the 300 ms timeout.
  [']', 'Next tab', ({ count1 }) => cycleTab(1, count1), 'Tabs'],
  ['[', 'Previous tab', ({ count1 }) => cycleTab(-1, count1), 'Tabs'],
  [']g', 'Next tab', ({ count1 }) => cycleTab(1, count1), 'Tabs'],
  ['[g', 'Previous tab', ({ count1 }) => cycleTab(-1, count1), 'Tabs'],
  ['gt', 'Next tab', ({ count1 }) => cycleTab(1, count1), 'Tabs'],
  ['gT', 'Previous tab', ({ count1 }) => cycleTab(-1, count1), 'Tabs'],
  ['j', 'Down', ({ count1 }) => moveBy(count1), 'Move'],
  ['k', 'Up', ({ count1 }) => moveBy(-count1), 'Move'],
  ['<Down>', 'Down', ({ count1 }) => moveBy(count1), 'Move', { hidden: true }],
  ['<Up>', 'Up', ({ count1 }) => moveBy(-count1), 'Move', { hidden: true }],
  ['h', 'Column left / to sidebar', ({ count1 }) => moveCol(-1, count1), 'Move'],
  ['l', 'Column right / to main pane', ({ count1 }) => moveCol(1, count1), 'Move'],
  ['<Left>', 'Column left / to sidebar', ({ count1 }) => moveCol(-1, count1), 'Move', { hidden: true }],
  ['<Right>', 'Column right / to main pane', ({ count1 }) => moveCol(1, count1), 'Move', { hidden: true }],
  ['w', 'Column right (alias l)', ({ count1 }) => moveCol(1, count1), 'Move'],
  ['b', 'Column left (alias h)', ({ count1 }) => moveCol(-1, count1), 'Move'],
  ['0', 'First column', () => firstLastColumn(false), 'Move'],
  ['$', 'Last column', () => firstLastColumn(true), 'Move'],
  ['<C-h>', 'Pane left (sidebar)', () => moveCol(-1), 'Move'],
  ['<C-l>', 'Pane right (main)', () => moveCol(1), 'Move'],
  ['gg', 'First (or [count]th)', J(({ count }) => goEdge(false, count)), 'Move'],
  ['G', 'Last (or [count]th)', J(({ count }) => goEdge(true, count)), 'Move'],
  ['<C-d>', 'Half page down', ({ count }) => halfPage(1, count), 'Move'],
  ['<C-u>', 'Half page up', ({ count }) => halfPage(-1, count), 'Move'],
  ['<C-f>', 'Page down', ({ count1 }) => halfPage(1, 2 * count1), 'Move'],
  ['<C-b>', 'Page up', ({ count1 }) => halfPage(-1, 2 * count1), 'Move'],
  ['<C-j>', 'Scroll down 7 rows', ({ count1 }) => scrollRows(1, count1), 'Move'],
  ['<C-k>', 'Scroll up 7 rows', ({ count1 }) => scrollRows(-1, count1), 'Move'],
  ['H', 'Top visible item', () => screenPos('top'), 'Move'],
  ['M', 'Middle visible item', () => screenPos('middle'), 'Move'],
  ['L', 'Bottom visible item', () => screenPos('bottom'), 'Move'],
  ['zz', 'Center the cursor', () => scrollFocused('center'), 'Move'],
  ['zt', 'Cursor to top', () => scrollFocused('start'), 'Move'],
  ['zb', 'Cursor to bottom', () => scrollFocused('end'), 'Move'],
  [']]', 'Next heading / topic', ({ count1 }) => nextHeading(1, count1), 'Move'],
  ['[[', 'Previous heading / topic', ({ count1 }) => nextHeading(-1, count1), 'Move'],
  ['}', 'Next heading / topic', ({ count1 }) => nextHeading(1, count1), 'Move'],
  ['{', 'Previous heading / topic', ({ count1 }) => nextHeading(-1, count1), 'Move'],
  ['n', 'Next match (filter) or open item', ({ count1 }) => searchNext(1, count1), 'Search'],
  ['N', 'Previous match (filter) or open item', ({ count1 }) => searchNext(-1, count1), 'Search'],
  ['/', 'Filter / search', focusFilter, 'Search'],
  ['?', 'Search (reverse; same filter)', focusFilter, 'Search'],
  ['<leader><CR>', 'Clear the filter', () => setFilter(''), 'Search'],
  ['<leader>/', 'Grep topics (and the open doc)', grepPicker, 'Search'],
  ['<CR>', 'Open / activate', openFocused, 'Topics'],
  ['o', 'Open the topic doc', J(openFocusedDoc), 'Topics'],
  ['i', 'Open items of the topic (panel)', openItems, 'Topics'],
  ['<Esc>', 'Close panel / doc / sidebar focus / filter', closeTop, 'Topics'],
  ['q', 'Close panel / doc', closeTop, 'Topics'],
  ['<lt>', 'Move topic to previous status', () => moveStatus(-1), 'Topics'],
  ['>', 'Move topic to next status', () => moveStatus(1), 'Topics'],
  ['<leader>mn', 'Move topic to next column', () => moveStatus(1), 'Topics'],
  ['x', 'Toggle the focused action', toggleFocusedAction, 'Topics'],
  ['y', 'Yank the block text', yankFocused, 'Topics'],
  ['<leader>lc', 'Copy path:line of the block', copyLocation, 'Topics'],
  ['<leader>y', 'Copy a reference to the block', copyItemLink, 'Topics'],
  ['R', 'Reload from disk', () => refreshAll(true), 'Topics'],
  ['gb', 'Alternate (previous) topic/doc', alternate, 'Jumps'],
  ['<C-o>', 'Jump back', ({ count1 }) => jumpOlder(count1), 'Jumps'],
  ['<C-i>', 'Jump forward', ({ count1 }) => jumpNewer(count1), 'Jumps'],
  ['<Tab>', 'Jump forward', ({ count1 }) => jumpNewer(count1), 'Jumps', { hidden: true }],
  [']b', 'Next opened topic', () => cycleVisited(1), 'Jumps'],
  ['[b', 'Previous opened topic', () => cycleVisited(-1), 'Jumps'],
  ['<leader>,', 'Opened topics', visitedPicker, 'Jumps'],
  ['<leader>a', 'Pin / unpin topic', pinTopic, 'Jumps'],
  ['<C-e>', 'Pins', pinMenu, 'Jumps'],
  ['<leader>1', 'Pin 1', () => gotoPin(1), 'Jumps'],
  ['<leader>2', 'Pin 2', () => gotoPin(2), 'Jumps'],
  ['<leader>3', 'Pin 3', () => gotoPin(3), 'Jumps'],
  ['<leader>f', 'Find topic or doc', topicPicker, 'Pickers'],
  ['<leader>p', 'Commands', commandPalette, 'Pickers'],
  ['<leader>gl', 'Resume last picker', resumePicker, 'Pickers'],
  ['<leader><BS>', 'Close doc / panel', closeTop, 'Pickers'],
  ['<leader><Space>', 'Toggle sidebar / outline', toggleSidebar, 'Pickers'],
  ['<leader>e', 'Toggle sidebar / outline', toggleSidebar, 'Pickers'],
  ['<leader>tt', 'Cycle theme', cycleTheme, 'Toggles'],
  ['<leader>tc', 'Compact cards', toggleCompact, 'Toggles'],
  ['<leader>ma', 'Comment on the block (or selected text)', commentAdd, 'Comments'],
  ['<leader>mg', 'General comment', commentGeneral, 'Comments'],
  ['<leader>mm', 'Comment actions (monku menu)', actionPicker, 'Comments'],
  ['<leader>me', 'Edit draft under cursor', () => withDraftUnderCursor('Edit', editDraft), 'Comments'],
  ['<leader>md', 'Delete draft under cursor', () => withDraftUnderCursor('Delete', deleteDraft), 'Comments'],
  ['<leader>mD', 'Delete all drafts', clearDrafts, 'Comments'],
  ['<leader>ml', 'List drafts', listDrafts, 'Comments'],
  ['<leader>mt', 'Toggle all drafts inline', toggleDraftView, 'Comments'],
  ['<leader>my', 'Copy drafts to clipboard', copyDrafts, 'Comments'],
  ['<leader>ms', 'Send drafts to Mimir', submitDrafts, 'Comments'],
  ['<leader>mp', 'Pick delivery target', () => pickTarget(), 'Comments'],
  [']r', 'Next item with a draft', ({ count1 }) => jumpDraft(1, count1), 'Comments'],
  ['[r', 'Previous item with a draft', ({ count1 }) => jumpDraft(-1, count1), 'Comments'],
  ['g?', 'Help', showHelp, 'General'],
].map(([lhs, desc, fn, section, opts = {}]) => ({ lhs, desc, fn, section, ...opts }));

for (const b of BINDINGS) KEYS.map(['n'], b.lhs, b.fn, { desc: b.desc, group: b.section });
for (const c of 'abcdefghijklmnopqrstuvwxyz') {
  KEYS.map(['n'], `m${c}`, () => setMark(c), { desc: `mark ${c}` });
  KEYS.map(['n'], `'${c}`, () => gotoMark(c), { desc: `go to mark ${c}` });
  KEYS.map(['n'], `\`${c}`, () => gotoMark(c), { desc: `go to mark ${c}` });
}
for (const [lhs, name] of [['<leader>m', 'comments'], ['<leader>t', 'toggles'], ['<leader>g', 'pickers'], ['<leader>l', 'copy'],
  ['g', 'goto'], ['z', 'scroll'], [']', 'next'], ['[', 'prev'], ['m', 'set mark'], ["'", 'jump to mark'], ['`', 'jump to mark']]) KEYS.group(lhs, name);

// =============================================================================== themes

const THEMES = ['latte', 'frappe', 'macchiato', 'mocha'];
const THEME_NAMES = { latte: 'Latte', frappe: 'Frappé', macchiato: 'Macchiato', mocha: 'Mocha' };
const THEME_KEY = 'topicBoard.theme';

function setTheme(id) {
  if (!THEMES.includes(id)) id = 'mocha';
  document.documentElement.dataset.theme = id;
  localStorage.setItem(THEME_KEY, id);
  if (S.data) renderTop();
}

function cycleTheme() {
  const cur = document.documentElement.dataset.theme;
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  setTheme(next);
  toast(`Theme: ${THEME_NAMES[next]}`, 'info', 1500);
}

// =============================================================================== boot

function boot() {
  setTheme(localStorage.getItem(THEME_KEY) || 'mocha');
  document.body.classList.toggle('compact', S.compact);
  for (const f of [$('#filter'), $('#side-filter')]) {
    f.addEventListener('input', () => { S.filter = f.value; (f.id === 'filter' ? $('#side-filter') : $('#filter')).value = f.value; render(); });
    f.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); f.blur(); setFilter(''); }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); f.blur(); }
    });
    f.addEventListener('focus', () => { S.filterMode = true; renderStatus(); });
    f.addEventListener('blur', () => { S.filterMode = false; renderStatus(); });
  }
  $('#side-collapse').addEventListener('click', toggleSidebar);
  // Buttons must not keep focus: keys go back to the cursor after a click.
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('button, summary, input[type="checkbox"]');
    if (b) setTimeout(() => b.blur(), 0);
  });
  window.addEventListener('storage', (e) => {
    if (e.key === DRAFTS_KEY) { S.drafts = loadDrafts(); render(); }
    if (e.key === THEME_KEY && e.newValue) setTheme(e.newValue);
  });
  render();
  loadState();
  connect();
}

boot();
