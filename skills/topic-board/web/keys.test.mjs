// Run: node skills/topic-board/web/keys.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKeys, parseLhs, eventToKey } from './keys.js';

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeout(fn, ms) { const id = nextId++; tasks.set(id, { at: now + (ms || 0), fn }); return id; },
    clearTimeout(id) { tasks.delete(id); },
    tick(ms) {
      const end = now + ms;
      for (;;) {
        let best = null;
        for (const [id, t] of tasks) if (t.at <= end && (!best || t.at < best[1].at)) best = [id, t];
        if (!best) break;
        tasks.delete(best[0]);
        now = best[1].at;
        best[1].fn();
      }
      now = end;
    },
    get size() { return tasks.size; },
  };
}

function ev(key, mods = {}) {
  const e = { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, prevented: 0, ...mods };
  e.preventDefault = () => { e.prevented++; e.defaultPrevented = true; };
  return e;
}

function setup(opts = {}) {
  const clock = fakeClock();
  const log = [];
  const pendings = [];
  const wk = [];
  const unknown = [];
  const k = createKeys({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onPending: (s) => pendings.push(s),
    onWhichKey: (x) => wk.push(x),
    onUnknown: (s) => unknown.push(s),
    ...opts,
  });
  const rec = (name) => (ctx) => log.push([name, ctx.count, ctx.count1]);
  const press = (...keys) => keys.map((x) => k.handle(typeof x === 'string' ? ev(x) : x));
  return { k, clock, log, pendings, wk, unknown, rec, press };
}

test('parseLhs normalizes Vim notation', () => {
  assert.deepEqual(parseLhs('<leader>ma', ' '), ['<Space>', 'm', 'a']);
  assert.deepEqual(parseLhs('<Leader>f', ','), [',', 'f']);
  assert.deepEqual(parseLhs('gg'), ['g', 'g']);
  assert.deepEqual(parseLhs(']g'), [']', 'g']);
  assert.deepEqual(parseLhs('<C-d>'), ['<C-d>']);
  assert.deepEqual(parseLhs('<c-D>'), ['<C-d>']);
  assert.deepEqual(parseLhs('<esc><cr><Tab><bs><space>'), ['<Esc>', '<CR>', '<Tab>', '<BS>', '<Space>']);
  assert.deepEqual(parseLhs('<S-a>'), ['A']);
  assert.deepEqual(parseLhs('<A-x><M-x>'), ['<M-x>', '<M-x>']);
  assert.deepEqual(parseLhs('<S-Tab>'), ['<S-Tab>']);
  assert.deepEqual(parseLhs('H?'), ['H', '?']);
  assert.deepEqual(parseLhs('a<b'), ['a', '<lt>', 'b']);
  assert.deepEqual(parseLhs('<lt>'), ['<lt>']);
  assert.deepEqual(parseLhs(null), []);
});

test('eventToKey maps events and ignores modifiers', () => {
  assert.equal(eventToKey(ev('j')), 'j');
  assert.equal(eventToKey(ev('G', { shiftKey: true })), 'G');
  assert.equal(eventToKey(ev('?', { shiftKey: true })), '?');
  assert.equal(eventToKey(ev('d', { ctrlKey: true })), '<C-d>');
  assert.equal(eventToKey(ev('D', { ctrlKey: true, shiftKey: true })), '<C-S-d>');
  assert.equal(eventToKey(ev('Enter')), '<CR>');
  assert.equal(eventToKey(ev('Escape')), '<Esc>');
  assert.equal(eventToKey(ev(' ')), '<Space>');
  assert.equal(eventToKey(ev('Tab', { shiftKey: true })), '<S-Tab>');
  assert.equal(eventToKey(ev('Backspace')), '<BS>');
  assert.equal(eventToKey(ev('å', { altKey: true, code: 'KeyA' })), '<M-a>');
  assert.equal(eventToKey(ev('k', { metaKey: true })), '<D-k>');
  for (const m of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Unidentified']) {
    assert.equal(eventToKey(ev(m)), null);
  }
  assert.equal(eventToKey(null), null);
  assert.equal(eventToKey({}), null);
  assert.equal(eventToKey({ key: 42 }), null);
});

test('leader sequences fire and report pending', () => {
  const { k, log, pendings, rec, press } = setup();
  k.map('n', '<leader>ma', rec('ma'), { desc: 'add comment' });
  assert.deepEqual(press(' ', 'm'), [true, true]);
  assert.equal(k.pending(), '<leader>m');
  press('a');
  assert.deepEqual(log, [['ma', null, 1]]);
  assert.equal(k.pending(), '');
  assert.deepEqual(pendings, ['<leader>', '<leader>m', '']);
});

test('custom leader', () => {
  const { k, log, rec } = setup({ leader: ',' });
  k.map('n', '<leader>f', rec('f'));
  k.feed(',f');
  assert.deepEqual(log, [['f', null, 1]]);
});

test('groups, children and which-key popup', () => {
  const { k, clock, wk, press } = setup();
  k.group('<leader>m', 'comments');
  k.map('n', '<leader>ma', () => {}, { desc: 'add' });
  k.map('n', '<leader>md', () => {}, { desc: 'delete' });
  k.map('n', '<leader>f', () => {}, { desc: 'find' });
  assert.deepEqual(k.children('<leader>'), [
    { key: 'f', desc: 'find', isGroup: false },
    { key: 'm', desc: 'comments', isGroup: true },
  ]);
  assert.deepEqual(k.children('<leader>m').map((c) => c.key), ['a', 'd']);
  assert.deepEqual(k.children(''), [{ key: '<leader>', desc: '', isGroup: true }]);
  assert.deepEqual(k.children('zz'), []);

  press(' ');
  assert.equal(wk.length, 0);
  clock.tick(349);
  assert.equal(wk.length, 0);
  clock.tick(1);
  assert.equal(wk.length, 1);
  assert.equal(wk[0].prefix, '<leader>');
  // once shown, deeper prefixes update immediately
  press('m');
  assert.equal(wk.length, 2);
  assert.equal(wk[1].prefix, '<leader>m');
  assert.deepEqual(wk[1].items.map((i) => i.desc), ['add', 'delete']);
  // pure prefix does not time out
  clock.tick(5000);
  assert.equal(k.pending(), '<leader>m');
  press('a');
  assert.equal(wk.at(-1), null);
  assert.equal(k.pending(), '');
});

test('counts accumulate and are passed to the callback', () => {
  const { k, log, rec, press } = setup();
  k.map('n', 'j', rec('j'));
  k.map('n', '<C-d>', rec('C-d'));
  k.map('n', '0', rec('zero'));
  k.map('n', 'x', rec('x'), { count: false });
  press('5');
  assert.equal(k.pending(), '5');
  press('j');
  press('1', '0', ev('d', { ctrlKey: true }));
  press('0');
  press('3', 'x');
  press('j');
  assert.deepEqual(log, [['j', 5, 5], ['C-d', 10, 10], ['zero', null, 1], ['x', null, 1], ['j', null, 1]]);
});

test('counts are off in non-count modes', () => {
  const { k, press } = setup();
  k.setMode('i');
  assert.deepEqual(press('5'), [false]);
  assert.equal(k.pending(), '');
});

test('gg vs g ambiguity with timeout', () => {
  const { k, clock, log, rec, press } = setup();
  k.map('n', 'g', rec('g'));
  k.map('n', 'gg', rec('gg'));
  press('g');
  assert.equal(k.pending(), 'g');
  clock.tick(299);
  assert.deepEqual(log, []);
  clock.tick(1);
  assert.deepEqual(log, [['g', null, 1]]);
  assert.equal(k.pending(), '');
  press('g', 'g');
  assert.deepEqual(log.at(-1), ['gg', null, 1]);
  press('3', 'g');
  clock.tick(300);
  assert.deepEqual(log.at(-1), ['g', 3, 3]);
  assert.equal(clock.size, 0);
});

test(']/]r ambiguity: non-extending key fires shorter then is processed fresh', () => {
  const { k, log, rec, press, unknown } = setup();
  k.map('n', ']', rec(']'));
  k.map('n', ']r', rec(']r'));
  k.map('n', 'j', rec('j'));
  press(']', 'r');
  assert.deepEqual(log, [[']r', null, 1]]);
  press(']', 'j');
  assert.deepEqual(log, [[']r', null, 1], [']', null, 1], ['j', null, 1]]);
  press(']', 'q');
  assert.deepEqual(log.at(-1), [']', null, 1]);
  assert.deepEqual(unknown, []);
  assert.equal(k.pending(), '');
});

test('unknown sequence resets and calls onUnknown', () => {
  const { k, log, unknown, rec, press } = setup();
  k.map('n', '<leader>ma', rec('ma'));
  k.map('n', 'j', rec('j'));
  assert.deepEqual(press(' ', 'z'), [true, true]);
  assert.deepEqual(unknown, ['<leader>z']);
  assert.equal(k.pending(), '');
  press('4', 'q');
  assert.deepEqual(unknown, ['<leader>z', '4q']);
  // a lone unmapped key passes through without onUnknown
  assert.deepEqual(press('q'), [false]);
  assert.equal(unknown.length, 2);
  press('j');
  assert.deepEqual(log, [['j', null, 1]]);
});

test('Esc clears pending and is still dispatched if mapped', () => {
  const { k, log, wk, clock, rec, press } = setup();
  k.map('n', '<leader>ma', rec('ma'));
  k.map('n', 'g', rec('g'));
  k.map('n', 'gg', rec('gg'));
  press(' ');
  clock.tick(400);
  assert.equal(press('Escape')[0], true);
  assert.equal(k.pending(), '');
  assert.equal(wk.at(-1), null);
  press('g', 'Escape');
  clock.tick(2000);
  assert.deepEqual(log, []);
  assert.equal(press('Escape')[0], false);
  k.map('n', '<Esc>', rec('esc'));
  press('5', 'Escape');
  assert.deepEqual(log, [['esc', null, 1]]);
  assert.equal(k.pending(), '');
});

test('modes: separate tries, multi-mode map, unmap', () => {
  const { k, log, rec, press } = setup();
  k.map(['n', 'v'], 'y', rec('y'));
  k.map('v', 'd', rec('vd'));
  k.map('picker', '<C-n>', rec('next'));
  assert.equal(k.mode(), 'n');
  assert.deepEqual(press('d'), [false]);
  k.setMode('v');
  press('d', 'y');
  k.setMode('picker');
  press(ev('n', { ctrlKey: true }), 'y');
  assert.deepEqual(log, [['vd', null, 1], ['y', null, 1], ['next', null, 1]]);
  k.setMode('n');
  k.unmap('n', 'y');
  assert.deepEqual(press('y'), [false]);
  assert.deepEqual(k.list('n'), []);
  assert.equal(k.list('v').length, 2);
  // setMode clears pending
  k.map('n', 'gg', rec('gg'));
  press('g');
  k.setMode('v');
  assert.equal(k.pending(), '');
});

test('unmap prunes prefixes', () => {
  const { k } = setup();
  k.map('n', '<leader>ma', () => {});
  k.unmap('n', '<leader>ma');
  assert.deepEqual(k.children(''), []);
});

test('preventDefault only on consumed keys', () => {
  const { k, press } = setup();
  k.map('n', '<C-d>', () => {});
  k.map('n', '/', () => {});
  k.map('n', 'g', () => {});
  k.map('n', 'gg', () => {});
  const cd = ev('d', { ctrlKey: true });
  const slash = ev('/');
  const cr = ev('r', { ctrlKey: true });
  const g = ev('g');
  const shift = ev('Shift', { shiftKey: true });
  press(cd, slash, cr, g, shift);
  assert.equal(cd.prevented, 1);
  assert.equal(slash.prevented, 1);
  assert.equal(cr.prevented, 0);
  assert.equal(g.prevented, 1);
  assert.equal(shift.prevented, 0);
  const comp = ev('a', { isComposing: true });
  assert.equal(k.handle(comp), false);
  assert.equal(k.handle(null), false);
  assert.equal(k.handle({ key: undefined }), false);
});

test('callback errors do not break the engine', () => {
  const { k, press } = setup();
  const orig = console.error;
  console.error = () => {};
  try {
    k.map('n', 'x', () => { throw new Error('boom'); });
    assert.deepEqual(press('x'), [true]);
    assert.equal(k.pending(), '');
  } finally {
    console.error = orig;
  }
});

test('attach: input passthrough in n/v, Esc blurs and returns to n', () => {
  const { k, log, rec } = setup();
  let listener = null;
  const doc = {
    addEventListener: (type, fn) => { assert.equal(type, 'keydown'); listener = fn; },
    removeEventListener: (type, fn) => { if (fn === listener) listener = null; },
  };
  const detach = k.attach(doc);
  k.map('n', 'j', rec('j'));
  k.map('picker', '<C-n>', rec('next'));
  let blurred = 0;
  const input = { tagName: 'INPUT', type: 'text', blur: () => blurred++ };
  const div = { tagName: 'DIV', closest: () => null };
  const cm = { tagName: 'DIV', closest: (sel) => (sel.includes('.cm-editor') ? {} : null) };

  const typed = ev('j', { target: input });
  listener(typed);
  assert.equal(typed.prevented, 0);
  listener(ev('j', { target: cm }));
  assert.deepEqual(log, []);
  listener(ev('j', { target: div }));
  assert.deepEqual(log, [['j', null, 1]]);

  k.setMode('i');
  const esc = ev('Escape', { target: input });
  listener(esc);
  assert.equal(blurred, 1);
  assert.equal(esc.prevented, 1);
  assert.equal(k.mode(), 'n');

  // custom modes see input events; mapped keys are consumed, others pass
  k.setMode('picker');
  const next = ev('n', { ctrlKey: true, target: input });
  listener(next);
  assert.equal(next.prevented, 1);
  const letter = ev('a', { target: input });
  listener(letter);
  assert.equal(letter.prevented, 0);
  const digit = ev('5', { target: input });
  listener(digit);
  assert.equal(digit.prevented, 0);
  assert.deepEqual(log.at(-1), ['next', null, 1]);

  // checkbox is not a text input
  k.setMode('n');
  listener(ev('j', { target: { tagName: 'INPUT', type: 'checkbox' } }));
  assert.deepEqual(log.at(-1), ['j', null, 1]);
  assert.equal(log.length, 3);

  detach();
  assert.equal(listener, null);
  assert.equal(typeof k.attach(null), 'function');
});

test('list() output is sorted with descs and groups', () => {
  const { k } = setup();
  k.group('<leader>m', 'comments');
  k.map('n', '<leader>mr', () => {}, { desc: 'resolve' });
  k.map('n', '<leader>ma', () => {}, { desc: 'add' });
  k.map('n', 'gg', () => {}, { desc: 'top', group: 'motion' });
  k.map('n', 'G', () => {}, { desc: 'bottom' });
  k.map('n', '?', () => {}, { desc: 'help' });
  assert.deepEqual(k.list(), [
    { lhs: '<leader>ma', desc: 'add', group: 'comments' },
    { lhs: '<leader>mr', desc: 'resolve', group: 'comments' },
    { lhs: '?', desc: 'help', group: '' },
    { lhs: 'G', desc: 'bottom', group: '' },
    { lhs: 'gg', desc: 'top', group: 'motion' },
  ]);
  assert.deepEqual(k.list('zzz'), []);
});

test('feed runs keys and flushes ambiguous mappings', () => {
  const { k, log, rec, wk, clock } = setup();
  k.map('n', ']', rec(']'));
  k.map('n', ']r', rec(']r'));
  k.map('n', '<leader>ma', rec('ma'));
  k.map('n', 'j', rec('j'));
  assert.equal(k.feed(']'), true);
  assert.deepEqual(log, [[']', null, 1]]);
  k.feed('3j');
  assert.deepEqual(log.at(-1), ['j', 3, 3]);
  k.feed('<leader>m');
  assert.equal(k.pending(), '<leader>m');
  clock.tick(350);
  assert.equal(wk.at(-1).prefix, '<leader>m');
  k.feed('a');
  assert.deepEqual(log.at(-1), ['ma', null, 1]);
  assert.equal(k.feed('q'), false);
});

test('default timeoutlen is 300 ms', () => {
  const { k, clock, log, rec, press } = setup({ timeoutlen: undefined });
  k.map('n', 'g', rec('g'));
  k.map('n', 'gg', rec('gg'));
  press('g');
  clock.tick(299);
  assert.deepEqual(log, []);
  clock.tick(1);
  assert.deepEqual(log, [['g', null, 1]]);
});

test('bare ] / [ are plain prefixes: never fire on their own', () => {
  const { k, clock, log, unknown, rec, press } = setup();
  k.map('n', ']g', rec(']g'));
  k.map('n', '[g', rec('[g'));
  k.map('n', ']r', rec(']r'));
  press(']');
  clock.tick(5000);
  assert.deepEqual(log, []);
  assert.equal(k.pending(), ']');
  press('g', '[', 'g');
  assert.deepEqual(log, [[']g', null, 1], ['[g', null, 1]]);
  press('[', 'Escape');
  assert.deepEqual(log.length, 2);
  press(']', 'z');
  assert.deepEqual(unknown, [']z']);
  assert.equal(k.feed(']'), true);
  assert.equal(log.length, 2);
  assert.equal(k.pending(), ']');
});

test('< and > keys map as plain keys', () => {
  const { k, log, rec, press } = setup();
  k.map('n', '<', rec('lt'));
  k.map('n', '>', rec('gt'));
  press('<', '>');
  assert.deepEqual(log, [['lt', null, 1], ['gt', null, 1]]);
  assert.deepEqual(k.list().map((m) => m.lhs), ['<lt>', '>']);
});
