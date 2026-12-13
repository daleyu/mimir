// Vim-style key engine for web pages: per-mode tries, <leader> sequences,
// counts, ambiguous prefixes with timeoutlen, and which-key popups.
// Dependency-free ES module.

const MODIFIER_KEYS = new Set([
  'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS', 'Super',
  'Hyper', 'Fn', 'FnLock', 'NumLock', 'ScrollLock', 'Symbol', 'SymbolLock',
]);

// Vim notation names (lowercase) -> canonical names.
const NAMED = {
  cr: 'CR', enter: 'CR', return: 'CR',
  esc: 'Esc', escape: 'Esc',
  tab: 'Tab',
  bs: 'BS', backspace: 'BS',
  space: 'Space',
  lt: 'lt', bar: 'Bar', bslash: 'Bslash',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  del: 'Del', delete: 'Del', insert: 'Insert', ins: 'Insert',
};
for (let i = 1; i <= 24; i++) NAMED[`f${i}`] = `F${i}`;

// KeyboardEvent.key values -> canonical names.
const EVENT_NAMED = {
  Enter: 'CR', Escape: 'Esc', Esc: 'Esc', Tab: 'Tab', Backspace: 'BS',
  ' ': 'Space', Spacebar: 'Space',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  Delete: 'Del', Del: 'Del', Insert: 'Insert',
};
for (let i = 1; i <= 24; i++) EVENT_NAMED[`F${i}`] = `F${i}`;

const isLetter = (c) => /^[A-Za-z]$/.test(c);
const isSingleChar = (s) => typeof s === 'string' && s.length > 0 && [...s].length === 1;

// Build a canonical token from modifiers and a base (char or canonical name).
function canonical({ ctrl = false, alt = false, meta = false, shift = false }, base, named) {
  if (!named) {
    if (base === ' ') { base = 'Space'; named = true; }
    else if (base === '<') { base = 'lt'; named = true; }
    else if (base === '|' && (ctrl || alt || meta)) { base = 'Bar'; named = true; }
    else if (base === '\\' && (ctrl || alt || meta)) { base = 'Bslash'; named = true; }
  }
  if (named) {
    if (base === 'Bar' && !(ctrl || alt || meta || shift)) return '|';
    if (base === 'Bslash' && !(ctrl || alt || meta || shift)) return '\\';
  } else if (ctrl && isLetter(base)) {
    base = base.toLowerCase(); // <C-D> == <C-d>; shift stays explicit as S-
  } else if (isLetter(base)) {
    if (shift) base = base.toUpperCase();
    shift = false; // shift implied by the character
  } else {
    shift = false; // shift implied by the character
  }
  const mods = (ctrl ? 'C-' : '') + (alt ? 'M-' : '') + (meta ? 'D-' : '') + (shift ? 'S-' : '');
  if (!mods) return named ? `<${base}>` : base;
  return `<${mods}${base}>`;
}

// Parse the inside of <...>; returns a canonical token or null.
function parseNotation(inner) {
  const mods = {};
  let rest = inner;
  while (rest.length > 2 && rest[1] === '-' && 'CMADScmads'.includes(rest[0])) {
    const m = rest[0].toUpperCase();
    if (m === 'C') mods.ctrl = true;
    else if (m === 'M' || m === 'A') mods.alt = true;
    else if (m === 'D') mods.meta = true;
    else if (m === 'S') mods.shift = true;
    rest = rest.slice(2);
  }
  if (isSingleChar(rest)) {
    if (!mods.ctrl && !mods.alt && !mods.meta && !mods.shift) return null; // e.g. "<x>" is literal
    return canonical(mods, rest, false);
  }
  const name = NAMED[rest.toLowerCase()];
  if (!name) return null;
  return canonical(mods, name, true);
}

/**
 * Parse Vim-notation lhs into an array of canonical key tokens.
 * '<leader>' expands to the parsed leader. Unparseable '<' is a literal '<lt>'.
 */
export function parseLhs(lhs, leader = ' ') {
  if (Array.isArray(lhs)) return lhs.slice();
  if (typeof lhs !== 'string') return [];
  const leaderTokens = leader == null ? [] : parseLhs(String(leader).replace(/<leader>/gi, ''), null);
  const chars = [...lhs];
  const out = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '<') {
      const close = chars.indexOf('>', i + 2);
      if (close !== -1) {
        const inner = chars.slice(i + 1, close).join('');
        if (inner.toLowerCase() === 'leader') {
          out.push(...leaderTokens);
          i = close;
          continue;
        }
        const tok = parseNotation(inner);
        if (tok) {
          out.push(tok);
          i = close;
          continue;
        }
      }
      out.push('<lt>');
      continue;
    }
    out.push(canonical({}, c, false));
  }
  return out;
}

/** Convert a KeyboardEvent-like object into a canonical key token, or null. */
export function eventToKey(e) {
  if (!e || typeof e !== 'object') return null;
  const k = e.key;
  if (typeof k !== 'string' || !k || MODIFIER_KEYS.has(k)) return null;
  if (k === 'Dead' || k === 'Unidentified' || k === 'Process') return null;
  let ctrl = !!e.ctrlKey;
  let alt = !!e.altKey;
  const meta = !!e.metaKey;
  const shift = !!e.shiftKey;
  let altGraph = false;
  try { altGraph = typeof e.getModifierState === 'function' && !!e.getModifierState('AltGraph'); } catch { /* ignore */ }
  let base;
  let named = false;
  if (Object.prototype.hasOwnProperty.call(EVENT_NAMED, k)) {
    base = EVENT_NAMED[k];
    named = true;
  } else if (isSingleChar(k)) {
    base = k;
    if (altGraph) { ctrl = false; alt = false; } // AltGr composes characters
    else if (alt && !ctrl && typeof e.code === 'string') {
      // macOS Option rewrites e.key (Option+a -> 'å'); recover the physical key.
      const letter = /^Key([A-Z])$/.exec(e.code);
      const digit = /^Digit([0-9])$/.exec(e.code);
      if (letter) base = shift ? letter[1] : letter[1].toLowerCase();
      else if (digit) base = digit[1];
    }
  } else {
    return null;
  }
  return canonical({ ctrl, alt, meta, shift }, base, named);
}

const newNode = () => ({ children: new Map(), mapping: null });
const toList = (modes) => (Array.isArray(modes) ? modes : [modes]).filter((m) => typeof m === 'string' && m);
const sortKey = (a, b) => {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

export function createKeys({
  leader = ' ',
  timeoutlen = 300,
  whichkeyDelay = 350,
  countModes = ['n', 'v'],
  onPending,
  onWhichKey,
  onUnknown,
  onMode,
  setTimeout: setT = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearT = (id) => globalThis.clearTimeout(id),
} = {}) {
  const leaderTokens = parseLhs(leader, null);
  const tries = new Map(); // mode -> root node
  const groups = new Map(); // token path joined -> label
  let curMode = 'n';
  let keys = [];
  let node = null;
  let count = '';
  let lastEvent = null;
  let ambTimer = null;
  let wkTimer = null;
  let wkShown = false;
  let lastPending = '';

  const parse = (lhs) => parseLhs(lhs, leader);
  const pathKey = (tokens) => tokens.join('\u0000');
  const root = (mode, create) => {
    let r = tries.get(mode);
    if (!r && create) { r = newNode(); tries.set(mode, r); }
    return r || null;
  };

  function display(tokens) {
    const n = leaderTokens.length;
    if (n && tokens.length >= n && leaderTokens.every((t, i) => tokens[i] === t)) {
      return '<leader>' + tokens.slice(n).join('');
    }
    return tokens.join('');
  }

  function report(err) {
    try { globalThis.console?.error?.('[keys]', err); } catch { /* ignore */ }
  }

  function safeCall(fn, arg) {
    if (typeof fn !== 'function') return;
    try { fn(arg); } catch (err) { report(err); }
  }

  function pending() {
    return count + display(keys);
  }

  function changed() {
    const s = pending();
    if (s !== lastPending) {
      lastPending = s;
      safeCall(onPending, s);
    }
  }

  function clearTimers() {
    if (ambTimer !== null) { clearT(ambTimer); ambTimer = null; }
    if (wkTimer !== null) { clearT(wkTimer); wkTimer = null; }
  }

  function hideWhichKey() {
    if (wkShown) {
      wkShown = false;
      safeCall(onWhichKey, null);
    }
  }

  function reset() {
    keys = [];
    node = null;
    count = '';
    lastEvent = null;
    clearTimers();
    hideWhichKey();
    changed();
  }

  function childItems(n, prefixTokens) {
    const items = [];
    for (const [k, child] of n.children) {
      const path = prefixTokens.concat(k);
      const isGroup = child.children.size > 0;
      const label = groups.get(pathKey(path));
      const desc = (isGroup ? label || child.mapping?.desc : child.mapping?.desc || label) || '';
      const key = prefixTokens.length === 0 && display([k]) === '<leader>' ? '<leader>' : k;
      items.push({ key, desc, isGroup });
    }
    return items.sort((a, b) => sortKey(a.key, b.key));
  }

  function showWhichKey() {
    wkTimer = null;
    if (typeof onWhichKey !== 'function' || !node || node.children.size === 0) return;
    wkShown = true;
    safeCall(onWhichKey, { prefix: display(keys), items: childItems(node, keys) });
  }

  function scheduleWhichKey() {
    if (typeof onWhichKey !== 'function' || whichkeyDelay == null || whichkeyDelay < 0) return;
    if (wkShown || whichkeyDelay === 0) showWhichKey();
    else wkTimer = setT(showWhichKey, whichkeyDelay);
  }

  function invoke(m, cnt, e) {
    const n = m.count && cnt ? parseInt(cnt, 10) : null;
    try {
      m.fn({ count: n, count1: n || 1, lhs: m.lhs, mode: curMode, event: e || null });
    } catch (err) {
      report(err);
    }
  }

  // Fire the mapping at the current (ambiguous) node and reset.
  function fireCurrent() {
    const m = node && node.mapping;
    const cnt = count;
    const e = lastEvent;
    reset();
    if (m) invoke(m, cnt, e);
    return !!m;
  }

  function processKey(key, e) {
    const r = root(curMode, false);

    if (key === '<Esc>') {
      const had = keys.length > 0 || count !== '';
      reset();
      const m = r && r.children.get('<Esc>');
      if (m && m.mapping) { invoke(m.mapping, '', e); return true; }
      return had;
    }

    if (keys.length === 0 && /^[0-9]$/.test(key) && countModes.includes(curMode)) {
      if (count !== '' || (key !== '0' && !(r && r.children.has(key)))) {
        count += key;
        clearTimers();
        changed();
        return true;
      }
    }

    const from = keys.length ? node : r;
    const next = from && from.children.get(key);
    if (!next) {
      if (keys.length && node.mapping) {
        // Typed keys were a complete mapping that this key doesn't extend:
        // fire the shorter mapping, then process this key fresh.
        fireCurrent();
        processKey(key, e);
        return true;
      }
      const had = keys.length > 0 || count !== '';
      const seq = pending() + key;
      reset();
      if (had) { safeCall(onUnknown, seq); return true; }
      return false;
    }

    keys.push(key);
    node = next;
    lastEvent = e || null;
    clearTimers();

    if (next.children.size === 0) {
      fireCurrent();
      return true;
    }
    if (next.mapping && timeoutlen != null && timeoutlen >= 0) {
      ambTimer = setT(() => { ambTimer = null; fireCurrent(); }, timeoutlen);
    }
    scheduleWhichKey();
    changed();
    return true;
  }

  function handle(e) {
    try {
      if (!e || typeof e !== 'object' || e.isComposing || e.keyCode === 229) return false;
      const key = eventToKey(e);
      if (!key) return false;
      const consumed = processKey(key, e);
      if (consumed && typeof e.preventDefault === 'function') {
        try { e.preventDefault(); } catch { /* ignore */ }
      }
      return consumed;
    } catch (err) {
      report(err);
      try { reset(); } catch { /* ignore */ }
      return false;
    }
  }

  function map(modes, lhs, fn, { desc = '', group = '', count: takesCount = true } = {}) {
    const tokens = parse(lhs);
    if (!tokens.length || typeof fn !== 'function') return engine;
    for (const mode of toList(modes)) {
      let n = root(mode, true);
      for (const t of tokens) {
        if (!n.children.has(t)) n.children.set(t, newNode());
        n = n.children.get(t);
      }
      n.mapping = { fn, desc, group, count: takesCount !== false, lhs: display(tokens), tokens };
    }
    return engine;
  }

  function unmap(modes, lhs) {
    const tokens = parse(lhs);
    if (!tokens.length) return engine;
    for (const mode of toList(modes)) {
      const r = root(mode, false);
      if (!r) continue;
      const path = [r];
      let n = r;
      for (const t of tokens) {
        n = n.children.get(t);
        if (!n) break;
        path.push(n);
      }
      if (!n || !n.mapping) continue;
      n.mapping = null;
      for (let i = tokens.length; i > 0; i--) {
        const cur = path[i];
        if (cur.mapping || cur.children.size) break;
        path[i - 1].children.delete(tokens[i - 1]);
      }
      if (mode === curMode && (keys.length || count)) reset();
    }
    return engine;
  }

  function group(lhs, name) {
    const tokens = parse(lhs);
    if (tokens.length) {
      if (name) groups.set(pathKey(tokens), String(name));
      else groups.delete(pathKey(tokens));
    }
    return engine;
  }

  function setMode(mode) {
    if (typeof mode !== 'string' || !mode) return engine;
    const prev = curMode;
    if (keys.length || count) reset();
    curMode = mode;
    if (prev !== mode) safeCall(onMode, mode);
    return engine;
  }

  function list(mode = 'n') {
    const r = root(mode, false);
    const out = [];
    if (!r) return out;
    const walk = (n, path, label) => {
      for (const [k, child] of n.children) {
        const p = path.concat(k);
        const l = groups.get(pathKey(p)) || label;
        if (child.mapping) {
          out.push({ lhs: child.mapping.lhs, desc: child.mapping.desc, group: child.mapping.group || label || '' });
        }
        walk(child, p, l);
      }
    };
    walk(r, [], '');
    return out.sort((a, b) => sortKey(a.lhs, b.lhs));
  }

  function children(prefixLhs = '', mode = curMode) {
    const tokens = parse(prefixLhs);
    let n = root(mode, false);
    for (const t of tokens) {
      if (!n) break;
      n = n.children.get(t);
    }
    return n ? childItems(n, tokens) : [];
  }

  // Run keys programmatically. If the result is an ambiguous complete mapping,
  // fire it now unless { flush: false }.
  function feed(lhs, { flush = true } = {}) {
    let any = false;
    for (const t of parse(lhs)) {
      try { any = processKey(t, null) || any; } catch (err) { report(err); reset(); }
    }
    if (flush && keys.length && node && node.mapping) fireCurrent();
    return any;
  }

  function isEditable(t) {
    if (!t || typeof t !== 'object') return false;
    const tag = typeof t.tagName === 'string' ? t.tagName.toUpperCase() : '';
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = String(t.type || 'text').toLowerCase();
      return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(type);
    }
    if (t.isContentEditable) return true;
    try {
      if (typeof t.closest === 'function' && t.closest('[contenteditable]:not([contenteditable="false"]), .cm-editor')) return true;
    } catch { /* ignore */ }
    return false;
  }

  function escapeInput(e) {
    try { e.target.blur?.(); } catch { /* ignore */ }
    setMode('n');
    try { e.preventDefault?.(); } catch { /* ignore */ }
  }

  // Listen for keydown on target. In 'n'/'v', events from editable targets pass
  // through (Esc blurs and returns to 'n'). Other modes (e.g. 'i', 'picker')
  // see editable events; unmapped keys still pass through. Returns detach().
  function attach(target = globalThis.document) {
    if (!target || typeof target.addEventListener !== 'function') return () => {};
    const listener = (e) => {
      try {
        if (!e || e.defaultPrevented) return;
        if (isEditable(e.target)) {
          if (curMode === 'n' || curMode === 'v') {
            if (!e.isComposing && eventToKey(e) === '<Esc>') escapeInput(e);
            return;
          }
          if (!handle(e) && !e.isComposing && eventToKey(e) === '<Esc>') escapeInput(e);
          return;
        }
        handle(e);
      } catch (err) {
        report(err);
      }
    };
    target.addEventListener('keydown', listener);
    return () => target.removeEventListener('keydown', listener);
  }

  const engine = {
    map,
    unmap,
    group,
    setMode,
    mode: () => curMode,
    handle,
    attach,
    pending,
    list,
    children,
    feed,
    reset,
    isEditable,
    leader: () => display(leaderTokens),
  };
  return engine;
}
