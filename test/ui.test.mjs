import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const html = fs.readFileSync(new URL('../ui/bridge.html', import.meta.url), 'utf8');
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'The self-contained panel must contain its application script.');

class Node {
  constructor(tag = 'div', doc = null) { this.tagName = tag; this.doc = doc; this.children = []; this.attributes = {}; this.dataset = {};
    this.style = { values: new Map(), setProperty(name, value) { this.values.set(name, value); }, removeProperty(name) { this.values.delete(name); }, getPropertyValue(name) { return this.values.get(name) || ''; } };
    this.className = ''; this.value = ''; this.hidden = false; this.disabled = false; this.listeners = new Map();
    this.scrollTop = 0; this.scrollHeight = 500; this.clientHeight = 200; this._text = ''; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  set innerHTML(value) { throw new Error('Transcript rendering must not use innerHTML.'); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this._text = ''; this.scrollHeight = nodes.length * 90; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, listener) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(listener); }
  dispatch(type, props = {}) { let prevented = false; for (const listener of this.listeners.get(type) || []) listener({ preventDefault() { prevented = true; }, key: '', isComposing: false, ...props }); return prevented; }
  focus() { this.focused = true; if (this.doc) this.doc.activeElement = this; }
  get classList() {
    const change = (name, on) => { const classes = new Set(this.className.split(/\s+/).filter(Boolean)); on ? classes.add(name) : classes.delete(name); this.className = [...classes].join(' '); };
    return { add: name => change(name, true), remove: name => change(name, false), toggle: (name, on) => change(name, on) };
  }
}
const descendants = node => [node, ...node.children.flatMap(descendants)];
const flush = async () => { for (let index = 0; index < 18; index++) await Promise.resolve(); };

function harness(hash = '', { now, storage, matchMedia } = {}) {
  const document = { activeElement: null, getElementById: id => nodes.get(id), createElement: tag => new Node(tag, document), documentElement: new Node('html'), visibilityState: 'visible' };
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [match[1], new Node('div', document)]));
  const parent = {}; const outgoing = []; const listeners = new Map(); const timers = new Map(); const intervals = []; const cleared = [];
  let timerId = 0; let uuid = 0;
  parent.postMessage = (message, origin) => outgoing.push({ message: JSON.parse(JSON.stringify(message)), origin });
  const window = { parent, sessionStorage: storage, ...(matchMedia ? { matchMedia } : {}), addEventListener(type, listener) { listeners.set(type, listener); } };
  const context = vm.createContext({ window, document, location: { hash }, TextEncoder, console,
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}` },
    setTimeout: (callback, ms) => { const id = ++timerId; timers.set(id, {callback, ms}); return id; }, clearTimeout: id => timers.delete(id),
    setInterval: callback => intervals.push(callback), clearInterval: id => cleared.push(id),
  });
  if (typeof now === 'function') { context.__now = now; vm.runInContext('Date.now = () => __now();', context); }
  else if (now !== undefined) vm.runInContext(`Date.now = () => ${now};`, context);
  const bootstrap = new vm.Script(`(async () => { ${script}\n })()`).runInContext(context);
  const emit = (message, { source = parent, origin = 'https://desktop.example' } = {}) => listeners.get('message')?.({ source, origin, data: message });
  const reply = (request, data, options = {}) => emit({ jsonrpc: '2.0', id: request.message.id, result: { structuredContent: data } }, options);
  const requests = name => outgoing.filter(entry => entry.message.method === 'tools/call' && entry.message.params.name === name);
  return { nodes, outgoing, parent, emit, reply, requests, bootstrap, document, intervals, cleared, timers,
    node: id => nodes.get(id), uuidCount: () => uuid,
    result: (request, result) => emit({ jsonrpc: '2.0', id: request.message.id, result }),
    async choose(sessionId, messages = [], page = {}) {
      const button = nodes.get('chat-list').children.find(child => child.dataset.sessionId === sessionId);
      assert.ok(button, `Conversation ${sessionId} must be visible.`); button.dispatch('click'); await flush();
      const request = requests('panel_history').at(-1);
      if (request?.message.params.arguments.session_id === sessionId) { reply(request, { session_id: sessionId, messages, has_more: false, next_cursor: null, ...page }); await flush(); }
    },
  };
}

const panel = {
  owner_thread_id: 'codex-owner', application: 'codex', sessions: [
    { session_id: 'a', title: 'Bridge interface', cwd: 'C:/projects/bridge', live: true, last_contact_at: 1000, last_activity_at: 4000 },
    { session_id: 'b', title: 'Test review', cwd: 'C:/projects/tests', live: true, last_contact_at: 2000, last_activity_at: 3000 },
    { session_id: 'c', title: 'Archive', cwd: 'C:/projects/history', live: false, last_contact_at: 1000, last_activity_at: 2000 },
    { session_id: 'd', title: 'New session', cwd: 'C:/projects/prototype', live: true, last_contact_at: null, last_activity_at: 1000 },
  ],
};
async function live(h = harness(), sessions = panel.sessions) {
  const request = h.outgoing[0];
  h.emit({ jsonrpc: '2.0', id: request.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush(); h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(sessions) }); await flush(); await h.bootstrap; return h;
}
// A 1.1 launcher result: the model-visible part lists live sessions; the panel's catalog travels in _meta (PR02).
const CATALOG = 'multi-agent-bridge/catalog';
function launcher(sessions = panel.sessions, { cursor = null, warnings = [], owner = 'codex-owner' } = {}) {
  return { structuredContent: { ...panel, owner_thread_id: owner, sessions: sessions.filter(chat => chat.live), composer_enter_behavior: 'cmdAlways' },
    _meta: { [CATALOG]: { sessions, warnings, next_cursor: cursor } } };
}
const type = (h, text) => { h.node('message').value = text; h.node('message').dispatch('input'); };
const timelineButton = (h, label) => descendants(h.node('timeline')).find(node => node.tagName === 'button' && node.textContent === label);
const alertButton = (h, label) => h.node('alert-actions').children.find(node => node.textContent === label);
const bubbles = h => descendants(h.node('timeline')).filter(node => node.className === 'bubble');
const texts = (h, className) => descendants(h.node('timeline')).filter(node => node.className === className).map(node => node.textContent);
const errorResult = (text, outcome, extra = {}) => ({ isError: true, content: [{ type: 'text', text }, { type: 'text', text: JSON.stringify({ outcome, ...extra }) }] });
const delivery = (id, text, extra = {}) => ({ message_id: id, message: text, from: { app: 'codex', id: 'codex-owner' }, to: { app: 'claude', id: 'a' }, created_at: 1000, status: 'submitted', ...extra });
const record = (id, text, extra = {}) => ({ id, message: text, direction: 'to_claude', created_at: 1000, status: 'submitted', ...extra });

test('panel discloses an unavailable owner copy before a manual send', async () => {
  const h = await live();
  const update = launcher();
  update._meta[CATALOG].owner_copy_available = false;
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: update });
  await flush();
  await h.choose('a');
  assert.match(h.node('copy-disclosure').textContent, /Only the selected conversation/);
  assert.doesNotMatch(h.node('timeline').textContent, /with a copy in this Codex chat/);
});

test('panel distinguishes live CLI and Desktop recipients while preserving exact selected IDs', async () => {
  const h = await live();
  const chats = panel.sessions.map(chat => ({ ...chat,
    ...(chat.session_id === 'a' ? { entrypoint: 'cli' } : chat.session_id === 'b' ? { entrypoint: 'claude-desktop' }
      : chat.session_id === 'd' ? { entrypoint: 'sdk-cli' } : {}) }));
  chats.push({ session_id: 'e', title: 'Editor session', cwd: 'C:/projects/editor', live: true, last_contact_at: null,
    last_activity_at: 500, entrypoint: 'claude-vscode' });
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(chats) });
  await flush();
  const cli = h.node('chat-list').children.find(node => node.dataset.sessionId === 'a');
  const desktop = h.node('chat-list').children.find(node => node.dataset.sessionId === 'b');
  assert.match(cli.textContent, /Claude CLI/);
  assert.match(cli.attributes['aria-label'], /Claude CLI/);
  assert.match(desktop.textContent, /Claude Desktop/);
  h.node('tab-all').dispatch('click'); await flush();
  const print = h.node('chat-list').children.find(node => node.dataset.sessionId === 'd');
  assert.match(print.textContent, /Claude CLI \(print\)/);
  const editor = h.node('chat-list').children.find(node => node.dataset.sessionId === 'e');
  assert.match(editor.textContent, /Claude VS Code/);
  await h.choose('a');
  assert.match(h.node('conversation-subtitle').textContent, /Claude CLI/);
  h.node('message').value = 'CLI recipient message'; h.node('message').dispatch('input');
  h.node('composer').dispatch('submit'); await flush();
  assert.equal(h.requests('panel_send').at(-1).message.params.arguments.session_id, 'a');
});

test('panel negotiates the MCP Apps bridge and pins both parent source and origin', async () => {
  const h = harness(); const init = h.outgoing[0];
  assert.equal(init.message.method, 'ui/initialize'); assert.equal(init.origin, '*');
  h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26' } }, { source: {} });
  await flush(); assert.equal(h.requests('bridge_panel').length, 0);
  h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush(); assert.equal(h.document.documentElement.dataset.theme, 'dark');
  assert.ok(h.outgoing.some(entry => entry.message.method === 'ui/notifications/initialized'));
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: panel } }, { origin: 'https://untrusted.example' }); await flush(); assert.equal(h.node('chat-count').textContent, '—');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: panel } }); await flush(); await h.bootstrap; assert.equal(h.node('chat-count').textContent, '3 / 4');
  assert.equal(h.requests('panel_history').length, 0, 'No destination may be selected implicitly.');
  assert.equal(h.requests('panel_send').length, 0);
});

test('unsupported UI protocol fails visibly without loading tools', async () => {
  const h = harness(); h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: 'unsupported' } });
  await flush(); await h.bootstrap;
  assert.equal(h.node('connection-error').hidden, false); assert.match(h.node('connection-error').textContent, /supported UI version/);
  assert.equal(h.requests('bridge_panel').length, 0);
});

test('history errors replace the loading placeholder with a retryable state', async () => {
  const h = await live();
  const button = h.node('chat-list').children.find(child => child.dataset.sessionId === 'a');
  button.dispatch('click'); await flush();
  const request = h.requests('panel_history').at(-1);
  h.emit({ jsonrpc: '2.0', id: request.message.id, error: { message: 'History unavailable.' } }); await flush();
  assert.match(h.node('timeline').textContent, /History unavailable/);
  assert.doesNotMatch(h.node('timeline').textContent, /Loading history/);
  assert.match(h.node('alert-text').textContent, /History unavailable/);
});

test('native color, typography, and partial theme updates use host CSS variables', async () => {
  const h = harness(); const init = h.outgoing[0]; const style = h.document.documentElement.style;
  h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark', styles: { variables: {
    '--color-background-primary': '#181818', '--color-background-secondary': '#303030', '--color-background-tertiary': '#1b1b1b',
    '--color-text-primary': '#ffffff', '--color-border-secondary': '#292929', '--font-sans': 'Custom System Font', '--font-weight-normal': '430',
    '--font-text-md-size': '14px', color: 'unexpected',
  } } } } });
  await flush(); h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: panel } }); await flush(); await h.bootstrap;
  assert.equal(style.getPropertyValue('--font-sans'), 'Custom System Font'); assert.equal(style.getPropertyValue('--font-weight-normal'), '430');
  assert.equal(style.getPropertyValue('--color-background-primary'), '#181818'); assert.equal(style.getPropertyValue('color'), '');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { styles: { variables: { '--color-background-primary': '#faf7ee', '--color-text-primary': '#181611' } } } });
  await flush(); assert.equal(h.document.documentElement.dataset.theme, 'dark'); assert.equal(style.getPropertyValue('--color-background-primary'), '#faf7ee');
  assert.equal(style.getPropertyValue('--font-sans'), 'Custom System Font', 'A partial update must retain the chosen native font.');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light', styles: { variables: { '--color-background-secondary': '#eee8da' } } } });
  await flush(); assert.equal(h.document.documentElement.dataset.theme, 'light'); assert.equal(style.getPropertyValue('--color-background-secondary'), '#eee8da');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { styles: { variables: { '--font-sans': 'Attacker Font' } } } }, { origin: 'https://untrusted.example' });
  await flush(); assert.equal(style.getPropertyValue('--font-sans'), 'Custom System Font');
  assert.match(html, /background: var\(--bg\)/); assert.match(html, /--bg: var\(--color-background-primary/);
  assert.match(html, /--sidebar: var\(--color-background-tertiary/); assert.match(html, /--composer: var\(--color-background-secondary/);
});

test('composer keeps Codex-like rhythm and a fixed circular send control', () => {
  assert.match(html, /\.composer \{ padding: 13px 14px 10px;/);
  assert.match(html, /\.composer-bottom \{[^}]*justify-content: flex-end/);
  assert.match(html, /\.composer-bottom \{[^}]*min-height: 32px/);
  assert.doesNotMatch(html, /\.composer-target::before/);
  assert.doesNotMatch(html, /<span class="composer-target"/);
  assert.match(html, /\.send-button \{[^}]*flex: 0 0 32px/);
  assert.match(html, /\.send-button \{[^}]*aspect-ratio: 1 \/ 1/);
  assert.match(html, /\.send-button \{[^}]*min-width: 32px/);
  assert.match(html, /\.send-button \{[^}]*max-width: 32px/);
});

test('per-chat drafts survive selection, search finds projects, and inactive history blocks sends', async () => {
  const h = await live(); await h.choose('a');
  h.node('message').value = 'Draft A'; h.node('message').dispatch('input');
  await h.choose('b'); assert.equal(h.node('message').value, ''); h.node('message').value = 'Draft B'; h.node('message').dispatch('input');
  await h.choose('a'); assert.equal(h.node('message').value, 'Draft A');
  await h.choose('c', [record('archive', 'History is available.')]);
  assert.equal(h.node('composer').hidden, true); assert.match(h.node('inactive-title').textContent, /Not available for sending/);
  h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); await flush(); assert.equal(h.requests('panel_send').length, 0);
  h.node('tab-all').dispatch('click'); h.node('search').value = 'prototype'; h.node('search').dispatch('input');
  assert.deepEqual(h.node('chat-list').children.map(node => node.dataset.sessionId), ['d']);
});

test('K03, X02, U03, Z01: Enter sends only when the host reports that Codex sends on Enter; otherwise the hint says Enter adds a line', async () => {
  const h = await live(); await h.choose('a');
  assert.equal(h.node('composer-hint').textContent, 'Enter adds a line · Ctrl+Enter sends (Codex did not share its Enter setting)');
  type(h, 'First line');
  for (const modifiers of [{}, {shiftKey: true}, {isComposing:true,ctrlKey:true}]) assert.equal(h.node('message').dispatch('keydown', {key:'Enter',...modifiers}),false); await flush();
  assert.equal(h.requests('panel_send').length, 0);
  // Launcher data cannot make Enter send: a config.toml value is not what Codex applies.
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { ...launcher(), structuredContent: { ...launcher().structuredContent, composer_enter_behavior: 'enter' } } }); await flush();
  h.node('message').dispatch('keydown', { key: 'Enter' }); await flush();
  assert.equal(h.requests('panel_send').length, 0);
  h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); await flush();
  assert.equal(h.requests('panel_send').length, 1);

  const second = harness();
  second.emit({ jsonrpc: '2.0', id: second.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { composer: { enterBehavior: 'enter' } } } });
  await flush(); second.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher() }); await flush(); await second.bootstrap;
  await second.choose('a'); assert.equal(second.node('composer-hint').textContent, 'Enter sends · Shift+Enter adds a line');
  type(second, 'Send with Enter');
  second.node('message').dispatch('keydown', { key: 'Enter', shiftKey: true }); await flush();
  assert.equal(second.requests('panel_send').length, 0);
  assert.equal(second.node('message').dispatch('keydown', { key: 'Enter' }),true); await flush();
  assert.equal(second.requests('panel_send').length, 1);
});

async function checkHistoryOnly(h, messages, extra = {}) {
  const before = h.outgoing.length;
  alertButton(h, 'Check again').dispatch('click'); await flush();
  assert.deepEqual(h.outgoing.slice(before).map(call => call.message.params.name), ['panel_history']);
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages, has_more: false, next_cursor: null, ...extra }); await flush();
}

test('A08: after a lost reply, checking absent, incomplete or unresolved history never resends or releases the draft', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Exact text');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1); const args = send.message.params.arguments;
  assert.deepEqual(Object.keys(args).sort(), ['expected_owner_thread_id', 'message', 'message_id', 'session_id']); assert.equal(args.session_id, 'a'); assert.equal(args.message, 'Exact text');
  h.emit({ jsonrpc: '2.0', id: send.message.id, result: { isError: true, content: [{ type: 'text', text: 'Transport ended.' }] } }); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] }); await flush();
  assert.equal(h.uuidCount(), 1); assert.equal(h.node('send').disabled, true);
  assert.match(h.node('alert-text').textContent, /Codex did not confirm the handoff/);
  assert.ok(descendants(h.node('timeline')).some(node => node.textContent === 'Handoff not confirmed'));
  type(h, 'Edited meanwhile');
  h.node('composer').dispatch('submit'); h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); await flush();
  assert.equal(h.requests('panel_send').length, 1);
  const row = record(args.message_id, args.message, { manual: true });
  for (const [messages, extra] of [[[], {}], [[row], { incomplete: true }], [[{ ...row, status: undefined }], {}], [[{ ...row, status: 'uncertain' }], {}], [[{ ...row, status: 'failed' }], {}]]) {
    await checkHistoryOnly(h, messages, extra);
    if (extra.incomplete) assert.match(h.node('alert-text').textContent, /History is incomplete/);
    h.node('composer').dispatch('submit'); await flush();
    assert.equal(h.requests('panel_send').length, 1); assert.equal(h.uuidCount(), 1);
    assert.equal(h.node('send').disabled, true); assert.equal(h.node('message').value, 'Edited meanwhile');
  }
  await checkHistoryOnly(h, [row]);
  assert.equal(h.node('send').disabled, false); assert.equal(h.node('message').value, 'Edited meanwhile', 'Only the sent revision is cleared.');
  assert.equal(h.requests('panel_send').length, 1); assert.equal(h.uuidCount(), 1);
});

test('A08: a same-ID history row with different text cannot settle an unknown send', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Original body');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1); const id = send.message.params.arguments.message_id;
  h.reply(send, { delivery: delivery(id, 'Different body') }); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record(id, 'Different body')], has_more: false, next_cursor: null }); await flush();
  assert.equal(h.node('send').disabled, true, 'A mismatched history row does not release the unresolved send.');
  assert.equal(h.node('message').value, 'Original body');
  assert.match(h.node('alert-text').textContent, /No matching handoff in the history checked/);
  await checkHistoryOnly(h, [record(id, 'Original body')]);
  assert.equal(h.requests('panel_send').length, 1);
  assert.equal(h.node('message').value, ''); assert.deepEqual(bubbles(h).map(node => node.textContent), ['Original body']);
});

test('A08: retry:inspect offers only a read, makes no write claim, and cannot promote a failed history row to permission to resend', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Inspect this');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1); const id = send.message.params.arguments.message_id;
  h.reply(send, { delivery: delivery(id, 'Inspect this', { status: 'failed' }), outcome: { delivered: 'unknown', reason: 'prior_failed', retry: 'inspect' } }); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], warnings: [], has_more: false, next_cursor: null }); await flush();
  assert.match(h.node('alert-text').textContent, /handoff to Claude Code is not confirmed/);
  assert.doesNotMatch(h.node('alert-text').textContent, /bridge wrote|arrived|Claude Code has the message/i);
  assert.deepEqual(h.node('alert-actions').children.map(node => node.textContent), ['Check again']);
  await checkHistoryOnly(h, [record(id, 'Inspect this', { status: 'failed' })]);
  h.node('composer').dispatch('submit'); await flush();
  assert.equal(h.node('send').disabled, true); assert.equal(h.node('message').value, 'Inspect this');
  assert.equal(h.requests('panel_send').length, 1); assert.equal(h.uuidCount(), 1);
});

test('messages remain literal text and pagination prepends without moving the visible anchor', async () => {
  const h = await live(); const text = '<img src=x onerror="steal()"> & <script>run()</script>';
  await h.choose('a', [record('recent', text), record('reply', 'Reply', { direction: 'to_codex', created_at: 2000 })], { has_more: true, next_cursor: 'older-page' });
  const pane = h.node('timeline'); assert.ok(descendants(pane).some(node => node.className === 'bubble' && node.textContent === text));
  pane.scrollTop = 50; const height = pane.scrollHeight;
  descendants(pane).find(node => node.tagName === 'button' && node.textContent === 'Load earlier messages').dispatch('click'); await flush();
  const request = h.requests('panel_history').at(-1); assert.equal(request.message.params.arguments.cursor, 'older-page');
  h.reply(request, { session_id: 'a', messages: [record('older', 'Earlier message', { created_at: 500 })], has_more: false, next_cursor: null }); await flush();
  assert.deepEqual(descendants(pane).filter(node => node.className === 'bubble').map(node => node.textContent), ['Earlier message', text, 'Reply']);
  assert.equal(pane.scrollTop, 50 + pane.scrollHeight - height);
  assert.ok(descendants(pane).some(node => node.className === 'message-label' && node.textContent === 'Codex'), 'Automatic agent messages must not be attributed to the human.');
});

test('background refresh preserves an earlier reading position while merging new messages', async () => {
  const h = await live(); const messages = [record('one', 'First'), record('two', 'Second', { created_at: 2000 }), record('three', 'Third', { created_at: 3000 })];
  await h.choose('a', messages); const pane = h.node('timeline'); pane.scrollTop = 30;
  h.intervals[0](); await flush(); h.reply(h.requests('bridge_panel').at(-1), panel); await flush();
  assert.equal(pane.scrollTop, 30, 'Refreshing chat metadata must not jump to the latest message.');
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [...messages, record('four', 'New', { created_at: 4000 })], has_more: false, next_cursor: null }); await flush();
  assert.equal(pane.scrollTop, 30); assert.ok(descendants(pane).some(node => node.className === 'bubble' && node.textContent === 'New'));
});

test('Codex notice retry is explicit and available only after definitive failure, without a Claude send', async () => {
  const h = await live(); await h.choose('a', [
    record('safe', 'Already delivered to Claude.', { manual: true, notice_status: 'failed', notice_retryable: true }),
    record('unknown', 'Notice status is uncertain.', { manual: true, notice_status: 'uncertain', notice_retryable: false }),
    record('unsafe', 'Result write failed.', { manual: true, notice_status: 'failed', notice_retryable: false }),
  ]);
  const buttons = descendants(h.node('timeline')).filter(node => node.textContent === 'Post the copy again'); assert.equal(buttons.length, 1);
  assert.equal(h.requests('panel_retry_notice').length, 0); buttons[0].dispatch('click'); buttons[0].dispatch('click'); await flush();
  const retry = h.requests('panel_retry_notice').at(-1); assert.deepEqual(retry.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, session_id: 'a', message_id: 'safe' });
  assert.equal(h.requests('panel_retry_notice').length, 1); assert.equal(h.requests('panel_send').length, 0);
  h.reply(retry, { delivery: delivery('safe', 'Already delivered to Claude.', { manual: true }), manual: true, notice_status: 'submitted', notice_retryable: false }); await flush();
  assert.ok(texts(h, 'notice-detail').includes('Copy posted in this Codex chat'));
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record('safe', 'Already delivered to Claude.', { manual: true, notice_status: 'submitted' })], has_more: false, next_cursor: null }); await flush();
  assert.equal(h.requests('panel_send').length, 0);
});

test('an owner change during the initial catalog scan fences the old launcher and its continuation', async () => {
  const h = harness();
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } });
  await flush();
  const launch = params => h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params });
  launch(launcher(panel.sessions, { cursor: 'next' })); await flush();
  const continuation = h.requests('bridge_panel').at(-1);
  assert.equal(continuation.message.params.arguments.cursor, 'next');
  launch(launcher(panel.sessions, { owner: 'other-owner' }));
  h.result(continuation, launcher()); await h.bootstrap;
  assert.match(h.node('connection-error').textContent, /context changed/);
  assert.equal(h.node('refresh').disabled, true);
  assert.equal(h.node('chat-list').children.some(row => row.dataset.sessionId), false);
  assert.equal(h.requests('panel_history').length, 0);
});

test('manual receipts must match both endpoints and the exact message for sends and owner copies', async () => {
  for (const mismatch of [{ to: { app: 'claude', id: 'b' } }, { from: { app: 'codex', id: 'other-owner' } }]) {
    const h = await live(); await h.choose('a'); type(h, 'Keep this draft');
    h.node('composer').dispatch('submit'); await flush();
    const send = h.requests('panel_send').at(-1);
    h.reply(send, { delivery: delivery(send.message.params.arguments.message_id, 'Keep this draft', mismatch),
      manual: true, notice_status: 'submitted' }); await flush();
    assert.equal(h.node('message').value, 'Keep this draft');
    assert.equal(h.node('send').disabled, true);
    assert.doesNotMatch(h.node('timeline').textContent, /Handed to/);
    if (mismatch.from) {
      assert.match(h.node('connection-error').textContent, /context changed/);
      assert.equal(h.requests('panel_history').length, 1);
    } else assert.ok(alertButton(h, 'Check again'));
  }
  const h = await live();
  await h.choose('a', [record('copy', 'Original', { manual: true, notice_status: 'failed', notice_retryable: true })]);
  timelineButton(h, 'Post the copy again').dispatch('click'); await flush();
  h.reply(h.requests('panel_retry_notice').at(-1), { delivery: delivery('copy', 'Another message'),
    manual: true, notice_status: 'submitted' }); await flush();
  assert.match(h.node('timeline').textContent, /unknown result/);
  assert.doesNotMatch(h.node('timeline').textContent, /Copy posted/);
  assert.equal(h.requests('panel_send').length, 0);
});

test('a per-call owner mismatch freezes history paging, sends and notice retries before the next poll', async () => {
  for (const name of ['panel_history', 'panel_send', 'panel_retry_notice']) {
    const h = await live();
    await h.choose('a', [record('copy', 'Original', { manual: true, notice_status: 'failed', notice_retryable: true })],
      { has_more: true, next_cursor: 'older' });
    assert.equal(h.requests('panel_history')[0].message.params.arguments.expected_owner_thread_id, panel.owner_thread_id);
    type(h, 'Keep draft');
    if (name === 'panel_send') h.node('composer').dispatch('submit');
    else timelineButton(h, name === 'panel_history' ? 'Load earlier messages' : 'Post the copy again').dispatch('click');
    await flush();
    const call = h.requests(name).at(-1);
    assert.equal(call.message.params.arguments.expected_owner_thread_id, panel.owner_thread_id);
    h.result(call, errorResult('Changed.', { delivered: false, reason: 'caller_changed', retry: 'after_fix' }));
    await flush();
    assert.match(h.node('connection-error').textContent, /context changed/);
    assert.equal(h.node('message').value, 'Keep draft');
    assert.equal(h.node('message').readOnly, true);
    assert.equal(h.node('send').disabled, true);
    const count = h.outgoing.length;
    h.intervals[0](); h.node('composer').dispatch('submit'); await flush();
    assert.equal(h.outgoing.length, count);
  }
});

test('owner-context changes disable sending, and demo never calls a real host', async () => {
  const h = await live(); await h.choose('a'); h.node('message').value = 'Draft'; h.node('message').dispatch('input');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { ...panel, owner_thread_id: 'different-owner' } } }); await flush();
  assert.equal(h.node('send').disabled, true); assert.match(h.node('connection-error').textContent, /Codex context changed/);
  const d = harness('#demo'); await flush(); await d.bootstrap;
  assert.equal(d.node('demo-banner').hidden, false); assert.match(d.node('demo-banner').textContent || html, /No real messages are sent/);
  d.node('message').value = 'Demo only'; d.node('message').dispatch('input'); d.node('composer').dispatch('submit'); await flush();
  assert.equal(d.outgoing.length, 0); assert.ok(descendants(d.node('timeline')).some(node => node.className === 'bubble' && node.textContent === 'Demo only'));
});

test('U01: the reply for a sent text never erases a draft written while it was sending', async () => {
  const h = await live(); await h.choose('a'); type(h, 'First');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1);
  type(h, 'Second');
  h.reply(send, { delivery: delivery(send.message.params.arguments.message_id, 'First', { manual: true }), manual: true, notice_status: 'submitted' }); await flush();
  assert.equal(h.node('message').value, 'Second');
  assert.equal(h.node('message').disabled, false); assert.equal(h.node('send').disabled, false);
  assert.ok(bubbles(h).some(node => node.textContent === 'First'));
});

test('U02: a newest page that does not reach the shown rows replaces them, so no hole opens; older pages fill back in order', async () => {
  const h = await live();
  await h.choose('a', [record('m1', 'One', { created_at: 1000 }), record('m2', 'Two', { created_at: 2000 })]);
  const poll = async page => { h.intervals[0](); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher()); await flush();
    h.reply(h.requests('panel_history').at(-1), { session_id: 'a', ...page }); await flush(); };
  await poll({ messages: [record('m4', 'Four', { created_at: 4000 }), record('m5', 'Five', { created_at: 5000 })], has_more: true, next_cursor: 'p2' });
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['Four', 'Five']);
  timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
  const older = h.requests('panel_history').at(-1); assert.equal(older.message.params.arguments.cursor, 'p2');
  h.reply(older, { session_id: 'a', messages: [record('m2', 'Two', { created_at: 2000 }), record('m3', 'Three', { created_at: 3000 })], has_more: true, next_cursor: 'p3' }); await flush();
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['Two', 'Three', 'Four', 'Five']);
  await poll({ messages: [record('m5', 'Five', { created_at: 5000 }), record('m6', 'Six', { created_at: 6000 })], has_more: true, next_cursor: 'p2b' });
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['Two', 'Three', 'Four', 'Five', 'Six'], 'An overlapping newest page keeps the older rows.');
  timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
  assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'p3');
});

test('U04: host requests are answered by method, never taken for a pending call with the same ID, and teardown stops polling', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Hold');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1);
  h.emit({ jsonrpc: '2.0', id: send.message.id, method: 'ping' }); await flush();
  assert.deepEqual(h.outgoing.at(-1).message, { jsonrpc: '2.0', id: send.message.id, result: {} });
  assert.equal(h.node('send').disabled, true, 'A request that reuses the ID is not the send response.');
  h.emit({ jsonrpc: '2.0', id: 'host-7', method: 'ui/unknown-request' }); await flush();
  assert.equal(h.outgoing.at(-1).message.error.code, -32601);
  h.reply(send, { delivery: delivery(send.message.params.arguments.message_id, 'Hold', { manual: true }), manual: true, notice_status: 'submitted' }); await flush();
  assert.ok(bubbles(h).some(node => node.textContent === 'Hold'));
  h.emit({ jsonrpc: '2.0', id: 'teardown-1', method: 'ui/resource-teardown', params: {} }); await flush();
  assert.deepEqual(h.outgoing.at(-1).message, { jsonrpc: '2.0', id: 'teardown-1', result: {} });
  assert.deepEqual(h.cleared, [1]);
  const calls = h.outgoing.length; h.intervals[0](); await flush();
  assert.equal(h.outgoing.length, calls, 'A torn-down panel does not poll.');
});

test('U05: rows with equal timestamps keep the server order across pages', async () => {
  const h = await live();
  await h.choose('a', [record('c', 'Third', { created_at: 1000 }), record('b', 'Fourth', { direction: 'to_codex', created_at: 1000 })], { has_more: true, next_cursor: 'older' });
  timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record('z', 'First', { created_at: 1000 }), record('a', 'Second', { created_at: 1000 })], has_more: false, next_cursor: null }); await flush();
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['First', 'Second', 'Third', 'Fourth']);
});

test('U06: a refresh keeps keyboard focus on the timeline control that had it', async () => {
  const h = await live();
  await h.choose('a', [record('one', 'One')], { has_more: true, next_cursor: 'older' });
  const control = () => descendants(h.node('timeline')).find(node => node.tagName === 'button' && node.textContent === 'Load earlier messages');
  control().focus();
  h.intervals[0](); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher()); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record('one', 'One'), record('two', 'Two', { created_at: 2000 })], has_more: true, next_cursor: 'older' }); await flush();
  assert.ok(bubbles(h).some(node => node.textContent === 'Two'));
  assert.equal(h.document.activeElement, control());
});

test('U07 and U208: Send is enabled only for a draft the server takes, and the reason is visible beside the kept draft', async () => {
  assert.doesNotMatch(html, /<textarea[^>]*maxlength/);
  const h = await live(); await h.choose('a');
  type(h, 'é'.repeat(32768));
  assert.equal(h.node('send').disabled, false); assert.match(h.node('composer-hint').textContent, /^65,536 of 65,536 bytes · /);
  type(h, '漢'.repeat(21846));
  assert.equal(h.node('send').disabled, true);
  assert.equal(h.node('composer-hint').textContent, '65,538 of 65,536 bytes. Shorten the message to send it.');
  h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); await flush();
  type(h, 'left\0right');
  assert.equal(h.node('send').disabled, true); assert.match(h.node('composer-hint').textContent, /NUL character \(U\+0000\)/);
  h.node('composer').dispatch('submit'); await flush();
  assert.equal(h.requests('panel_send').length, 0);
  assert.equal(h.node('message').value, 'left\0right');
  type(h, 'left\uD800right');
  assert.equal(h.node('send').disabled, true); assert.match(h.node('composer-hint').textContent, /incomplete Unicode character/);
});

test('A07: an incoming and an outgoing message with the same ID both show, and only the outgoing one settles a send', async () => {
  const h = await live();
  await h.choose('a', [record('same', 'Outgoing text'), record('same', 'Incoming text', { direction: 'to_codex', created_at: 2000 })], { warnings: ['Some Claude replies could not be read.'] });
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['Outgoing text', 'Incoming text']);
  assert.match(h.node('alert-text').textContent, /Some Claude replies could not be read\./);
  await h.choose('b', [record('x', 'Reply X', { direction: 'to_codex', created_at: 2000 })], { has_more: true, next_cursor: 'older' });
  timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'b', messages: [record('x', 'Sent X')], has_more: false, next_cursor: null }); await flush();
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['Sent X', 'Reply X']);
  type(h, 'Pending'); h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1); const id = send.message.params.arguments.message_id;
  h.emit({ jsonrpc: '2.0', id: send.message.id, error: { message: 'Lost.' } }); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'b', messages: [record(id, 'Same ID from Claude', { direction: 'to_codex' })], has_more: false, next_cursor: null }); await flush();
  assert.equal(h.node('send').disabled, true, 'An incoming row with the same ID does not settle the send.');
});

test('A08 and V06: a definite refusal keeps the draft, names the reason and one recovery step, and the next send reuses its ID', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Hello');
  h.node('composer').dispatch('submit'); await flush();
  const first = h.requests('panel_send').at(-1); const id = first.message.params.arguments.message_id;
  h.result(first, errorResult('Message not sent. Claude session is not live.', { delivered: false, retry: 'after_fix', reason: 'target_unavailable' })); await flush();
  assert.equal(h.node('send').disabled, false); assert.equal(h.node('message').value, 'Hello');
  assert.equal(h.node('alert-text').textContent, 'Not sent. The Claude Code inbox is unavailable. Check its Peer address in Claude Code, then refresh the list. The draft is kept.');
  assert.ok(alertButton(h, 'Refresh list'));
  assert.equal(descendants(h.node('timeline')).filter(node => node.className.startsWith('notice-detail')).length, 0);
  h.node('composer').dispatch('submit'); await flush();
  const second = h.requests('panel_send').at(-1); assert.equal(second.message.params.arguments.message_id, id);
  h.result(second, errorResult('Message not sent. Claude Code was busy.', { delivered: false, retry: 'same_id', reason: 'target_busy' })); await flush();
  assert.equal(h.node('alert-text').textContent, 'Not sent. Claude Code was busy. Send again. The draft is kept.');
  assert.equal(h.node('send').disabled, false);
  type(h, 'Hello again'); h.node('composer').dispatch('submit'); await flush();
  const third = h.requests('panel_send').at(-1); assert.notEqual(third.message.params.arguments.message_id, id, 'Changed text gets a new ID.');
  h.result(third, { isError: true, content: [{ type: 'text', text: 'Message not sent. message has an unsupported control.' }],
    _meta: { 'multi-agent-bridge/outcome': { outcome: { delivered: false, retry: 'after_fix', reason: 'invalid_argument' } } } }); await flush();
  assert.equal(h.node('alert-text').textContent, 'Not sent. The bridge refused the message. message has an unsupported control. Correct it, then send again. The draft is kept.');
});

test('R5G03: a 1.0 server\'s untyped failed send is inspect-only; Check again reads, and no key, button or teardown resends it', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Hello');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
  // The released server reports only the failed status and its error text, and answers the same ID with the same row.
  h.reply(send, { delivery: delivery(id, 'Hello', { status: 'failed', error: 'Claude Code refused the frame.' }), manual: true, notice_status: 'pending' }); await flush();
  const head = 'An older bridge server reported a failure without proof that nothing was written.';
  const tail = 'Before sending again, fully quit and reopen Codex so it starts the installed server.';
  assert.equal(h.node('alert-text').textContent, `${head} Check the receiving chat and its history. ${tail}`);
  const shadow = record(id, 'Hello', { manual: true, status: 'failed', notice_status: 'pending' });
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [shadow], has_more: false, next_cursor: null }); await flush();
  const unresolved = () => {
    assert.equal(h.node('message').value, 'Hello'); assert.equal(h.node('send').disabled, true);
    assert.equal(h.node('composer-hint').textContent, 'Sending is paused while the handoff is unconfirmed.');
    const rows = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing');
    assert.equal(rows.length, 1); assert.match(rows[0].textContent, /Hello.*Handoff not confirmed/); assert.doesNotMatch(h.node('timeline').textContent, /Not sent/);
    assert.equal(timelineButton(h, 'Retry this text'), undefined);
  };
  assert.equal(h.node('alert-text').textContent, `${head} No matching handoff in the history checked; inspect the receiving chat. ${tail}`);
  unresolved();
  await checkHistoryOnly(h, [shadow]); unresolved();
  for (const keys of [{ ctrlKey: true }, { metaKey: true }, {}]) h.node('message').dispatch('keydown', { key: 'Enter', ...keys });
  h.node('composer').dispatch('submit'); await flush(); unresolved();
  type(h, 'Different text'); h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); h.node('composer').dispatch('submit'); await flush();
  assert.equal(h.requests('panel_send').length, 1, 'no resend, retry flag or fresh ID probes the unresolved message');
  // Teardown cancels the panel: neither a read nor a send remains available.
  h.emit({ jsonrpc: '2.0', id: 'teardown', method: 'ui/resource-teardown', params: {} }); await flush();
  assert.equal(h.node('alert-actions').children.length, 0);
  h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); h.node('composer').dispatch('submit'); await flush();
  assert.equal(h.requests('panel_send').length, 1);

  // A modern recorded no-write failure keeps its explicit retry, by button or keyboard, under the same ID.
  const modern = await live(); await modern.choose('a'); type(modern, 'Again');
  modern.node('composer').dispatch('submit'); await flush();
  const first = modern.requests('panel_send').at(-1), sent = first.message.params.arguments.message_id;
  modern.result(first, errorResult('Message not sent. The send was cancelled before anything was written.', { delivered: false, retry: 'same_id', reason: 'cancelled', record: { id: sent, status: 'failed' } })); await flush();
  assert.equal(modern.node('alert-text').textContent, 'Not sent. The send was cancelled before anything was written. Send again. The draft is kept.');
  assert.ok(timelineButton(modern, 'Retry this text'));
  modern.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); await flush();
  assert.deepEqual(modern.requests('panel_send').at(-1).message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, session_id: 'a', message: 'Again', message_id: sent, retry_failed: true });
});

test('late definitive replies release only their frozen send and preserve a newer draft', async () => {
  for (const [result, edit] of [['busy', false], ['sent', false], ['sent', true]]) {
    const values = new Map(), storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
    const h = await live(harness('', { storage })); await h.choose('a'); type(h, 'Original');
    h.node('composer').dispatch('submit'); await flush();
    const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
    if (edit) type(h, 'New draft');
    await h.choose('b'); type(h, 'Other pending'); h.node('composer').dispatch('submit'); await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other' }) });
    if (result === 'busy') h.result(send, errorResult('Busy.', { delivered: false, reason: 'server_busy', retry: 'same_id' }));
    else h.reply(send, { delivery: delivery(id, 'Original', { manual: true }), manual: true, notice_status: 'submitted' });
    await flush();
    const back = await live(harness('', { storage })); await back.choose('a');
    assert.equal(back.node('message').value, edit ? 'New draft' : result === 'busy' ? 'Original' : '');
    type(back, 'Unrelated'); assert.equal(back.node('send').disabled, false);
    await back.choose('b'); assert.equal(back.node('message').value, 'Other pending'); assert.equal(back.node('send').disabled, true);
  }
});

test('R5G03: a send frozen by an owner change before its 1.0 failed reply reopens unconfirmed, never as "Not sent"', async () => {
  const values = new Map(), storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  const h = await live(harness('', { storage })); await h.choose('a'); type(h, 'Hello');
  h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'different-owner' }) }); await flush();
  h.reply(send, { delivery: delivery(id, 'Hello', { status: 'failed', error: 'Claude Code refused the frame.' }), manual: true, notice_status: 'pending' }); await flush();
  // Reopened under the original owner: the snapshot predates the reply, and history holds the old server's failed row.
  const back = await live(harness('', { storage })), shadow = record(id, 'Hello', { manual: true, status: 'failed', notice_status: 'pending' });
  await back.choose('a', [shadow]);
  for (let check = 0; check < 2; check++) {
    assert.equal(back.node('message').value, 'Hello'); assert.equal(back.node('send').disabled, true);
    const rows = descendants(back.node('timeline')).filter(node => node.className === 'message-row outgoing');
    assert.equal(rows.length, 1); assert.match(rows[0].textContent, /Hello.*Handoff not confirmed/); assert.doesNotMatch(back.node('timeline').textContent, /Not sent/);
    assert.equal(timelineButton(back, 'Retry this text'), undefined);
    assert.match(back.node('alert-text').textContent, /not confirmed\. No matching handoff in the history checked; inspect the receiving chat\./);
    if (!check) await checkHistoryOnly(back, [shadow]);
  }
  back.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); back.node('composer').dispatch('submit'); await flush();
  assert.equal(back.requests('panel_send').length, 0);
});

test('P05: an unchanged or growing history reuses the shown rows, and only a few conversations keep their pages', async () => {
  const sessions = Array.from({ length: 8 }, (_, index) => ({ session_id: `s${index}`, title: `Session ${index}`, cwd: `C:/p/${index}`, live: true, last_contact_at: 1000 + index, last_activity_at: 1000 + index }));
  const h = await live(undefined, sessions);
  const rows = [record('one', 'One'), record('two', 'Two', { created_at: 2000 })];
  await h.choose('s0', rows);
  const before = bubbles(h);
  const poll = async messages => { h.intervals[0](); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher(sessions)); await flush();
    h.reply(h.requests('panel_history').at(-1), { session_id: 's0', messages, has_more: false, next_cursor: null }); await flush(); };
  await poll(rows);
  assert.ok(bubbles(h).every((node, index) => node === before[index]));
  await poll([...rows, record('three', 'Three', { created_at: 3000 })]);
  const after = bubbles(h); assert.equal(after.length, 3); assert.equal(after[0], before[0]); assert.equal(after[1], before[1]);
  for (let index = 1; index < 8; index++) await h.choose(`s${index}`);
  const loads = h.requests('panel_history').length;
  await h.choose('s3'); assert.equal(h.requests('panel_history').length, loads, 'A recent conversation is served from memory.');
  await h.choose('s0'); assert.equal(h.requests('panel_history').length, loads + 1, 'The least recent conversation was released and loads again.');
});

test('LC09: "Yesterday" is the previous calendar day across a daylight-saving change', async t => {
  const zone = process.env.TZ; process.env.TZ = 'America/New_York';
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const now = new Date(2026, 2, 9, 0, 30).getTime();
  const h = await live(harness('', { now }));
  await h.choose('a', [record('sunday', 'Sent the day the clocks changed', { created_at: new Date(2026, 2, 8, 12, 0).getTime() }),
    record('monday', 'Sent after midnight', { created_at: new Date(2026, 2, 9, 0, 10).getTime() })]);
  assert.deepEqual(texts(h, 'day'), ['Yesterday', 'Today']);
});

test('V03, V10, A10: the composer names both destinations, a handoff is not called arrival, and look-alike rows show their exact ID', async () => {
  const twin = { session_id: 'twin-0000-1111', title: 'Bridge interface', cwd: 'C:/projects/bridge', live: true, last_contact_at: 900, last_activity_at: 900 };
  const h = await live(undefined, [...panel.sessions, twin]);
  const row = id => h.node('chat-list').children.find(node => node.dataset.sessionId === id);
  assert.match(row('twin-0000-1111').textContent, /Open · twin-000 · /); assert.match(row('a').textContent, /Open · a · /);
  h.node('tab-all').dispatch('click');
  assert.doesNotMatch(h.node('chat-list').textContent, /Archived/); assert.match(row('c').textContent, /Not open/);
  h.node('search').value = 'twin-0000'; h.node('search').dispatch('input');
  assert.deepEqual(h.node('chat-list').children.map(node => node.dataset.sessionId), ['twin-0000-1111']);
  await h.choose('twin-0000-1111');
  assert.equal(h.node('conversation-id').textContent, 'ID twin-0000-1111');
  assert.equal(h.node('composer-dest').textContent, 'To “Bridge interface” in Claude Code');
  assert.match(html, /id="copy-disclosure">A copy of the full text goes to this Codex chat/);
  type(h, 'Hello'); h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1);
  h.reply(send, { delivery: delivery(send.message.params.arguments.message_id, 'Hello', { manual: true, to: { app: 'claude', id: twin.session_id } }), manual: true, notice_status: 'submitted' }); await flush();
  const meta = descendants(h.node('timeline')).find(node => node.className === 'message-meta');
  assert.match(meta.textContent, /Handed to Claude Code/); assert.match(meta.title, /not a read receipt/);
  assert.doesNotMatch(descendants(h.node('timeline')).map(node => node._text).join(' '), /delivered|arrived/i);
  assert.ok(texts(h, 'notice-detail').includes('Copy posted in this Codex chat'));
});

test('owner change: once the Codex context changes, sends and owner copies stay blocked until the panel is reopened', async () => {
  const h = await live();
  await h.choose('a', [record('safe', 'Handed text', { manual: true, notice_status: 'failed', notice_retryable: true })]);
  type(h, 'Draft');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'different-owner' }) }); await flush();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher() }); await flush();
  assert.equal(h.node('send').disabled, true); assert.match(h.node('connection-error').textContent, /Codex context changed/);
  const retry = descendants(h.node('timeline')).find(node => node.textContent === 'Post the copy again');
  assert.equal(retry.disabled, true); retry.dispatch('click');
  h.node('message').dispatch('keydown', { key: 'Enter', ctrlKey: true }); h.node('composer').dispatch('submit'); await flush();
  assert.equal(h.requests('panel_retry_notice').length, 0); assert.equal(h.requests('panel_send').length, 0);
});

test('refresh supersedes an older catalog continuation before it can restore a closed chat or replace the cursor', async () => {
  const h = harness();
  const next = () => h.requests('bridge_panel').at(-1);
  const continuations = async (rows, prefix) => {
    for (let i = 1; i <= 5; i++) {
      assert.equal(next().message.params.arguments.cursor, prefix + i);
      h.result(next(), launcher(rows, { cursor: prefix + (i + 1) })); await flush();
    }
  };
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } }); await flush();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'old1' }) }); await flush();
  await continuations(panel.sessions, 'old'); await h.bootstrap;
  await h.choose('a'); type(h, 'Draft');
  h.node('catalog-more').dispatch('click'); await flush();
  const append = next(); assert.equal(append.message.params.arguments.cursor, 'old6');
  h.node('refresh').dispatch('click'); await flush();
  const closed = panel.sessions.map(chat => chat.session_id === 'a' ? { ...chat, live: false } : chat);
  h.result(next(), launcher(closed, { cursor: 'new1' })); await flush();
  await continuations(closed, 'new');
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], has_more: false, next_cursor: null }); await flush();
  assert.equal(h.node('send').disabled, true);
  const late = launcher(panel.sessions);
  late._meta[CATALOG].providers = [{ id: 'claude', display_name: 'Stale provider', short_name: 'Stale', direction: 'to_claude' }];
  late._meta[CATALOG].history_order = 'commit';
  h.result(append, late); await flush();
  assert.equal(h.node('send').disabled, true);
  await h.choose('b');
  assert.doesNotMatch(h.node('composer-dest').textContent, /Stale provider/);
  assert.equal(h.requests('panel_history').at(-1).message.params.arguments.history_order, undefined);
  assert.equal(h.node('catalog-more').disabled, false);
  h.node('catalog-more').dispatch('click'); await flush();
  assert.equal(next().message.params.arguments.cursor, 'new6');
});

test('C3 handoff: the panel follows the catalog continuation, offers more archived conversations, and keeps rows a partial poll did not cover', async () => {
  const h = harness();
  const archived = page => ({ session_id: `old-${page}`, title: `Older ${page}`, cwd: 'C:/old', live: false, last_contact_at: null, last_activity_at: 100 + page });
  const olderRows = () => h.node('chat-list').children.filter(node => /^old-/.test(node.dataset.sessionId ?? '')).length;
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } }); await flush();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'n1',
    warnings: ['The catalog scan is incomplete. Continue discovery to search more archived Claude conversations.'] }) }); await flush();
  for (let page = 1; page <= 5; page++) {
    const request = h.requests('bridge_panel').at(-1);
    assert.deepEqual(request.message.params.arguments, { cursor: `n${page}` });
    h.result(request, launcher([...panel.sessions, archived(page)], { cursor: `n${page + 1}` })); await flush();
  }
  await h.bootstrap;
  h.node('tab-all').dispatch('click');
  assert.equal(olderRows(), 5);
  assert.equal(h.node('catalog-more').hidden, false); assert.doesNotMatch(h.node('list-note').textContent, /Continue discovery/);
  h.node('catalog-more').dispatch('click'); await flush();
  const more = h.requests('bridge_panel').at(-1); assert.deepEqual(more.message.params.arguments, { cursor: 'n6' });
  h.result(more, launcher([...panel.sessions, archived(6)])); await flush();
  assert.equal(olderRows(), 6); assert.equal(h.node('catalog-more').hidden, true);
  h.intervals[0](); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: 'n1' })); await flush();
  assert.equal(olderRows(), 6, 'A poll of page one keeps rows from later pages.');
  h.intervals[0](); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions.filter(chat => chat.session_id !== 'd'))); await flush();
  assert.equal(olderRows(), 0, 'A complete catalog drops rows it no longer lists.');
  assert.equal(h.node('chat-list').children.some(node => node.dataset.sessionId === 'd'), false);
});

test('an explicit refresh during a quiet poll runs once after it and surfaces errors', async () => {
  const h = await live();
  h.intervals[0](); await flush();
  const poll = h.requests('bridge_panel').at(-1);
  h.node('refresh').dispatch('click'); h.node('refresh').dispatch('click'); await flush();
  assert.equal(h.requests('bridge_panel').length, 1);
  h.result(poll, launcher()); await flush();
  assert.equal(h.requests('bridge_panel').length, 2);
  h.result(h.requests('bridge_panel').at(-1), errorResult('Refresh failed.', { delivered: false, reason: 'server_busy', retry: 'same_id' }));
  await flush();
  assert.match(h.node('connection-error').textContent, /Refresh failed/);
  assert.equal(h.requests('bridge_panel').length, 2);
});

test('verified prefixes remain visible before a history gap and retry the same cursor without granting notice actions', async () => {
  const h = await live(), latest = record('new', 'Latest'), earlier = record('old', 'Earlier',
    { manual: true, notice_status: 'failed', notice_retryable: true });
  const shown = () => bubbles(h).map(node => node.textContent);
  await h.choose('a', [latest], { incomplete: true });
  assert.deepEqual(shown(), ['Latest']); assert.match(h.node('alert-text').textContent, /could not be read/);
  alertButton(h, 'Retry').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [latest], has_more: true, next_cursor: 'p2' }); await flush();
  timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [earlier], incomplete: true, has_more: true, next_cursor: 'p2' }); await flush();
  assert.deepEqual(shown(), ['Earlier', 'Latest']); assert.equal(timelineButton(h, 'Post the copy again'), undefined);
  timelineButton(h, 'Retry earlier messages').dispatch('click'); await flush();
  const retry = h.requests('panel_history').at(-1);
  assert.equal(retry.message.params.arguments.cursor, 'p2');
  h.reply(retry, { session_id: 'a', messages: [record('gap', 'Recovered'), earlier], has_more: false, next_cursor: null }); await flush();
  assert.deepEqual(shown(), ['Recovered', 'Earlier', 'Latest']);
  assert.ok(timelineButton(h, 'Post the copy again'));
});

test('C3 handoff: an unread history page keeps the shown rows and the older-page position, and Retry asks again', async () => {
  const h = await live();
  await h.choose('a', [record('one', 'One'), record('two', 'Two', { created_at: 2000 })], { has_more: true, next_cursor: 'p2' });
  h.node('refresh').dispatch('click'); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher()); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], incomplete: true, has_more: false, next_cursor: null, warnings: ['Claude history could not be read.'] }); await flush();
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['One', 'Two']);
  assert.equal(h.node('alert-text').textContent, 'Part of this history could not be read; showing what was loaded. Claude history could not be read.');
  alertButton(h, 'Retry').dispatch('click'); await flush();
  // A 1.0 server sends the same page without the flag.
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: ['Claude history could not be read.'] }); await flush();
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['One', 'Two']);
  timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
  const older = h.requests('panel_history').at(-1); assert.equal(older.message.params.arguments.cursor, 'p2');
  h.reply(older, { session_id: 'a', messages: [], incomplete: true, has_more: true, next_cursor: 'p2', warnings: [] }); await flush();
  timelineButton(h, 'Retry earlier messages').dispatch('click'); await flush();
  assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'p2');
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record('zero', 'Zero', { created_at: 500 })], has_more: false, next_cursor: null }); await flush();
  assert.deepEqual(bubbles(h).map(node => node.textContent), ['Zero', 'One', 'Two']);
});

test('C3 handoff and Q04: each owner-copy state has its own line, and only a safe one offers to post the copy', async () => {
  const h = await live();
  await h.choose('a', [
    record('full', 'Ledger full', { manual: true, notice_status: 'failed', notice_retryable: false, notice_reason: 'state_unavailable', notice_omitted: true }),
    record('stopped', 'Sender stopped', { manual: true, notice_status: 'pending', notice_retryable: true }),
    record('busy', 'Codex busy', { manual: true, notice_status: 'failed', notice_retryable: true, notice_reason: 'target_busy' }),
  ]);
  const lines = () => descendants(h.node('timeline')).filter(node => node.className.startsWith('notice-detail')).map(node => node.textContent);
  assert.deepEqual(lines(), [
    'No copy in this Codex chat: the notice ledger shared with older bridge versions is full. Do not resend the message to Claude Code.',
    'No copy in this Codex chat yet: the send stopped before posting it.',
    'Copy for this Codex chat not posted: Codex was busy.']);
  const buttons = descendants(h.node('timeline')).filter(node => node.tagName === 'button').map(node => node.textContent);
  assert.deepEqual(buttons, ['Post the copy now', 'Post the copy again']);
  descendants(h.node('timeline')).find(node => node.textContent === 'Post the copy now').dispatch('click'); await flush();
  const retry = h.requests('panel_retry_notice').at(-1); assert.deepEqual(retry.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, session_id: 'a', message_id: 'stopped' });
  h.reply(retry, { delivery: delivery('stopped', 'Sender stopped', { manual: true }), manual: true, notice_status: 'submitted', notice_retryable: false,
    notice_outcome: { delivered: true, retry: 'no', reason: 'settlement_failed' } }); await flush();
  assert.equal(lines()[1], 'Copy posted in this Codex chat; the bridge could not record that. Do not post it again.');
  assert.equal(h.requests('panel_send').length, 0);
});

test('a recovered handoff resolves the frozen send and offers only the refused copy retry', async () => {
  const key = 'claude\0a', message = 'Accepted before exit', id = 'unsettled';
  const saved = JSON.stringify({ drafts: [[key, message]], pending: [[key, { id, message, phase: 'sending' }]] });
  const h = await live(harness('', { storage: { getItem: () => saved, removeItem() {} } }));
  await h.choose('a', [record(id, message, { manual: true, primary_note: 'settlement_failed', notice_status: 'failed',
    notice_reason: 'request_rejected', notice_retryable: true })]);
  assert.equal(h.node('message').value, '');
  assert.match(h.node('timeline').textContent, /Handed to Claude Code.*Not recorded by the bridge/);
  timelineButton(h, 'Post the copy again').dispatch('click'); await flush();
  assert.equal(h.requests('panel_retry_notice').at(-1).message.params.arguments.message_id, id);
  assert.equal(h.requests('panel_send').length, 0);
});

test('C3 handoff and E01: a send result names the Claude handoff and the skipped or unrecorded owner copy separately', async () => {
  const h = await live(); await h.choose('a'); type(h, 'At capacity');
  h.node('composer').dispatch('submit'); await flush();
  let send = h.requests('panel_send').at(-1);
  h.reply(send, { delivery: delivery(send.message.params.arguments.message_id, 'At capacity', { manual: true }), manual: true, notice_status: 'failed', notice_retryable: false,
    notice_omitted: true, outcome: { delivered: true, retry: 'no', reason: 'submitted' }, notice_outcome: { delivered: false, retry: 'no', reason: 'state_unavailable' } }); await flush();
  assert.equal(h.node('message').value, ''); assert.equal(h.node('conversation-alert').hidden, true);
  assert.ok(texts(h, 'notice-detail warning').includes('No copy in this Codex chat: the notice ledger shared with older bridge versions is full. Do not resend the message to Claude Code.'));
  type(h, 'Unrecorded'); h.node('composer').dispatch('submit'); await flush();
  send = h.requests('panel_send').at(-1);
  h.reply(send, { delivery: delivery(send.message.params.arguments.message_id, 'Unrecorded', { manual: true }), manual: true, notice_status: 'submitted',
    outcome: { delivered: true, retry: 'no', reason: 'settlement_failed' }, notice_outcome: { delivered: true, retry: 'no', reason: 'settlement_failed' } }); await flush();
  const row = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing').at(-1);
  assert.match(row.textContent, /Handed to Claude Code.*Not recorded by the bridge; do not send it again/);
  assert.match(row.textContent, /Copy posted in this Codex chat; the bridge could not record that\. Do not post it again\./);
});

test('version skew: a 1.0 launcher result without UI metadata lists every conversation; a 1.1 result whose metadata was dropped asks once', async () => {
  const start = async (h, params) => { h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } }); await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params }); await flush(); };
  const old = harness(); await start(old, { structuredContent: { ...panel, composer_enter_behavior: 'enter' } }); await old.bootstrap;
  old.node('tab-all').dispatch('click');
  assert.equal(old.node('chat-list').children.length, 4); assert.equal(old.requests('bridge_panel').length, 0);
  const dropped = harness(); await start(dropped, { structuredContent: launcher().structuredContent });
  assert.equal(dropped.requests('bridge_panel').length, 1);
  dropped.result(dropped.requests('bridge_panel').at(-1), launcher()); await flush(); await dropped.bootstrap;
  dropped.node('tab-all').dispatch('click');
  assert.equal(dropped.node('chat-list').children.length, 4);
});

test('PN01/PN02/PN03: a late handoff survives weaker history and a definite unposted copy never says posting', async () => {
  const h = await live(); await h.choose('a'); type(h,'Late text'); h.node('composer').dispatch('submit'); await flush();
  const send=h.requests('panel_send').at(-1), id=send.message.params.arguments.message_id;
  for (const timer of [...h.timers.values()]) if (timer.ms <= 25000) timer.callback();
  h.reply(send, {delivery: delivery(id,'Late text'), manual:true, notice_status:'pending', notice_retryable:false,
    outcome:{delivered:true,retry:'no',reason:'settlement_failed'},notice_outcome:{delivered:false,retry:'after_fix',reason:'state_unavailable'}}); await flush();
  h.reply(h.requests('panel_history').at(-1), {session_id:'a',messages:[record(id,'Late text',{manual:true,status:'uncertain',notice_status:'pending'})],warnings:[]}); await flush();
  assert.equal(h.node('message').value,''); const timeline=h.node('timeline').textContent;
  assert.match(timeline,/Handed to Claude Code/); assert.match(timeline,/Copy not posted.*state/); assert.doesNotMatch(timeline,/Posting a copy|Handoff not confirmed/);
});

test('PN04/CA01/EC03: retry the refused revision under its ID, keep the edited draft and repair the verifier first', async () => {
  const h = await live(); await h.choose('a'); type(h,'First'); h.node('composer').dispatch('submit'); await flush();
  const send=h.requests('panel_send').at(-1), id=send.message.params.arguments.message_id; type(h,'Different draft');
  h.reply(send,{delivery:delivery(id,'First',{status:'failed'}),manual:true,notice_status:'pending',outcome:{delivered:false,retry:'after_fix',reason:'identity_check_unavailable'}}); await flush();
  assert.ok(bubbles(h).some(n=>n.textContent==='First')); assert.match(h.node('timeline').textContent,/process-query access/);
  timelineButton(h,'Retry this text').dispatch('click'); await flush(); const retry=h.requests('panel_send').at(-1);
  assert.deepEqual(retry.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, session_id:'a',message:'First',message_id:id,retry_failed:true});
  h.reply(retry,{delivery:delivery(id,'First'),manual:true,notice_status:'submitted',outcome:{delivered:true,retry:'no',reason:'submitted'}}); await flush();
  assert.equal(h.node('message').value,'Different draft'); h.node('composer').dispatch('submit'); await flush(); assert.notEqual(h.requests('panel_send').at(-1).message.params.arguments.message_id,id);
});

test('a frozen draft stays readable across offline and missing catalogs until the original chat is available', async () => {
  const values = new Map(), storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  const h = await live(harness('', { storage })); await h.choose('a'); type(h, 'Offline draft');
  await h.choose('b'); type(h, 'Second draft');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other' }) }); await flush();
  for (const sessions of [[{ ...panel.sessions[0], live: false }, panel.sessions[1]], []]) {
    const restored = await live(harness('', { storage }), sessions);
    if (sessions.length) await restored.choose('b');
    await restored.choose('a');
    assert.equal(restored.node('composer').hidden, false);
    assert.equal(restored.node('message').value, 'Offline draft');
    assert.equal(restored.node('message').readOnly, true);
    assert.equal(restored.node('send').disabled, true);
    restored.node('composer').dispatch('submit'); await flush();
    assert.equal(restored.requests('panel_send').length, 0);
    assert.equal(values.size, 1);
  }
  const back = await live(harness('', { storage }));
  await back.choose('b'); assert.equal(back.node('message').value, '');
  await back.choose('a'); assert.equal(back.node('message').value, 'Offline draft');
  assert.equal(back.node('message').readOnly, false);
  assert.equal(values.size, 0);
});

test('PN05: only the original owner can restore frozen drafts; the frozen view supports copying, not sending', async () => {
  const values=new Map(),storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
  const h=await live(harness('',{storage})); await h.choose('a'); type(h,'Private draft');
  h.emit({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:launcher(panel.sessions,{owner:'different-owner'})}); await flush();
  assert.equal(h.node('message').disabled,false); assert.equal(h.node('message').readOnly,true); assert.ok(alertButton(h,'Select draft')); assert.equal(h.node('send').disabled,true);
  const other=harness('',{storage}); other.emit({jsonrpc:'2.0',id:other.outgoing[0].message.id,result:{protocolVersion:'2026-01-26'}}); await flush();
  other.emit({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:launcher(panel.sessions,{owner:'different-owner'})}); await flush(); await other.choose('a'); assert.equal(other.node('message').value,'');
  const back=await live(harness('',{storage})); await back.choose('a'); assert.equal(back.node('message').value,'Private draft');
});

test('PN07/PN09/TL05: an explicit setting withdrawal restores newline, and teardown fences even synthetic submit', async () => {
  const h=await live(); await h.choose('a'); type(h,'Draft'); const settings=params=>h.emit({jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params});
  settings({composer_enter_behavior:'enter'}); settings({theme:'light'}); assert.match(h.node('composer-hint').textContent,/Enter sends/);
  settings({composer_enter_behavior:null}); assert.equal(h.node('message').dispatch('keydown',{key:'Enter'}),false); assert.equal(h.requests('panel_send').length,0);
  h.emit({jsonrpc:'2.0',id:94,method:'ui/resource-teardown',params:{}}); assert.equal(h.node('send').disabled,true); h.node('composer').dispatch('submit'); await flush(); assert.equal(h.requests('panel_send').length,0);
});

test('PN10: an older-page warning remains beside surviving rows when the reader reaches the end', async () => {
  const h=await live(); await h.choose('a',[record('n','New')],{next_cursor:'older',has_more:true}); timelineButton(h,'Load earlier messages').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1),{session_id:'a',messages:[record('o','Old')],warnings:['An older record needs attention.'],next_cursor:null,has_more:false}); await flush();
  assert.ok(bubbles(h).some(n=>n.textContent==='Old')); assert.match(h.node('alert-text').textContent,/older record needs attention/);
});

test('EC02: a definite inspect-only conflict cannot turn the identical text into a fresh send', async () => {
  const h=await live(); await h.choose('a'); type(h,'Same'); h.node('composer').dispatch('submit'); await flush(); const send=h.requests('panel_send').at(-1);
  h.result(send,errorResult('Already used',{delivered:false,retry:'inspect',reason:'id_conflict'})); await flush(); assert.ok(alertButton(h,'Check again')); h.node('composer').dispatch('submit');
  await checkHistoryOnly(h,[record(send.message.params.arguments.message_id,'Same',{manual:false})]); assert.equal(h.node('send').disabled,true); assert.equal(h.uuidCount(),1);
});

test('PN02: confirming a receipt once does not let a later read downgrade its primary or its posted copy', async()=>{
  const h=await live();await h.choose('a');type(h,'Exact');h.node('composer').dispatch('submit');await flush();
  const send=h.requests('panel_send').at(-1),id=send.message.params.arguments.message_id;
  h.reply(send,{delivery:delivery(id,'Exact'),manual:true,notice_status:'submitted',outcome:{delivered:true,reason:'submitted',retry:'no'},notice_outcome:{delivered:true,reason:'submitted',retry:'no'}});await flush();
  const page=row=>({session_id:'a',messages:[record(id,'Exact',{manual:true,...row})],warnings:[]});
  h.reply(h.requests('panel_history').at(-1),page({notice_status:'submitted'}));await flush();
  h.intervals[0]();await flush();h.result(h.requests('bridge_panel').at(-1),launcher());await flush();
  h.reply(h.requests('panel_history').at(-1),page({status:'sending',notice_status:'pending'}));await flush();
  assert.match(h.node('timeline').textContent,/Handed to Claude Code/);assert.match(h.node('timeline').textContent,/Copy posted in this Codex chat/);
});

test('PN09: teardown with an already-dispatched send permits its receipt but no further host calls',async()=>{
  const h=await live();await h.choose('a');type(h,'Dispatched');h.node('composer').dispatch('submit');await flush();const first=h.requests('panel_send').at(-1);
  h.emit({jsonrpc:'2.0',method:'ui/resource-teardown',id:'bye',params:{}});const before=h.outgoing.length;
  h.reply(first,{delivery:delivery(first.message.params.arguments.message_id,'Dispatched'),manual:true,notice_status:'submitted'});await flush();
  type(h,'Next');h.node('composer').dispatch('submit');await flush();assert.equal(h.outgoing.length,before);assert.equal(h.node('send').disabled,true);assert.match(h.node('timeline').textContent,/Handed to Claude Code/);
});

test('PN03/SP06: exact history can authorize only the owner copy and the next failure keeps its repair', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Try once'); h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
  const reply = (reason, retryable, status) => ({ delivery: delivery(id, 'Try once'), manual: true, notice_status: status,
    notice_retryable: retryable, ...(retryable ? { notice_retry_action: 'panel_retry_notice' } : {}),
    outcome: { delivered: true, retry: 'no', reason: 'submitted' }, notice_outcome: { delivered: false, reason, retry: 'after_fix' } });
  h.reply(send, reply('state_unavailable', false, 'pending')); await flush();
  assert.match(h.node('timeline').textContent, /Copy not posted.*Restore write access/); assert.equal(timelineButton(h, 'Post the copy now'), undefined);
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record(id, 'Try once', { manual: true, notice_status: 'pending', notice_retryable: true })] }); await flush();
  assert.match(h.node('timeline').textContent, /Copy not posted.*Restore write access/);
  timelineButton(h, 'Post the copy now').dispatch('click'); await flush();
  const retry = h.requests('panel_retry_notice').at(-1); assert.deepEqual(retry.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, session_id: 'a', message_id: id });
  h.reply(retry, reply('protocol_incompatible', true, 'failed')); await flush();
  assert.match(h.node('timeline').textContent, /Copy not posted.*target-host support/); assert.ok(timelineButton(h, 'Post the copy again')); assert.equal(h.requests('panel_send').length, 1);
});

test('R3P02: a later copy attempt replaces the previous refusal without offering another post', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Original'); h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
  h.reply(send, { delivery: delivery(id, 'Original'), manual: true, notice_status: 'failed', notice_retryable: true,
    notice_outcome: { delivered: false, reason: 'request_rejected', retry: 'after_fix' } }); await flush();
  const history = status => ({ session_id: 'a', messages: [record(id, 'Original', { manual: true, notice_status: status, notice_retryable: false })] });
  h.reply(h.requests('panel_history').at(-1), history('pending')); await flush();
  assert.match(h.node('timeline').textContent, /Posting a copy/); assert.doesNotMatch(h.node('timeline').textContent, /Copy not posted/);
  h.node('refresh').dispatch('click'); await flush(); h.result(h.requests('bridge_panel').at(-1), launcher()); await flush();
  h.reply(h.requests('panel_history').at(-1), history('uncertain')); await flush();
  assert.match(h.node('timeline').textContent, /may not have been posted.*Check this chat/);
  assert.equal(timelineButton(h,'Post the copy again'), undefined); assert.equal(h.requests('panel_retry_notice').length, 0);
});

test('R4C08: an uncertain copy read straight after a refusal replaces it without offering another post', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Original'); h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
  h.reply(send, { delivery: delivery(id, 'Original'), manual: true, notice_status: 'failed', notice_retryable: true,
    notice_outcome: { delivered: false, reason: 'request_rejected', retry: 'after_fix' } }); await flush();
  assert.match(h.node('timeline').textContent, /Copy not posted/);
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [record(id, 'Original', { manual: true, notice_status: 'uncertain', notice_retryable: false })] }); await flush();
  assert.match(h.node('timeline').textContent, /may not have been posted.*Check this chat/); assert.doesNotMatch(h.node('timeline').textContent, /Copy not posted/);
  assert.equal(timelineButton(h,'Post the copy again'), undefined); assert.equal(h.requests('panel_retry_notice').length, 0);
});

test('R3P02: a busy copy-only retry does not hide a newer durable claim on the pending slot', async () => {
  const h = await live(), row = record('copy', 'Original', { manual:true, notice_status:'pending', notice_retryable:true });
  await h.choose('a', [row]); timelineButton(h,'Post the copy now').dispatch('click'); await flush();
  h.result(h.requests('panel_retry_notice').at(-1), errorResult('Busy.', { delivered:false, reason:'server_busy', retry:'same_id' })); await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id:'a', messages:[{ ...row, notice_retryable:false, notice_claimed:true }] }); await flush();
  assert.match(h.node('timeline').textContent, /Posting a copy/); assert.doesNotMatch(h.node('timeline').textContent, /could not be posted/);
  assert.equal(timelineButton(h,'Post the copy now'), undefined); assert.equal(h.requests('panel_send').length, 0);
});

test('R3P03: an offline catalog notification disables the refused row and replaces send-again guidance', async () => {
  const h = await live(); await h.choose('a'); type(h,'Original'); h.node('composer').dispatch('submit'); await flush();
  h.result(h.requests('panel_send').at(-1), errorResult('Busy.', { delivered:false, retry:'same_id', reason:'target_busy' })); await flush();
  assert.equal(Boolean(timelineButton(h,'Retry this text').disabled), false);
  const notify = sessions => h.emit({ jsonrpc:'2.0', method:'ui/notifications/tool-result', params:launcher(sessions) });
  notify(panel.sessions.map(chat => ({...chat, live:false}))); await flush();
  assert.equal(timelineButton(h,'Retry this text').disabled, true);
  assert.match(h.node('alert-text').textContent, /open this conversation/i); assert.doesNotMatch(h.node('timeline').textContent, /Send again/i);
  timelineButton(h,'Retry this text').dispatch('click'); await flush(); assert.equal(h.requests('panel_send').length, 1);
  notify(panel.sessions); await flush(); assert.equal(Boolean(timelineButton(h,'Retry this text').disabled), false);
});

test('PN03: an initial protocol refusal names the copy repair, not an unconditional retry or a raw diagnostic', async () => {
  const h = await live(); await h.choose('a'); type(h, 'Exact'); h.node('composer').dispatch('submit'); await flush();
  const send = h.requests('panel_send').at(-1), id = send.message.params.arguments.message_id;
  h.reply(send, { delivery: delivery(id, 'Exact'), manual: true, notice_status: 'failed', notice_retryable: true,
    notice_error: 'Private fixture diagnostic', notice_retry_action: 'panel_retry_notice', notice_outcome: { delivered: false, reason: 'protocol_incompatible', retry: 'after_fix' } }); await flush();
  assert.match(h.node('timeline').textContent, /target-host support/); assert.ok(timelineButton(h, 'Post the copy again')); assert.doesNotMatch(h.node('timeline').textContent, /Private fixture diagnostic/);
});

test('CA03/EC07: rejected or superseded older cursors restart from an overlapping first page without losing the draft', async () => {
  for (const change of ['typed rejection', '1.0 rejection', 'order changed']) {
    const h = await live(); await h.choose('a', [record('x', 'Newest')], { has_more: true, next_cursor: 'obsolete' }); type(h, 'Keep draft');
    if (change !== 'order changed') {
      timelineButton(h, 'Load earlier messages').dispatch('click'); await flush();
      const older = h.requests('panel_history').at(-1); assert.equal(older.message.params.arguments.cursor, 'obsolete');
      h.result(older, change === '1.0 rejection' ? { isError: true, content: [{ type: 'text', text: 'Invalid conversation cursor.' }] }
        : errorResult('Restart without cursor.', { delivered: false, retry: 'after_fix', reason: 'invalid_argument' })); await flush();
      assert.equal(timelineButton(h, 'Retry earlier messages'), undefined);
    }
    h.node('refresh').dispatch('click'); await flush(); const catalog = launcher();
    if (change === 'order changed') catalog._meta[CATALOG].history_order = 'commit';
    h.result(h.requests('bridge_panel').at(-1), catalog); await flush();
    const newest = h.requests('panel_history').at(-1); assert.equal(newest.message.params.arguments.cursor, undefined);
    h.reply(newest, { session_id: 'a', messages: [record('x', 'Newest')], next_cursor: 'valid', has_more: true }); await flush();
    timelineButton(h, 'Load earlier messages').dispatch('click'); await flush(); assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'valid');
    assert.equal(h.node('message').value, 'Keep draft'); assert.equal(h.requests('panel_send').length, 0);
  }
});

test('unified multi-provider panel supports Claude, Antigravity, and a synthetic 3rd provider with zero UI edits, composite keying, and safe accent validation', async () => {
  const providers = [
    { id: 'claude', display_name: 'Claude Code', short_name: 'Claude', direction: 'to_claude', accent: '#D97757',
      entrypoint_labels: { cli: 'Claude CLI' }, handoff_tooltip: 'Claude tooltip',
      reason_overrides: { target_unavailable: ['The Claude Code inbox is unavailable.', 'Check its Peer address in Claude Code, then refresh the list.', 'refresh'] } },
    { id: 'antigravity', display_name: 'Antigravity', short_name: 'Antigravity', direction: 'to_antigravity', accent: '#4F8EF7',
      handoff_tooltip: 'Antigravity tooltip',
      reason_overrides: { route_unavailable: ['The Antigravity bridge host is unavailable.', 'Start the Antigravity bridge host or run bridge_doctor, then refresh the list.', 'refresh'] } },
    { id: 'windsurf', display_name: 'Windsurf', short_name: 'Windsurf', direction: 'to_windsurf', accent: 'red; background:url(https://evil.example)' },
  ];
  const sessions = [
    { app: 'claude', session_id: 'shared-id', title: 'Claude Shared', cwd: 'C:/work/cl', entrypoint: 'cli', live: true, last_contact_at: 3000, last_activity_at: 3000 },
    { app: 'antigravity', session_id: 'shared-id', title: 'AG Shared', cwd: '', project_id: 'proj-ag', status: 'running', live: true, last_contact_at: 2000, last_activity_at: 2000 },
    { app: 'windsurf', session_id: 'ws-1', title: 'Windsurf Chat', cwd: 'C:/work/ws', live: true, last_contact_at: 1000, last_activity_at: 1000 },
  ];
  const h = harness();
  // Before the first tool result arrives, loading copy must stay provider-neutral and never say "Open All".
  assert.match(h.node('chat-list').textContent, /Loading conversations…/);
  assert.match(h.node('chat-list').textContent, /Checking connected apps and bridge history\./);
  assert.doesNotMatch(h.node('chat-list').textContent, /Claude Code|Open All/);
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();
  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: { owner_thread_id: 'codex-owner', application: 'codex', default_app: 'claude', providers: providers.map(({ id, display_name, short_name, direction, accent }) => ({ id, display_name, short_name, direction, accent })), sessions, warnings: [] },
      _meta: { [CATALOG]: { history_order: 'commit', default_app: 'claude', providers, sessions, warnings: [], next_cursor: null } },
    },
  });
  await flush();
  await h.bootstrap;

  // 1. Provider filter pills render All + Claude + Antigravity + synthetic Windsurf; malicious accent is rejected!
  const filters = h.node('provider-filters');
  assert.equal(filters.hidden, false);
  assert.deepEqual(filters.children.map(p => p.textContent), ['All', 'Claude', 'Antigravity', 'Windsurf']);
  const agDot = descendants(filters.children[2]).find(n => n.className === 'app-dot');
  assert.equal(agDot.style.backgroundColor, '#4F8EF7');
  const wsDot = descendants(filters.children[3]).find(n => n.className === 'app-dot');
  assert.equal(wsDot.style.backgroundColor, undefined, 'malicious non-hex accent must not be applied');

  // 2. Filtering by provider pill shows only that provider's rows.
  filters.children[3].dispatch('click');
  assert.deepEqual(h.node('chat-list').children.map(n => [n.dataset.app, n.dataset.sessionId]), [['windsurf', 'ws-1']]);
  filters.children[0].dispatch('click');
  assert.equal(h.node('chat-list').children.length, 3);

  // 3. Selecting Claude vs Antigravity with IDENTICAL session_id isolates drafts, omits app for Claude, passes app for Antigravity, shows Running & queued receipt!
  const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
  findRow('claude', 'shared-id').dispatch('click'); await flush();
  const clHistReq = h.requests('panel_history').at(-1);
  assert.deepEqual(clHistReq.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, session_id: 'shared-id', limit: 100, history_order: 'commit' });
  h.reply(clHistReq, { app: 'claude', session_id: 'shared-id', messages: [], has_more: false, next_cursor: null, warnings: [] }); await flush();
  type(h, 'Claude-only draft');

  findRow('antigravity', 'shared-id').dispatch('click'); await flush();
  assert.equal(h.node('message').value, '', 'Antigravity draft must be isolated from Claude draft with same session_id');
  assert.match(h.node('conversation-subtitle').textContent, /Antigravity · Open · Running · proj-ag/);
  assert.equal(h.node('message').placeholder, 'Message to Antigravity…');
  assert.equal(h.node('composer-dest').textContent, 'To “AG Shared” in Antigravity');
  const agHistReq = h.requests('panel_history').at(-1);
  assert.deepEqual(agHistReq.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, app: 'antigravity', session_id: 'shared-id', limit: 100, history_order: 'commit' });
  // Cross-app history reply (wrong app for same session_id) is rejected!
  h.reply(agHistReq, { app: 'claude', session_id: 'shared-id', messages: [record('wrong', 'Leaked Claude text')], has_more: false, next_cursor: null, warnings: [] }); await flush();
  assert.match(h.node('alert-text').textContent, /belongs to another conversation/);
  assert.equal(bubbles(h).length, 0);

  // Retry loads valid Antigravity history (outgoing + incoming).
  alertButton(h, 'Retry').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1), {
    app: 'antigravity',
    session_id: 'shared-id',
    messages: [{ id: 'ag-in-1', direction: 'to_codex', message: 'Hello from AG', created_at: 1500, status: 'submitted' }],
    has_more: false,
    next_cursor: null,
    warnings: [],
  });
  await flush();
  assert.ok(texts(h, 'message-label').includes('Antigravity'));
  assert.match(h.node('timeline').textContent, /From Antigravity/);

  // Send to Antigravity: omits nothing, passes app:'antigravity', handles accepted_into_queue:true -> "Handed to Antigravity (queued)"!
  type(h, 'Queued AG text');
  h.node('composer').dispatch('submit'); await flush();
  const agSend = h.requests('panel_send').at(-1);
  assert.equal(agSend.message.params.arguments.app, 'antigravity');
  assert.equal(agSend.message.params.arguments.session_id, 'shared-id');
  const agSendId = agSend.message.params.arguments.message_id;
  h.reply(agSend, {
    delivery: { message_id: agSendId, message: 'Queued AG text', from: { app: 'codex', id: 'codex-owner' }, to: { app: 'antigravity', id: 'shared-id' }, created_at: 2100, status: 'submitted', manual: true, accepted_into_queue: true },
    manual: true,
    notice_status: 'failed',
    notice_retryable: true,
    notice_outcome: { delivered: false, reason: 'target_busy', retry: 'same_id' },
  });
  await flush();
  assert.match(h.node('timeline').textContent, /Handed to Antigravity \(queued\)/);

  // Notice retry passes app:'antigravity'.
  timelineButton(h, 'Post the copy again').dispatch('click'); await flush();
  const agRetry = h.requests('panel_retry_notice').at(-1);
  assert.deepEqual(agRetry.message.params.arguments, { expected_owner_thread_id: panel.owner_thread_id, app: 'antigravity', session_id: 'shared-id', message_id: agSendId });

  // Provider reason_override renders Antigravity-specific route_unavailable guidance.
  type(h, 'Will hit route_unavailable');
  h.node('composer').dispatch('submit'); await flush();
  h.result(h.requests('panel_send').at(-1), errorResult('Message not sent. No host.', { delivered: false, retry: 'after_fix', reason: 'route_unavailable' }));
  await flush();
  assert.match(h.node('alert-text').textContent, /The Antigravity bridge host is unavailable\./);

  // 4. Synthetic 3rd provider ('windsurf') sends and renders dynamic wording with zero UI code edits!
  findRow('windsurf', 'ws-1').dispatch('click'); await flush();
  h.reply(h.requests('panel_history').at(-1), { app: 'windsurf', session_id: 'ws-1', messages: [], has_more: false, next_cursor: null, warnings: [] }); await flush();
  assert.equal(h.node('composer-dest').textContent, 'To “Windsurf Chat” in Windsurf');
  type(h, 'Hello Windsurf');
  h.node('composer').dispatch('submit'); await flush();
  const wsSend = h.requests('panel_send').at(-1);
  assert.equal(wsSend.message.params.arguments.app, 'windsurf');
  h.reply(wsSend, {
    delivery: { message_id: wsSend.message.params.arguments.message_id, message: 'Hello Windsurf', from: { app: 'codex', id: 'codex-owner' }, to: { app: 'windsurf', id: 'ws-1' }, created_at: 3100, status: 'submitted', manual: true },
    manual: true,
    notice_status: 'submitted',
  });
  await flush();
  assert.match(h.node('timeline').textContent, /Handed to Windsurf/);

  // Switching back to Claude restores its isolated draft!
  findRow('claude', 'shared-id').dispatch('click'); await flush();
  assert.equal(h.node('message').value, 'Claude-only draft');
});

test('OpenCode works out-of-the-box in ui/bridge.html with zero UI edits across loading, empty, filter, queued receipt, and error banner states', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const ocDescriptor = descriptors.find(p => p.id === 'opencode');
  assert.equal(ocDescriptor.accent, '#10B981');

  const h = harness();
  // 1. Intermediate !ready loading state: provider-neutral copy, never leaks Claude/OpenCode or "Open All".
  assert.match(h.node('chat-list').textContent, /Loading conversations…/);
  assert.match(h.node('chat-list').textContent, /Checking connected apps and bridge history\./);
  assert.doesNotMatch(h.node('chat-list').textContent, /Claude Code|OpenCode|Open All/);

  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();

  // 2. Empty OpenCode state (no OpenCode sessions yet): scoped empty copy on both Messaged and All tabs!
  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: { owner_thread_id: 'codex-owner', application: 'codex', default_app: 'claude', providers: publicDescriptors, sessions: [], warnings: [] },
      _meta: { [CATALOG]: { history_order: 'commit', default_app: 'claude', providers: descriptors, sessions: [], warnings: [], next_cursor: null } },
    },
  });
  await flush();
  await h.bootstrap;

  const filters = h.node('provider-filters');
  assert.equal(filters.hidden, false);
  assert.deepEqual(filters.children.map(p => p.textContent), ['All', 'Claude', 'Antigravity', 'OpenCode', 'DSH']);
  const ocPill = filters.children.find(p => p.dataset.filterApp === 'opencode');
  const ocDot = descendants(ocPill).find(n => n.className === 'app-dot');
  assert.equal(ocDot.style.backgroundColor, '#10B981');

  ocPill.dispatch('click');
  assert.match(h.node('chat-list').textContent, /No messaged conversations yet/);
  assert.match(h.node('chat-list').textContent, /Open All to message a conversation in OpenCode\./);
  h.node('tab-all').dispatch('click');
  assert.match(h.node('chat-list').textContent, /No conversations found/);
  assert.match(h.node('chat-list').textContent, /Open a conversation in OpenCode, then refresh the list\./);

  // 3. Live OpenCode session: queued receipt, tooltip, and provider-owned route_unavailable & protocol_incompatible error banners!
  const ocSessions = [
    { app: 'opencode', session_id: 'ses_ui_1', title: 'OpenCode Main Chat', cwd: 'C:/work/oc-app', status: 'running', live: true, last_contact_at: 2000, last_activity_at: 3000 },
  ];
  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: { owner_thread_id: 'codex-owner', application: 'codex', default_app: 'claude', providers: publicDescriptors, sessions: ocSessions, warnings: [] },
      _meta: { [CATALOG]: { history_order: 'commit', default_app: 'claude', providers: descriptors, sessions: ocSessions, warnings: [], next_cursor: null } },
    },
  });
  await flush();

  const ocRow = h.node('chat-list').children.find(n => n.dataset.app === 'opencode' && n.dataset.sessionId === 'ses_ui_1');
  assert.ok(ocRow);
  ocRow.dispatch('click'); await flush();
  const histReq = h.requests('panel_history').at(-1);
  assert.equal(histReq.message.params.arguments.app, 'opencode');
  h.reply(histReq, { app: 'opencode', session_id: 'ses_ui_1', messages: [], has_more: false, next_cursor: null, warnings: [] }); await flush();
  assert.equal(h.node('message').placeholder, 'Message to OpenCode…');
  assert.equal(h.node('composer-dest').textContent, 'To “OpenCode Main Chat” in OpenCode');

  // OpenCode route_unavailable reason_override banner
  type(h, 'Test offline banner');
  h.node('composer').dispatch('submit'); await flush();
  h.result(h.requests('panel_send').at(-1), errorResult('Message not sent. Service down.', { delivered: false, retry: 'after_fix', reason: 'route_unavailable' }));
  await flush();
  assert.equal(h.node('alert-text').textContent, 'Not sent. The OpenCode local service is unavailable. Start OpenCode v2 or run bridge_doctor, then refresh the list. The draft is kept.');
  assert.ok(alertButton(h, 'Refresh list'));

  // OpenCode protocol_incompatible reason_override banner
  type(h, 'Test v1 banner');
  h.node('composer').dispatch('submit'); await flush();
  h.result(h.requests('panel_send').at(-1), errorResult('Message not sent. OpenCode v1.', { delivered: false, retry: 'after_fix', reason: 'protocol_incompatible' }));
  await flush();
  assert.equal(h.node('alert-text').textContent, 'Not sent. This OpenCode server version is not supported. Upgrade to OpenCode v2 (@opencode/cli >= 2.0), then refresh the list. The draft is kept.');

  // Successful queued send to OpenCode
  type(h, 'Hello OpenCode');
  h.node('composer').dispatch('submit'); await flush();
  const ocSend = h.requests('panel_send').at(-1);
  assert.equal(ocSend.message.params.arguments.app, 'opencode');
  assert.equal(ocSend.message.params.arguments.session_id, 'ses_ui_1');
  h.reply(ocSend, {
    delivery: {
      message_id: ocSend.message.params.arguments.message_id,
      message: 'Hello OpenCode',
      from: { app: 'codex', id: 'codex-owner' },
      to: { app: 'opencode', id: 'ses_ui_1' },
      created_at: 3100,
      status: 'submitted',
      manual: true,
      accepted_into_queue: true,
    },
    manual: true,
    notice_status: 'submitted',
  });
  await flush();
  assert.match(h.node('timeline').textContent, /Handed to OpenCode \(queued\)/);
  const metaNode = descendants(h.node('timeline')).find(n => n.className === 'message-meta');
  assert.equal(metaNode.title, ocDescriptor.handoff_tooltip);
});

test('security M7: 12s quiet poll preserves page-2+ live OpenCode sessions while next_cursor exists, keeps Claude demotion untouched, and marks live:false when next_cursor is null', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  assert.equal(descriptors.find(p => p.id === 'opencode')?.paginates_live, true);
  assert.equal(descriptors.find(p => p.id === 'claude')?.paginates_live, undefined);

  const page1Sessions = [
    { app: 'claude', session_id: 'cl-live-1', title: 'Claude Live', cwd: 'C:/work/cl', live: true, last_contact_at: 3000, last_activity_at: 3000 },
    { app: 'opencode', session_id: 'ses_p1_live', title: 'OpenCode Page 1', cwd: 'C:/work/oc1', status: 'idle', live: true, last_contact_at: 2000, last_activity_at: 2500 },
  ];
  const page2Sessions = [
    { app: 'opencode', session_id: 'ses_p2_live', title: 'OpenCode Page 2', cwd: 'C:/work/oc2', status: 'running', live: true, last_contact_at: 1000, last_activity_at: 2000 },
  ];
  const makePage = (sessions, cursor) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: sessions.filter(s => s.live),
      warnings: [],
    },
    _meta: {
      [CATALOG]: {
        history_order: 'commit',
        default_app: 'claude',
        providers: descriptors,
        sessions,
        warnings: [],
        next_cursor: cursor,
      },
    },
  });

  const h = harness();
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();

  // Initial load emits page 1 with next_cursor -> UI automatically fetches page 2.
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage(page1Sessions, 'oc_page_2') });
  await flush();
  const page2Req = h.requests('bridge_panel').at(-1);
  assert.equal(page2Req?.message.params.arguments.cursor, 'oc_page_2');
  h.result(page2Req, makePage(page2Sessions, null));
  await flush();
  await h.bootstrap;

  // Select the page-2 live OpenCode session and verify its composer is active.
  const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
  const p2Row = findRow('opencode', 'ses_p2_live');
  assert.ok(p2Row);
  assert.match(p2Row.textContent, /Open · Running/);
  p2Row.dispatch('click');
  await flush();
  h.reply(h.requests('panel_history').at(-1), { app: 'opencode', session_id: 'ses_p2_live', messages: [], has_more: false, next_cursor: null, warnings: [] });
  await flush();
  assert.equal(h.node('composer').hidden, false);
  assert.equal(h.node('composer-inactive').hidden, true);

  // Trigger 12s quiet poll returning ONLY page 1 (without cl-live-1 and without ses_p2_live) WITH next_cursor!
  h.intervals[0]();
  await flush();
  const poll1Req = h.requests('bridge_panel').at(-1);
  assert.deepEqual(poll1Req.message.params.arguments, {});
  h.result(poll1Req, makePage([page1Sessions[1]], 'oc_page_2'));
  await flush();
  // Answer background history refresh triggered by poll.
  const histPoll1 = h.requests('panel_history').at(-1);
  if (histPoll1) {
    h.reply(histPoll1, { app: 'opencode', session_id: 'ses_p2_live', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
  }

  // Page-2 OpenCode session MUST STAY live: true with composer enabled!
  assert.equal(h.node('composer').hidden, false, 'partial poll must not demote page-2 live OpenCode session');
  assert.equal(h.node('composer-inactive').hidden, true);
  assert.match(findRow('opencode', 'ses_p2_live').textContent, /Open · Running/);
  // Meanwhile Claude (paginates_live omitted) that vanished from page 1 MUST demote to Not open!
  assert.match(findRow('claude', 'cl-live-1').textContent, /Not open/);

  // Now trigger 12s quiet poll returning page 1 with next_cursor: null (complete refresh without ses_p2_live).
  h.intervals[0]();
  await flush();
  const poll2Req = h.requests('bridge_panel').at(-1);
  h.result(poll2Req, makePage([page1Sessions[1]], null));
  await flush();
  const histPoll2 = h.requests('panel_history').at(-1);
  if (histPoll2) {
    h.reply(histPoll2, { app: 'opencode', session_id: 'ses_p2_live', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
  }

  // Complete refresh without ses_p2_live transitions it cleanly to live: false and disables composer!
  assert.equal(h.node('composer').hidden, true, 'complete poll without ses_p2_live must transition it to live: false');
  assert.equal(h.node('composer-inactive').hidden, false);
  assert.match(findRow('opencode', 'ses_p2_live').textContent, /Not open/);
});

test('Wave 2 pending_cursor_apps: Claude-only next_cursor immediately demotes closed OpenCode sessions, multi-provider cursor preserves page-2 live OpenCode and generalizes Load more copy, and appInfo.version is 2.1.2', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const makePage = (sessions, cursor, pendingCursorApps) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: sessions.filter(s => s.live),
      warnings: [],
    },
    _meta: {
      [CATALOG]: {
        history_order: 'commit',
        default_app: 'claude',
        providers: descriptors,
        sessions,
        warnings: [],
        next_cursor: cursor,
        ...(pendingCursorApps !== undefined ? { pending_cursor_apps: pendingCursorApps } : {}),
      },
    },
  });

  // Case 1: Page 1 has next_cursor for Claude ONLY (pending_cursor_apps: ['claude']) while OpenCode finished on page 1.
  // When an OpenCode session closes and poll runs, closed OpenCode session IMMEDIATELY demotes to live: false ("Not open")!
  {
    const h = harness();
    assert.equal(h.outgoing[0].message.params.appInfo.version, '2.1.2');
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();

    const clLive = { app: 'claude', session_id: 'cl-live', title: 'Claude Live', cwd: 'C:/work/cl', live: true, last_contact_at: 3000, last_activity_at: 3000 };
    const ocClosing = { app: 'opencode', session_id: 'ses_closing', title: 'OpenCode Closing', cwd: 'C:/work/oc', status: 'idle', live: true, last_contact_at: 2000, last_activity_at: 2500 };
    const clArch = { app: 'claude', session_id: 'cl-arch', title: 'Claude Archived', cwd: 'C:/work/cl', live: false, last_contact_at: null, last_activity_at: 100 };

    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocClosing], 'cl_p2', ['claude']) });
    await flush();
    const p2Req = h.requests('bridge_panel').at(-1);
    h.result(p2Req, makePage([clArch], null, []));
    await flush();
    await h.bootstrap;

    const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
    findRow('opencode', 'ses_closing').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'opencode', session_id: 'ses_closing', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.equal(h.node('composer').hidden, false);

    // Now OpenCode session closes, while Claude STILL has archived pages (next_cursor: 'cl_p2', pending_cursor_apps: ['claude']).
    h.intervals[0]();
    await flush();
    const pollReq = h.requests('bridge_panel').at(-1);
    h.result(pollReq, makePage([clLive], 'cl_p2', ['claude']));
    await flush();
    const histPoll = h.requests('panel_history').at(-1);
    if (histPoll) {
      h.reply(histPoll, { app: 'opencode', session_id: 'ses_closing', messages: [], has_more: false, next_cursor: null, warnings: [] });
      await flush();
    }

    assert.equal(h.node('composer').hidden, true, 'closed OpenCode session must immediately demote when pending_cursor_apps is ["claude"]');
    assert.equal(h.node('composer-inactive').hidden, false);
    assert.match(findRow('opencode', 'ses_closing').textContent, /Not open/);
  }

  // Case 2: Page 1 has pending_cursor_apps: ['claude', 'opencode'] -> page-2 live OpenCode stays live during quiet poll,
  // and remaining catalog-more button generalizes to "Load more conversations" (not "archived")!
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();

    const clLive = { app: 'claude', session_id: 'cl-live', title: 'Claude Live', cwd: 'C:/work/cl', live: true, last_contact_at: 3000, last_activity_at: 3000 };
    const ocP1 = { app: 'opencode', session_id: 'ses_p1', title: 'OpenCode P1', cwd: 'C:/work/oc1', status: 'idle', live: true, last_contact_at: 2500, last_activity_at: 2500 };
    const ocP2 = { app: 'opencode', session_id: 'ses_p2', title: 'OpenCode P2', cwd: 'C:/work/oc2', status: 'running', live: true, last_contact_at: 2000, last_activity_at: 2000 };

    // Feed 1 initial page + 5 auto-fetched pages still ending with pending_cursor_apps: ['claude', 'opencode']
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocP1], 'v2_p2', ['claude', 'opencode']) });
    await flush();
    for (let i = 2; i <= 6; i++) {
      const req = h.requests('bridge_panel').at(-1);
      const sessions = i === 2 ? [ocP2] : [{ app: 'claude', session_id: `cl-arch-${i}`, title: `Arch ${i}`, cwd: 'C:/old', live: false, last_contact_at: null, last_activity_at: 100 + i }];
      h.result(req, makePage(sessions, `v2_p${i + 1}`, ['claude', 'opencode']));
      await flush();
    }
    await h.bootstrap;

    // Button copy must generalize because OpenCode (paginates_live: true) is still pending!
    assert.equal(h.node('catalog-more').hidden, false);
    assert.equal(h.node('catalog-more').textContent, 'Load more conversations');
    assert.match(h.node('list-note').textContent, /More conversations are not listed yet\./);

    const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
    findRow('opencode', 'ses_p2').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'opencode', session_id: 'ses_p2', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.equal(h.node('composer').hidden, false);

    // Quiet poll returns page 1 with pending_cursor_apps: ['claude', 'opencode'] -> ses_p2 STAYS live: true!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocP1], 'v2_p2', ['claude', 'opencode']));
    await flush();
    const histPoll = h.requests('panel_history').at(-1);
    if (histPoll) {
      h.reply(histPoll, { app: 'opencode', session_id: 'ses_p2', messages: [], has_more: false, next_cursor: null, warnings: [] });
      await flush();
    }
    assert.equal(h.node('composer').hidden, false, 'page-2 live OpenCode session must stay live when opencode is in pending_cursor_apps');
    assert.match(findRow('opencode', 'ses_p2').textContent, /Open · Running/);
  }
});

test('C4-P1#5: intermediate states keep #chat-count as em-dash, disable dead #refresh, and never get stuck on Loading conversations', async () => {
  // 1. Before ui/initialize completes: #chat-count is '—', #refresh is disabled, list says Loading conversations.
  const h1 = harness();
  assert.equal(h1.node('chat-count').textContent, '—');
  assert.equal(h1.node('refresh').disabled, true);
  assert.match(h1.node('chat-list').textContent, /Loading conversations…/);

  // 2. When ui/initialize fails: #chat-list leaves Loading state, #chat-count stays '—', #refresh stays disabled.
  h1.emit({ jsonrpc: '2.0', id: h1.outgoing[0].message.id, result: { protocolVersion: 'unsupported' } });
  await flush();
  await h1.bootstrap;
  assert.equal(h1.node('chat-count').textContent, '—');
  assert.equal(h1.node('refresh').disabled, true);
  assert.match(h1.node('chat-list').textContent, /Conversations unavailable/);
  assert.doesNotMatch(h1.node('chat-list').textContent, /Loading conversations…/);

  // 3. After ui/initialize succeeds, #refresh enables; if initial bridge_panel fails, list shows error & Refresh can recover!
  const h2 = harness();
  h2.emit({ jsonrpc: '2.0', id: h2.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();
  assert.equal(h2.node('refresh').disabled, false);
  // Fire the 250ms initial-panel waiter timeout so bootstrap calls bridge_panel directly.
  for (const timer of [...h2.timers.values()]) if (timer.ms === 250) timer.callback();
  await flush();
  const initialCall = h2.requests('bridge_panel').at(-1);
  assert.ok(initialCall);
  h2.emit({ jsonrpc: '2.0', id: initialCall.message.id, error: { message: 'Temporary RPC failure.' } });
  await flush();
  await h2.bootstrap;
  assert.equal(h2.node('chat-count').textContent, '—');
  assert.equal(h2.node('refresh').disabled, false);
  assert.match(h2.node('chat-list').textContent, /Conversations unavailable/);
  assert.doesNotMatch(h2.node('chat-list').textContent, /Loading conversations…/);
  // Clicking Refresh recovers the list cleanly!
  h2.node('refresh').dispatch('click');
  await flush();
  h2.result(h2.requests('bridge_panel').at(-1), launcher());
  await flush();
  assert.equal(h2.node('chat-count').textContent, '3 / 4');
  assert.equal(h2.node('connection-error').hidden, true);

  // 4. Teardown before load (empty list): shows Panel disconnected and disables #refresh.
  const h3 = harness();
  h3.emit({ jsonrpc: '2.0', id: h3.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } });
  await flush();
  h3.emit({ jsonrpc: '2.0', id: 'teardown-empty', method: 'ui/resource-teardown', params: {} });
  await flush();
  assert.equal(h3.node('refresh').disabled, true);
  assert.equal(h3.node('chat-count').textContent, '—');
  assert.match(h3.node('chat-list').textContent, /Panel disconnected/);
  assert.doesNotMatch(h3.node('chat-list').textContent, /Loading conversations…/);

  // 5. Owner change on empty list: shows Codex chat changed and disables #refresh.
  const h4 = await live(undefined, []);
  assert.equal(h4.node('chat-count').textContent, '0');
  h4.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher([], { owner: 'other-owner' }) });
  await flush();
  assert.equal(h4.node('refresh').disabled, true);
  assert.equal(h4.node('chat-count').textContent, '—');
  assert.match(h4.node('chat-list').textContent, /Codex chat changed/);
  assert.doesNotMatch(h4.node('chat-list').textContent, /Loading conversations…/);
});

test('C4-P1#6: transient pre-ledger refusal during retry preserves prior.recorded so subsequent retries still pass retry_failed: true', async () => {
  const h = await live();
  await h.choose('a');
  type(h, 'Retry through busy');
  h.node('composer').dispatch('submit');
  await flush();

  // Attempt 1: recorded failure in ledger (data.outcome && data.manual).
  const first = h.requests('panel_send').at(-1);
  const id = first.message.params.arguments.message_id;
  assert.equal(first.message.params.arguments.retry_failed, undefined);
  h.reply(first, {
    delivery: delivery(id, 'Retry through busy', { status: 'failed' }),
    manual: true,
    notice_status: 'pending',
    outcome: { delivered: false, reason: 'target_unavailable', retry: 'after_fix' },
  });
  await flush();

  // Attempt 2: passes retry_failed: true, hits transient pre-ledger refusal (no record field!).
  timelineButton(h, 'Retry this text').dispatch('click');
  await flush();
  const second = h.requests('panel_send').at(-1);
  assert.deepEqual(second.message.params.arguments, {
    expected_owner_thread_id: panel.owner_thread_id,
    session_id: 'a',
    message: 'Retry through busy',
    message_id: id,
    retry_failed: true,
  });
  h.result(second, errorResult('Message not sent. Server busy.', { delivered: false, reason: 'server_busy', retry: 'same_id' }));
  await flush();

  // Attempt 3: MUST STILL pass retry_failed: true with the same message_id!
  timelineButton(h, 'Retry this text').dispatch('click');
  await flush();
  const third = h.requests('panel_send').at(-1);
  assert.deepEqual(third.message.params.arguments, {
    expected_owner_thread_id: panel.owner_thread_id,
    session_id: 'a',
    message: 'Retry through busy',
    message_id: id,
    retry_failed: true,
  });
});

test('R2-C4-P2#11: disconnected, owner-changed, and unready states disable pagination/alert actions and stopPanel updates connection-label and clears pending timers', async () => {
  // 1. Teardown updates connection-label to Disconnected, clears pending RPC timers, and disables catalog-more, older, and alert buttons.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    // Feed initial page + 5 pages ending with a remaining cursor so #catalog-more is visible.
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1' }) });
    await flush();
    for (let i = 1; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
      await flush();
    }
    await h.bootstrap;

    await h.choose('a', [record('m1', 'Hello', { manual: true, notice_status: 'failed', notice_retryable: true })], {
      has_more: true,
      next_cursor: 'older-1',
      warnings: ['Partial history warning.'],
    });
    assert.equal(h.node('connection-label').textContent, 'Desktop connected');
    assert.equal(h.node('catalog-more').hidden, false);
    assert.equal(h.node('catalog-more').disabled, false);
    assert.equal(timelineButton(h, 'Load earlier messages').disabled, false);
    assert.ok(alertButton(h, 'Refresh'));

    // Start an in-flight RPC so rpcPending holds a live timer.
    h.node('refresh').dispatch('click');
    await flush();
    assert.ok(h.timers.size >= 1, 'in-flight RPC must have a pending timeout timer');

    // Teardown!
    h.emit({ jsonrpc: '2.0', id: 'stop-1', method: 'ui/resource-teardown', params: {} });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
    assert.equal(h.timers.size, 0, 'stopPanel must clear all pending rpcPending timers');
    assert.equal(h.node('catalog-more').disabled, true);
    assert.equal(timelineButton(h, 'Load earlier messages').disabled, true);
    assert.equal(timelineButton(h, 'Post the copy again').disabled, true);
    assert.equal(h.node('alert-actions').children.length, 0, 'alert Refresh/Retry buttons must be hidden after teardown');

    const sentBefore = h.outgoing.length;
    h.node('catalog-more').dispatch('click');
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    assert.equal(h.outgoing.length, sentBefore, 'disabled pagination controls must not emit RPCs after teardown');
  }

  // 2. Teardown while waitForInitialPanel 250ms timer is pending clears the timer and resolves bootstrap cleanly.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } });
    await flush();
    assert.ok([...h.timers.values()].some(t => t.ms === 250), 'initial panel waiter timer must be active');
    h.emit({ jsonrpc: '2.0', id: 'stop-init', method: 'ui/resource-teardown', params: {} });
    await flush();
    await h.bootstrap;
    assert.equal(h.timers.size, 0, 'stopPanel must clear initialPanelWaiters timers');
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
  }

  // 3. Owner change disables catalog-more and older, hides Retry/Refresh alert actions (while keeping local Select draft when a draft exists).
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1' }) });
    await flush();
    for (let i = 1; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
      await flush();
    }
    await h.bootstrap;

    await h.choose('a', [record('m1', 'Hello')], { has_more: true, next_cursor: 'older-1', warnings: [] });
    assert.equal(h.node('catalog-more').disabled, false);
    assert.equal(timelineButton(h, 'Load earlier messages').disabled, false);
    // Trigger an incomplete refresh so Retry alert appears while keeping older-page cursor.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: 'c6' }));
    await flush();
    h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], has_more: false, next_cursor: null, incomplete: true, warnings: ['Incomplete.'] });
    await flush();
    assert.ok(alertButton(h, 'Retry'));
    assert.equal(timelineButton(h, 'Load earlier messages').disabled, false);

    // Owner changes with no draft in chat a -> alert Retry disappears and pagination disables!
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    assert.equal(h.node('catalog-more').disabled, true);
    assert.equal(timelineButton(h, 'Load earlier messages').disabled, true);
    assert.equal(h.node('alert-actions').children.length, 0, 'ownerChanged must remove Retry/Refresh alert actions');

    // With a failed-send refresh alert before owner change, ownerChanged also removes Refresh list.
    const h2 = await live();
    await h2.choose('a');
    type(h2, 'Will refuse');
    h2.node('composer').dispatch('submit');
    await flush();
    h2.result(h2.requests('panel_send').at(-1), errorResult('Message not sent.', { delivered: false, retry: 'after_fix', reason: 'target_unavailable' }));
    await flush();
    assert.ok(alertButton(h2, 'Refresh list'));
    h2.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    // Since a draft exists, Select draft (local-only action) replaces RPC actions.
    assert.deepEqual(h2.node('alert-actions').children.map(n => n.textContent), ['Select draft']);
  }
});

test('R3-C4-P2#3: late ui/notifications/tool-result after stopPanel() does not regress Disconnected state or mutate catalog/errors', async () => {
  // 1. After teardown on a connected panel, late valid/error/owner-changed tool-result notifications are ignored.
  {
    const h = await live();
    await h.choose('a');
    type(h, 'Keep draft');
    assert.equal(h.node('connection-label').textContent, 'Desktop connected');
    assert.equal(h.node('chat-count').textContent, '3 / 4');
    assert.equal(h.node('refresh').disabled, false);
    assert.equal(h.node('send').disabled, false);

    h.emit({ jsonrpc: '2.0', id: 'stop-late-1', method: 'ui/resource-teardown', params: {} });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
    assert.equal(h.node('refresh').disabled, true);
    assert.equal(h.node('send').disabled, true);
    assert.equal(h.node('connection-error').hidden, true);

    const lateSessions = [
      ...panel.sessions,
      { session_id: 'late-z', title: 'Late Session', cwd: 'C:/projects/late', live: true, last_contact_at: 5000, last_activity_at: 5000 },
    ];
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(lateSessions) });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected', 'late tool-result must not regress Disconnected label');
    assert.equal(h.node('chat-count').textContent, '3 / 4', 'late tool-result must not mutate chat count');
    assert.equal(h.node('chat-list').children.some(n => n.dataset.sessionId === 'late-z'), false, 'late tool-result must not add sessions');
    assert.equal(h.node('refresh').disabled, true);
    assert.equal(h.node('send').disabled, true);
    assert.equal(h.node('connection-error').hidden, true);

    // Late error notification after teardown must not surface a stale connection error.
    h.emit({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { isError: true, content: [{ type: 'text', text: 'Late host failure.' }] },
    });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
    assert.equal(h.node('connection-error').hidden, true);

    // Late different-owner notification after teardown must not mutate disconnected UI.
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
    assert.equal(h.node('connection-error').hidden, true);
  }

  // 2. After teardown before initial load completes, a late initial ui/notifications/tool-result stays Disconnected.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', id: 'stop-late-2', method: 'ui/resource-teardown', params: {} });
    await flush();
    await h.bootstrap;
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
    assert.equal(h.node('chat-count').textContent, '—');
    assert.match(h.node('chat-list').textContent, /Panel disconnected/);

    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions) });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
    assert.equal(h.node('chat-count').textContent, '—');
    assert.match(h.node('chat-list').textContent, /Panel disconnected/);
    assert.equal(h.node('refresh').disabled, true);
  }
});

test('R4-P1#2: selecting a restored live chat preserves unconfirmed pending in sessionStorage until history confirms it, and settles pending independently of a different draft', async () => {
  const makeStorage = initial => {
    const values = new Map(initial ? [['bridge:frozen-drafts:codex-owner', JSON.stringify(initial)]] : []);
    return {
      values,
      storage: { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) },
      read: () => { const raw = values.get('bridge:frozen-drafts:codex-owner'); return raw ? JSON.parse(raw) : null; },
    };
  };

  // 1. Selecting a live chat with an unconfirmed restored pending send keeps pending in sessionStorage until history confirms it.
  {
    const key = 'claude\0a', id = 'pending-live-1', message = 'Unconfirmed text';
    const store = makeStorage({ drafts: [[key, message]], pending: [[key, { id, message, phase: 'sending' }]] });
    const h = await live(harness('', { storage: store.storage }));

    // Click live chat a, do NOT confirm in history yet (empty history reply).
    await h.choose('a', []);
    assert.equal(h.node('send').disabled, true);
    assert.deepEqual(store.read()?.pending, [[key, { id, message, phase: 'sending' }]], 'selecting a live chat must not erase unconfirmed pending');
    assert.deepEqual(store.read()?.drafts, [[key, message]], 'draft accompanying unconfirmed pending must remain stored');

    // Reopening before confirmation MUST still restore inspection mode!
    const reopened = await live(harness('', { storage: store.storage }));
    await reopened.choose('a', []);
    assert.equal(reopened.node('send').disabled, true);
    assert.equal(reopened.node('message').value, message);
    assert.deepEqual(store.read()?.pending, [[key, { id, message, phase: 'sending' }]]);

    // Confirming via history consumes BOTH pending and matching draft from sessionStorage!
    await checkHistoryOnly(reopened, [record(id, message, { manual: true })]);
    assert.equal(reopened.node('message').value, '');
    assert.equal(store.values.size, 0, 'confirmed pending and matching draft must be cleared from sessionStorage');
  }

  // 2. Restored pending send alongside a DIFFERENT restored draft on an OFFLINE chat:
  //    settleFromHistory removes confirmed pending while preserving the newer draft in sessionStorage & restoredKeys until chat is live!
  {
    const key = 'claude\0a', id = 'pending-offline-1', sentText = 'Already handed', newerDraft = 'Edited while sending';
    const store = makeStorage({ drafts: [[key, newerDraft]], pending: [[key, { id, message: sentText, phase: 'sending' }]] });
    const offlineSessions = panel.sessions.map(s => s.session_id === 'a' ? { ...s, live: false } : s);
    const h = await live(harness('', { storage: store.storage }), offlineSessions);

    // History confirms sentText on offline chat a.
    await h.choose('a', [record(id, sentText, { manual: true })]);
    assert.equal(h.node('message').value, newerDraft);
    assert.deepEqual(store.read(), { drafts: [[key, newerDraft]], pending: [] }, 'confirmed pending must be removed while different draft stays stored');

    // Reopening while still offline restores ONLY newerDraft (no stale pending!).
    const stillOffline = await live(harness('', { storage: store.storage }), offlineSessions);
    await stillOffline.choose('a', [record(id, sentText, { manual: true })]);
    assert.equal(stillOffline.node('message').value, newerDraft);
    assert.equal(stillOffline.node('conversation-alert').hidden, true);
    assert.deepEqual(store.read(), { drafts: [[key, newerDraft]], pending: [] });

    // Once chat a becomes live (in the same panel where key stayed in restoredKeys!), renderComposer consumes newerDraft!
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions) });
    await flush();
    assert.equal(h.node('message').value, newerDraft);
    assert.equal(h.node('send').disabled, false);
    assert.equal(store.values.size, 0, 'retained restoredKeys must consume the remaining draft once chat becomes live without pending');
  }

  // 3. Restored pending send alongside a DIFFERENT restored draft on a LIVE chat:
  //    selecting keeps both until history confirms, then pending is removed AND live renderComposer consumes newerDraft cleanly!
  {
    const key = 'claude\0a', id = 'pending-live-diff', sentText = 'Sent first', newerDraft = 'Second draft';
    const store = makeStorage({ drafts: [[key, newerDraft]], pending: [[key, { id, message: sentText, phase: 'sending' }]] });
    const h = await live(harness('', { storage: store.storage }));

    await h.choose('a', []);
    assert.equal(h.node('send').disabled, true);
    assert.deepEqual(store.read(), { drafts: [[key, newerDraft]], pending: [[key, { id, message: sentText, phase: 'sending' }]] });

    await checkHistoryOnly(h, [record(id, sentText, { manual: true })]);
    assert.equal(h.node('message').value, newerDraft);
    assert.equal(h.node('send').disabled, false);
    assert.equal(store.values.size, 0, 'live chat consumes remaining draft once confirmed pending settles');
  }
});

test('R4-P2#5: clean teardown or caller_changed during in-flight refresh, history, loadOlder, or catalog-more does not render spurious error banners or alerts', async () => {
  // 1. Clean teardown during in-flight manual refresh() keeps #connection-error hidden.
  {
    const h = await live();
    h.node('refresh').dispatch('click');
    await flush();
    assert.equal(h.requests('bridge_panel').length, 1);
    h.emit({ jsonrpc: '2.0', id: 'td-refresh', method: 'ui/resource-teardown', params: {} });
    await flush();
    assert.equal(h.node('connection-error').hidden, true, 'teardown during refresh must not show connection error');
    assert.equal(h.node('connection-error').textContent, '');
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
  }

  // 2. Clean teardown during in-flight loadHistory() keeps #conversation-alert hidden and avoids History unavailable.
  {
    const h = await live();
    const row = h.node('chat-list').children.find(c => c.dataset.sessionId === 'a');
    row.dispatch('click');
    await flush();
    assert.equal(h.requests('panel_history').length, 1);
    h.emit({ jsonrpc: '2.0', id: 'td-hist', method: 'ui/resource-teardown', params: {} });
    await flush();
    assert.equal(h.node('conversation-alert').hidden, true, 'teardown during loadHistory must not show alert');
    assert.equal(h.node('alert-text').textContent, '');
    assert.doesNotMatch(h.node('timeline').textContent, /History unavailable/);
  }

  // 3. Clean teardown during in-flight loadOlder() keeps #conversation-alert hidden and avoids Retry earlier messages.
  {
    const h = await live();
    await h.choose('a', [record('m1', 'Message 1')], { has_more: true, next_cursor: 'older-cursor' });
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'older-cursor');
    h.emit({ jsonrpc: '2.0', id: 'td-older', method: 'ui/resource-teardown', params: {} });
    await flush();
    assert.equal(h.node('conversation-alert').hidden, true, 'teardown during loadOlder must not show alert');
    assert.equal(h.node('alert-text').textContent, '');
    assert.equal(timelineButton(h, 'Retry earlier messages'), undefined);
    assert.equal(timelineButton(h, 'Load earlier messages')?.disabled, true);
  }

  // 4. caller_changed during manual refresh() keeps ownerChangedMessage in #connection-error (not raw tool text).
  {
    const h = await live();
    h.node('refresh').dispatch('click');
    await flush();
    const req = h.requests('bridge_panel').at(-1);
    h.result(req, errorResult('Raw backend mismatch text.', { delivered: false, reason: 'caller_changed', retry: 'after_fix' }));
    await flush();
    assert.equal(h.node('connection-error').hidden, false);
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.doesNotMatch(h.node('connection-error').textContent, /Raw backend mismatch text/);
  }

  // 5. caller_changed during loadHistory() (no draft) keeps #conversation-alert hidden and preserves ownerChangedMessage.
  {
    const h = await live();
    const row = h.node('chat-list').children.find(c => c.dataset.sessionId === 'a');
    row.dispatch('click');
    await flush();
    const req = h.requests('panel_history').at(-1);
    h.result(req, errorResult('Changed.', { delivered: false, reason: 'caller_changed', retry: 'after_fix' }));
    await flush();
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.equal(h.node('conversation-alert').hidden, true, 'caller_changed during loadHistory must not show History could not be loaded alert');
    assert.doesNotMatch(h.node('timeline').textContent, /History unavailable/);
  }

  // 6. caller_changed during loadOlder() (no draft) keeps #conversation-alert hidden and avoids spurious olderError.
  {
    const h = await live();
    await h.choose('a', [record('m1', 'Message 1')], { has_more: true, next_cursor: 'older-cursor' });
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    const req = h.requests('panel_history').at(-1);
    h.result(req, errorResult('Changed.', { delivered: false, reason: 'caller_changed', retry: 'after_fix' }));
    await flush();
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.equal(h.node('conversation-alert').hidden, true, 'caller_changed during loadOlder must not show olderError alert');
    assert.equal(timelineButton(h, 'Retry earlier messages'), undefined);
  }
});

test('R5-P1#1: JSON-RPC error on ui/initialize never latches hostOrigin, keeps Refresh disabled, renders disconnected copy, and rejects subsequent host messages', async () => {
  const h = harness();
  const init = h.outgoing[0];
  assert.equal(init.message.method, 'ui/initialize');

  h.emit({ jsonrpc: '2.0', id: init.message.id, error: { code: -32000, message: 'Host refused initialization.' } });
  await flush();
  await h.bootstrap;

  assert.equal(h.node('connection-label').textContent, 'Not connected');
  assert.equal(h.node('connection-error').hidden, false);
  assert.equal(h.node('connection-error').textContent, 'Host refused initialization.');
  assert.equal(h.node('refresh').disabled, true, 'Refresh must stay disabled when ui/initialize returns a JSON-RPC error');
  assert.equal(h.node('chat-count').textContent, '—');
  assert.match(h.node('chat-list').textContent, /Conversations unavailable/);
  assert.match(h.node('chat-list').textContent, /Could not connect to Desktop\. Reopen the panel to try again\./);
  assert.doesNotMatch(h.node('chat-list').textContent, /Refresh the list/);

  const sentBefore = h.outgoing.length;
  h.node('refresh').dispatch('click');
  await flush();
  assert.equal(h.outgoing.length, sentBefore, 'clicking disabled Refresh must not emit RPCs');

  // Subsequent host notifications and requests must be rejected because hostOrigin remained null.
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions) });
  h.emit({ jsonrpc: '2.0', id: 'ping-after-err', method: 'ping', params: {} });
  h.emit({ jsonrpc: '2.0', id: 'td-after-err', method: 'ui/resource-teardown', params: {} });
  h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();

  assert.equal(h.outgoing.length, sentBefore, 'no replies or follow-up RPCs may be sent after init error');
  assert.equal(h.document.documentElement.dataset.theme, undefined);
  assert.equal(h.node('connection-label').textContent, 'Not connected');
  assert.equal(h.node('chat-count').textContent, '—');
  assert.equal(h.node('refresh').disabled, true);
  assert.match(h.node('chat-list').textContent, /Could not connect to Desktop\. Reopen the panel to try again\./);
});

test('R5-P2#4: editing a restored draft while a restored pending send is confirming clears the old draft from sessionStorage without losing the edited composer text', async () => {
  const makeStorage = initial => {
    const values = new Map(initial ? [['bridge:frozen-drafts:codex-owner', JSON.stringify(initial)]] : []);
    return {
      values,
      storage: { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) },
      read: () => { const raw = values.get('bridge:frozen-drafts:codex-owner'); return raw ? JSON.parse(raw) : null; },
    };
  };

  // 1. Restored pending + different restored draft -> user edits textarea -> history confirms pending -> old draft cleared, user edit preserved.
  {
    const key = 'claude\0a', id = 'p-edit-1', sentText = 'Sent before freeze', oldDraft = 'Original frozen draft', editedDraft = 'User edited while confirming';
    const store = makeStorage({ drafts: [[key, oldDraft]], pending: [[key, { id, message: sentText, phase: 'sending' }]] });
    const h = await live(harness('', { storage: store.storage }));

    await h.choose('a', []);
    assert.equal(h.node('message').value, oldDraft);
    assert.equal(h.node('send').disabled, true);
    assert.deepEqual(store.read()?.drafts, [[key, oldDraft]]);

    type(h, editedDraft);
    assert.equal(h.node('message').value, editedDraft);

    await checkHistoryOnly(h, [record(id, sentText, { manual: true })]);
    assert.equal(h.node('message').value, editedDraft, 'user edit must stay in composer after confirmation');
    assert.equal(h.node('send').disabled, false);
    assert.equal(store.values.size, 0, 'old restored draft must be removed from sessionStorage and not orphaned');

    // Reopening against the same storage must not resurrect the old draft.
    const reopened = await live(harness('', { storage: store.storage }));
    await reopened.choose('a', [record(id, sentText, { manual: true })]);
    assert.equal(reopened.node('message').value, '');
  }

  // 2. Restored pending + matching restored draft -> user edits textarea -> history confirms pending -> old draft cleared, user edit preserved.
  {
    const key = 'claude\0a', id = 'p-edit-2', sentText = 'Sent text', editedDraft = 'Updated follow-up';
    const store = makeStorage({ drafts: [[key, sentText]], pending: [[key, { id, message: sentText, phase: 'sending' }]] });
    const h = await live(harness('', { storage: store.storage }));

    await h.choose('a', []);
    type(h, editedDraft);
    await checkHistoryOnly(h, [record(id, sentText, { manual: true })]);
    assert.equal(h.node('message').value, editedDraft);
    assert.equal(store.values.size, 0, 'matching old draft must be removed from sessionStorage even after composer edit');
  }

  // 3. A second panel's newer draft saved to sessionStorage for the same key is preserved when consuming the first panel's restored draft.
  {
    const key = 'claude\0a', id = 'p-edit-3', sentText = 'Sent text', oldDraft = 'Panel 1 old draft', panel2Draft = 'Panel 2 newer draft';
    const store = makeStorage({ drafts: [[key, oldDraft]], pending: [[key, { id, message: sentText, phase: 'sending' }]] });
    const h = await live(harness('', { storage: store.storage }));

    await h.choose('a', []);
    type(h, 'Panel 1 edit');
    store.storage.setItem('bridge:frozen-drafts:codex-owner', JSON.stringify({
      drafts: [[key, panel2Draft]],
      pending: [[key, { id, message: sentText, phase: 'sending' }]],
    }));

    await checkHistoryOnly(h, [record(id, sentText, { manual: true })]);
    assert.deepEqual(store.read(), { drafts: [[key, panel2Draft]], pending: [] }, 'newer draft saved by another panel must not be deleted');
  }
});

test('R5-P2#5: retrying a recorded failed message displays Sending… instead of Not sent while in-flight', async () => {
  const h = await live();
  await h.choose('a', []);
  type(h, 'Retry status check');
  h.node('composer').dispatch('submit');
  await flush();

  // Attempt 1: recorded failure in ledger.
  const first = h.requests('panel_send').at(-1);
  const id = first.message.params.arguments.message_id;
  h.reply(first, {
    delivery: delivery(id, 'Retry status check', { status: 'failed' }),
    manual: true,
    notice_status: 'pending',
    outcome: { delivered: false, reason: 'target_unavailable', retry: 'after_fix' },
  });
  await flush();

  // Sync history so cache.rows and cache.index hold the recorded failed row.
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();
  h.reply(h.requests('panel_history').at(-1), {
    session_id: 'a',
    messages: [record(id, 'Retry status check', { status: 'failed', manual: true })],
    has_more: false,
    next_cursor: null,
    warnings: [],
  });
  await flush();
  assert.match(h.node('timeline').textContent, /Not sent/);

  // Attempt 2: click Retry this text and check while panel_send is STILL in-flight!
  timelineButton(h, 'Retry this text').dispatch('click');
  await flush();
  const second = h.requests('panel_send').at(-1);
  assert.equal(second.message.params.arguments.message_id, id);
  assert.equal(second.message.params.arguments.retry_failed, true);

  const rows = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing');
  assert.equal(rows.length, 1, 'retrying a recorded failure must overlay the existing row without duplicating it');
  assert.match(rows[0].textContent, /Sending…/, 'in-flight retry must display Sending…');
  assert.doesNotMatch(rows[0].textContent, /Not sent/, 'in-flight retry must not display Not sent');
  const meta = descendants(rows[0]).find(node => node.className.startsWith('message-meta'));
  assert.doesNotMatch(meta.className, /\bfailed\b/);

  // Settling the retry transitions cleanly to Handed to Claude Code.
  h.reply(second, {
    delivery: delivery(id, 'Retry status check', { status: 'submitted', manual: true }),
    manual: true,
    notice_status: 'submitted',
    outcome: { delivered: true, reason: 'submitted', retry: 'no' },
  });
  await flush();
  assert.match(h.node('timeline').textContent, /Handed to Claude Code/);
  assert.doesNotMatch(h.node('timeline').textContent, /Not sent|Sending…/);
});

test('R5-P2#6: #demo includes OpenCode and DSH chats and preserves existing bridge SVG accents', async () => {
  // 1. #demo mode exposes OpenCode in provider filters and demo chats.
  const d = harness('#demo');
  await flush();
  await d.bootstrap;

  const filters = d.node('provider-filters');
  assert.equal(filters.hidden, false);
  assert.deepEqual(filters.children.map(p => p.textContent), ['All', 'Claude', 'Antigravity', 'OpenCode', 'DSH']);
  const ocPill = filters.children.find(p => p.dataset.filterApp === 'opencode');
  assert.ok(ocPill);
  const ocDot = descendants(ocPill).find(n => n.className === 'app-dot');
  assert.equal(ocDot.style.backgroundColor, '#10B981');

  ocPill.dispatch('click');
  assert.deepEqual(d.node('chat-list').children.map(n => [n.dataset.app, n.dataset.sessionId]), [['opencode', 'demo-oc-chat']]);
  d.node('chat-list').children[0].dispatch('click');
  await flush();
  assert.equal(d.node('composer-dest').textContent, 'To “OpenCode bridge session” in OpenCode');
  assert.ok(bubbles(d).length >= 2);
  type(d, 'OpenCode demo reply');
  d.node('composer').dispatch('submit');
  await flush();
  assert.equal(d.outgoing.length, 0);
  assert.ok(bubbles(d).some(n => n.textContent === 'OpenCode demo reply'));

  const dshPill = filters.children.find(p => p.dataset.filterApp === 'dsh');
  assert.equal(descendants(dshPill).find(n => n.className === 'app-dot').style.backgroundColor, '#2563EB');
  dshPill.dispatch('click');
  assert.deepEqual(d.node('chat-list').children.map(n => [n.dataset.app, n.dataset.sessionId]), [['dsh', 'demo-dsh-chat']]);
  d.node('chat-list').children[0].dispatch('click');
  await flush();
  assert.equal(d.node('composer-dest').textContent, 'To “Session routing” in DeepSeek Harness');
  assert.ok(bubbles(d).some(n => n.textContent.includes('review session')));
  assert.equal(d.outgoing.length, 0);

  // 2. Both light and dark bridge SVG icons preserve dimensions/viewBox/accents and include OpenCode (#10B981).
  const lightSvg = fs.readFileSync(new URL('../assets/bridge.svg', import.meta.url), 'utf8');
  const darkSvg = fs.readFileSync(new URL('../assets/bridge-dark.svg', import.meta.url), 'utf8');
  for (const [label, svg] of [['bridge.svg', lightSvg], ['bridge-dark.svg', darkSvg]]) {
    assert.match(svg, /width="64" height="64" viewBox="0 0 64 64"/, `${label} must preserve 64x64 viewBox`);
    assert.doesNotMatch(svg, /currentColor/, `${label} must not use currentColor`);
    assert.match(svg, /#DF7F5F/, `${label} must include Claude accent`);
    assert.match(svg, /#FFF9F1/, `${label} must include Claude glyph fill`);
    assert.match(svg, /#4E4BFF/, `${label} must include Codex accent`);
    assert.match(svg, /#2F80FF/, `${label} must include Antigravity accent`);
    assert.match(svg, /#10B981/, `${label} must include OpenCode accent`);
  }
  assert.match(lightSvg, /stroke="#0F172A"/);
  assert.match(darkSvg, /stroke="#FFFFFF" stroke-opacity="0\.16"/);
});

test('R6-P2-3: timelineRows keeps unconfirmed sends as Handoff not confirmed when history returns an unsettled sending row, while in_flight keeps Sending…', async () => {
  // 1. delivery_unconfirmed: quiet history + Check again returning unsettled status: 'sending' must never regress to Sending….
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'Unconfirmed disk sending');
    h.node('composer').dispatch('submit');
    await flush();

    const sent = h.requests('panel_send').at(-1);
    const id = sent.message.params.arguments.message_id;
    h.result(sent, errorResult('Delivery unconfirmed.', { delivered: 'unknown', reason: 'delivery_unconfirmed', retry: 'inspect' }));
    await flush();

    // Immediate quiet panel_history returns the unsettled disk row with status: 'sending'.
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'Unconfirmed disk sending', { status: 'sending', manual: true })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();

    let rows = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing');
    assert.equal(rows.length, 1);
    assert.match(rows[0].textContent, /Handoff not confirmed/);
    assert.doesNotMatch(rows[0].textContent, /Sending…/);
    assert.match(descendants(rows[0]).find(n => n.className.startsWith('message-meta')).className, /\bwarning\b/);

    // Clicking Check again with the row still status: 'sending' stays Handoff not confirmed.
    alertButton(h, 'Check again').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'Unconfirmed disk sending', { status: 'sending', manual: true })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();

    rows = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing');
    assert.equal(rows.length, 1);
    assert.match(rows[0].textContent, /Handoff not confirmed/);
    assert.doesNotMatch(rows[0].textContent, /Sending…/);

    // Once disk history settles to submitted, it transitions cleanly to Handed to Claude Code.
    alertButton(h, 'Check again').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'Unconfirmed disk sending', { status: 'submitted', manual: true })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.match(h.node('timeline').textContent, /Handed to Claude Code/);
    assert.doesNotMatch(h.node('timeline').textContent, /Handoff not confirmed|Sending…/);
  }

  // 2. no_answer (JSON-RPC error without outcome): unsettled status: 'sending' row stays Handoff not confirmed.
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'RPC timeout sending');
    h.node('composer').dispatch('submit');
    await flush();

    const sent = h.requests('panel_send').at(-1);
    const id = sent.message.params.arguments.message_id;
    h.emit({ jsonrpc: '2.0', id: sent.message.id, error: { code: -32000, message: 'Host timeout' } });
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'RPC timeout sending', { status: 'sending', manual: true })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();

    const rows = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing');
    assert.equal(rows.length, 1);
    assert.match(rows[0].textContent, /Handoff not confirmed/);
    assert.doesNotMatch(rows[0].textContent, /Sending…/);
  }

  // 3. in_flight: history returning status: 'sending' keeps Sending… (matching the in-flight alert).
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'Confirmed in flight');
    h.node('composer').dispatch('submit');
    await flush();

    const sent = h.requests('panel_send').at(-1);
    const id = sent.message.params.arguments.message_id;
    h.result(sent, errorResult('Still running.', { delivered: 'unknown', reason: 'in_flight', retry: 'inspect' }));
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'Confirmed in flight', { status: 'sending', manual: true })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();

    const rows = descendants(h.node('timeline')).filter(node => node.className === 'message-row outgoing');
    assert.equal(rows.length, 1);
    assert.match(rows[0].textContent, /Sending…/);
    assert.doesNotMatch(rows[0].textContent, /Handoff not confirmed/);
  }
});

test('R7-1: ownerChanged freeze from bridge_panel displays #connection-error and read-only lock hint in #composer-hint', async () => {
  // 1. Manual refresh() returning a different owner_thread_id displays #connection-error and read-only #composer-hint.
  {
    const h = await live();
    await h.choose('a', []);
    assert.equal(h.node('connection-error').hidden, true);
    assert.match(h.node('composer-hint').textContent, /Enter adds a line/);
    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { owner: 'other-owner' }));
    await flush();
    assert.equal(h.node('connection-error').hidden, false);
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.equal(h.node('send').disabled, true);
    assert.equal(h.node('message').readOnly, true);
    assert.match(h.node('composer-hint').textContent, /Read-only\. Sending is locked to the original Codex chat\./);
  }

  // 2. Quiet 12s poll returning a different owner_thread_id also displays #connection-error and lock hint.
  {
    const h = await live();
    await h.choose('a', []);
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { owner: 'other-owner' }));
    await flush();
    assert.equal(h.node('connection-error').hidden, false);
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.match(h.node('composer-hint').textContent, /Read-only\. Sending is locked to the original Codex chat\./);
  }

  // 3. #catalog-more append returning a different owner_thread_id displays #connection-error without leaving an append error in #list-note.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1' }) });
    await flush();
    for (let i = 1; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
      await flush();
    }
    await h.bootstrap;
    await h.choose('a', []);
    h.node('catalog-more').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { owner: 'other-owner' }));
    await flush();
    assert.equal(h.node('connection-error').hidden, false);
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.doesNotMatch(h.node('list-note').textContent, /Codex context changed/);
    assert.match(h.node('composer-hint').textContent, /Read-only\. Sending is locked to the original Codex chat\./);
  }
});

test('R7-2: applyCatalog append unions continuation warnings and tracks transient append errors separately', async () => {
  // 1. Existing warning survives failed append alongside transient append error; retry clears error on start and unions continuation warning on success.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1', warnings: ['Page 1 warning.'] }) });
    await flush();
    for (let i = 1; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
      await flush();
    }
    await h.bootstrap;
    assert.match(h.node('list-note').textContent, /Page 1 warning\./);

    // First append fails transiently.
    h.node('catalog-more').dispatch('click');
    await flush();
    h.emit({ jsonrpc: '2.0', id: h.requests('bridge_panel').at(-1).message.id, error: { message: 'Temporary append timeout.' } });
    await flush();
    assert.equal(h.node('list-foot').hidden, false);
    assert.match(h.node('list-note').textContent, /Page 1 warning\./);
    assert.match(h.node('list-note').textContent, /Temporary append timeout\./);

    // Retry clears transient append error immediately on start while keeping Page 1 warning.
    h.node('catalog-more').dispatch('click');
    await flush();
    assert.match(h.node('list-note').textContent, /Page 1 warning\./);
    assert.doesNotMatch(h.node('list-note').textContent, /Temporary append timeout\./);

    // Continuation succeeds with its own warning and finishes the scan.
    const extra = { session_id: 'old-extra', title: 'Old Extra', cwd: 'C:/projects/old', live: false, last_activity_at: 100, last_contact_at: null };
    h.result(h.requests('bridge_panel').at(-1), launcher([extra], { cursor: null, warnings: ['Page 7 warning.'] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true);
    assert.equal(h.node('list-foot').hidden, false);
    assert.match(h.node('list-note').textContent, /Page 1 warning\./);
    assert.match(h.node('list-note').textContent, /Page 7 warning\./);
    assert.doesNotMatch(h.node('list-note').textContent, /Temporary append timeout\./);
  }

  // 2. Without prior warnings, a failed append followed by a clean final append hides #list-foot with no stale error.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1' }) });
    await flush();
    for (let i = 1; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
      await flush();
    }
    await h.bootstrap;

    h.node('catalog-more').dispatch('click');
    await flush();
    h.emit({ jsonrpc: '2.0', id: h.requests('bridge_panel').at(-1).message.id, error: { message: 'Transient error.' } });
    await flush();
    assert.match(h.node('list-note').textContent, /Transient error\./);

    h.node('catalog-more').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher([], { cursor: null }));
    await flush();
    assert.equal(h.node('list-foot').hidden, true);
    assert.equal(h.node('list-note').textContent, '');
  }
});

test('R7-3: subsequent _meta-stripped tool-result preserves historyOrder, archived & page-2+ OpenCode chats, and non-Claude provider metadata', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const clLive = { app: 'claude', session_id: 'cl-1', title: 'Claude Live', cwd: 'C:/work/cl', entrypoint: 'cli', live: true, last_contact_at: 3000, last_activity_at: 3000 };
  const clArch = { app: 'claude', session_id: 'cl-arch', title: 'Claude Archived', cwd: 'C:/work/cl', live: false, last_contact_at: 2500, last_activity_at: 2500 };
  const ocP1 = { app: 'opencode', session_id: 'ses_oc1', title: 'OpenCode P1', cwd: 'C:/work/oc1', status: 'idle', live: true, last_contact_at: 2000, last_activity_at: 2000 };
  const ocP2 = { app: 'opencode', session_id: 'ses_oc2', title: 'OpenCode P2', cwd: 'C:/work/oc2', status: 'running', live: true, last_contact_at: 1500, last_activity_at: 1500 };

  const makeFull = (sessions, cursor = null) => ({
    structuredContent: { owner_thread_id: 'codex-owner', application: 'codex', default_app: 'claude', providers: publicDescriptors, sessions: sessions.filter(s => s.live), warnings: [] },
    _meta: { [CATALOG]: { history_order: 'commit', default_app: 'claude', providers: descriptors, sessions, warnings: [], next_cursor: cursor } },
  });

  const h = harness();
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makeFull([clLive, clArch, ocP1], 'p2') });
  await flush();
  h.result(h.requests('bridge_panel').at(-1), makeFull([ocP2], null));
  await flush();
  await h.bootstrap;

  // Open Claude chat with an older-page cursor and verify commit history_order.
  const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
  findRow('claude', 'cl-1').dispatch('click');
  await flush();
  const hist1 = h.requests('panel_history').at(-1);
  assert.equal(hist1.message.params.arguments.history_order, 'commit');
  h.reply(hist1, { app: 'claude', session_id: 'cl-1', messages: [record('m1', 'Recent')], has_more: true, next_cursor: 'older-commit-1', warnings: [] });
  await flush();
  assert.ok(timelineButton(h, 'Load earlier messages'));

  // Host pushes a _meta-stripped tool-result containing only public live page-1 sessions & public providers!
  const panelCallsBefore = h.requests('bridge_panel').length;
  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        owner_thread_id: 'codex-owner',
        application: 'codex',
        default_app: 'claude',
        providers: publicDescriptors,
        sessions: [clLive, ocP1],
        warnings: [],
      },
    },
  });
  await flush();

  // 1. Triggered loadCatalog() instead of wiping via applyCatalog(..., 'poll').
  assert.equal(h.requests('bridge_panel').length, panelCallsBefore + 1, '_meta-stripped tool-result must trigger loadCatalog()');
  // 2. Archived Claude chat and page-2 OpenCode chat are still present and live!
  assert.ok(findRow('claude', 'cl-arch'), 'archived Claude chat must not be wiped');
  const p2Row = findRow('opencode', 'ses_oc2');
  assert.ok(p2Row, 'page-2 OpenCode chat must not be wiped');
  assert.match(p2Row.textContent, /Open · Running/);
  // 3. historyOrder was NOT downgraded from commit (older cursor survived!).
  assert.ok(timelineButton(h, 'Load earlier messages'), 'historyOrder must not downgrade and restart older-page boundary');
  // 4. Non-Claude provider metadata (reason_overrides & handoff_tooltip) survived the _meta-stripped catalogOf!
  p2Row.dispatch('click');
  await flush();
  const ocHistReq = h.requests('panel_history').at(-1);
  assert.equal(ocHistReq.message.params.arguments.history_order, 'commit', 'historyOrder must stay commit after _meta-stripped notification');
  h.reply(ocHistReq, { app: 'opencode', session_id: 'ses_oc2', messages: [], has_more: false, next_cursor: null, warnings: [] });
  await flush();
  type(h, 'Check OpenCode override');
  h.node('composer').dispatch('submit');
  await flush();
  h.result(h.requests('panel_send').at(-1), errorResult('Service down.', { delivered: false, retry: 'after_fix', reason: 'route_unavailable' }));
  await flush();
  assert.match(h.node('alert-text').textContent, /The OpenCode local service is unavailable\./, 'OpenCode reason_overrides must survive _meta-stripped update');
});

test('R7-4: hostNotification applies tool-result during initial-load dead zones and freezes on caller_changed error notifications', async () => {
  // 1. Dead zone after waitForInitialPanel 250ms timeout while fallback bridge_panel RPC is in-flight.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    for (const timer of [...h.timers.values()]) if (timer.ms === 250) timer.callback();
    await flush();
    const fallbackReq = h.requests('bridge_panel').at(-1);
    assert.ok(fallbackReq, 'fallback bridge_panel RPC must be in-flight after 250ms timeout');

    // tool-result arrives while fallback bridge_panel is still in-flight!
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions) });
    await flush();
    assert.equal(h.node('chat-count').textContent, '3 / 4', 'tool-result during dead zone must apply immediately');
    assert.equal(h.node('connection-label').textContent, 'Desktop connected');

    // Stale fallback RPC rejects later -> ignored because catalogGeneration incremented!
    h.emit({ jsonrpc: '2.0', id: fallbackReq.message.id, error: { message: 'Stale fallback error.' } });
    await flush();
    await h.bootstrap;
    assert.equal(h.node('connection-error').hidden, true, 'stale fallback error must not overwrite live panel');
    assert.equal(h.node('chat-count').textContent, '3 / 4');
  }

  // 2. Dead zone after initial refresh() threw an error (initialLoad never reached true): subsequent tool-result recovers cleanly.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    for (const timer of [...h.timers.values()]) if (timer.ms === 250) timer.callback();
    await flush();
    h.emit({ jsonrpc: '2.0', id: h.requests('bridge_panel').at(-1).message.id, error: { message: 'Initial load failed.' } });
    await flush();
    await h.bootstrap;
    assert.match(h.node('connection-error').textContent, /Initial load failed\./);

    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions) });
    await flush();
    assert.equal(h.node('connection-error').hidden, true);
    assert.equal(h.node('chat-count').textContent, '3 / 4');
  }

  // 3. Dead zone during multi-page initial catalog load: newer same-owner tool-result supersedes stale continuation.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c2' }) });
    await flush();
    const page2Req = h.requests('bridge_panel').at(-1);
    assert.equal(page2Req.message.params.arguments.cursor, 'c2');

    const updated = panel.sessions.map(s => s.session_id === 'a' ? { ...s, title: 'Updated Live Title' } : s);
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(updated) });
    await flush();
    assert.match(h.node('chat-list').textContent, /Updated Live Title/);

    h.result(page2Req, launcher(panel.sessions));
    await flush();
    await h.bootstrap;
    assert.match(h.node('chat-list').textContent, /Updated Live Title/, 'stale page-2 continuation must not overwrite newer notification');
  }

  // 4. caller_changed error notification freezes panel, saves drafts, displays ownerChangedMessage, and ignores post-freeze notifications.
  {
    const values = new Map(), storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
    const h = await live(harness('', { storage }));
    await h.choose('a', []);
    type(h, 'Preserve me');
    h.emit({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: errorResult('Raw backend caller mismatch.', { delivered: false, reason: 'caller_changed', retry: 'after_fix' }),
    });
    await flush();
    assert.equal(h.node('connection-error').hidden, false);
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.doesNotMatch(h.node('connection-error').textContent, /Raw backend caller mismatch/);
    assert.equal(h.node('send').disabled, true);
    assert.equal(h.node('message').readOnly, true);
    assert.match(h.node('composer-hint').textContent, /Read-only\. Sending is locked to the original Codex chat\./);
    assert.deepEqual(JSON.parse(values.get('bridge:frozen-drafts:codex-owner')).drafts, [['claude\0a', 'Preserve me']]);

    // Subsequent error notification after freeze must NOT clobber #connection-error!
    h.emit({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { isError: true, content: [{ type: 'text', text: 'Late unrelated failure.' }] },
    });
    await flush();
    assert.match(h.node('connection-error').textContent, /The Codex context changed\./);
    assert.doesNotMatch(h.node('connection-error').textContent, /Late unrelated failure/);
  }
});

test('R7-5: saveFrozenDrafts skips null owner & empty state, merges with sibling panels by chatKey, and settleFrozenSend removes empty storage key', async () => {
  const makeStorage = initial => {
    const values = new Map(initial ?? []);
    const removed = [];
    return {
      values,
      removed,
      storage: {
        getItem: k => values.get(k) ?? null,
        setItem: (k, v) => values.set(k, v),
        removeItem: k => { removed.push(k); values.delete(k); },
      },
    };
  };

  // 1. Freeze before state.owner is set never writes 'bridge:frozen-drafts:null'.
  {
    const store = makeStorage();
    const h = harness('', { storage: store.storage });
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: errorResult('Changed before owner.', { delivered: false, reason: 'caller_changed', retry: 'after_fix' }),
    });
    await flush();
    await h.bootstrap;
    assert.equal(store.values.has('bridge:frozen-drafts:null'), false, 'must never write bridge:frozen-drafts:null');
    assert.equal(store.values.size, 0);
  }

  // 2. Freezing an empty panel does NOT clobber an existing sibling panel snapshot in sessionStorage.
  {
    const siblingSnapshot = JSON.stringify({
      drafts: [['claude\0b', 'Sibling B draft']],
      pending: [['claude\0b', { id: 'sib-1', message: 'Sibling pending', phase: 'sending' }]],
    });
    const store = makeStorage();
    const h = await live(harness('', { storage: store.storage }));
    // Sibling panel freezes and writes its snapshot after h already opened.
    store.storage.setItem('bridge:frozen-drafts:codex-owner', siblingSnapshot);
    // Now h (with empty local drafts & pending) freezes.
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    assert.equal(store.values.get('bridge:frozen-drafts:codex-owner'), siblingSnapshot, 'empty freeze must not clobber sibling snapshot');
  }

  // 3. Freezing with local draft merges with sibling snapshot by normalized chatKey (local wins matching key, sibling unrelated keys preserved).
  {
    const store = makeStorage();
    const h = await live(harness('', { storage: store.storage }));
    await h.choose('a', []);
    type(h, 'Local A newer');
    store.storage.setItem('bridge:frozen-drafts:codex-owner', JSON.stringify({
      drafts: [['a', 'Legacy unprefixed A'], ['opencode\0oc-sib', 'Sibling OC draft']],
      pending: [['claude\0b', { id: 'sib-p', message: 'Sibling pending', phase: 'sending' }]],
    }));
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    const merged = JSON.parse(store.values.get('bridge:frozen-drafts:codex-owner'));
    assert.deepEqual(new Map(merged.drafts), new Map([['claude\0a', 'Local A newer'], ['opencode\0oc-sib', 'Sibling OC draft']]));
    assert.deepEqual(merged.pending, [['claude\0b', { id: 'sib-p', message: 'Sibling pending', phase: 'sending' }]]);
  }

  // 4. settleFrozenSend removes the storage key when both drafts and pending become empty.
  {
    const store = makeStorage();
    const h = await live(harness('', { storage: store.storage }));
    await h.choose('a', []);
    type(h, 'Only send');
    h.node('composer').dispatch('submit');
    await flush();
    const send = h.requests('panel_send').at(-1);
    const id = send.message.params.arguments.message_id;
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    assert.equal(store.values.has('bridge:frozen-drafts:codex-owner'), true);
    h.reply(send, { delivery: delivery(id, 'Only send', { manual: true }), manual: true, notice_status: 'submitted' });
    await flush();
    assert.equal(store.values.has('bridge:frozen-drafts:codex-owner'), false, 'settleFrozenSend must remove empty storage entry');
    assert.ok(store.removed.includes('bridge:frozen-drafts:codex-owner'));
  }
});

test('R7-6: ui/initialize rejects empty event.origin string while accepting opaque "null" and valid origins', async () => {
  // 1. Empty string origin is ignored; valid origin afterward succeeds.
  {
    const h = harness();
    const init = h.outgoing[0];
    h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } }, { origin: '' });
    await flush();
    assert.equal(h.outgoing.some(e => e.message.method === 'ui/notifications/initialized'), false, 'empty origin must not latch hostOrigin');
    assert.equal(h.node('refresh').disabled, true);

    h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } }, { origin: 'https://desktop.example' });
    await flush();
    assert.equal(h.outgoing.some(e => e.message.method === 'ui/notifications/initialized'), true);
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher() });
    await flush();
    await h.bootstrap;
    assert.equal(h.node('chat-count').textContent, '3 / 4');
  }

  // 2. Sandboxed iframe opaque origin string "null" remains accepted.
  {
    const h = harness();
    const init = h.outgoing[0];
    h.emit({ jsonrpc: '2.0', id: init.message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } }, { origin: 'null' });
    await flush();
    assert.equal(h.outgoing.some(e => e.message.method === 'ui/notifications/initialized'), true);
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher() }, { origin: 'null' });
    await flush();
    await h.bootstrap;
    assert.equal(h.node('chat-count').textContent, '3 / 4');
  }
});

test('R7-7: loadOlder computes prepend scroll delta immediately before DOM replace so mid-flight messages do not cause a scroll jump', async () => {
  const h = await live();
  const initial = [record('m1', 'First', { created_at: 1000 }), record('m2', 'Second', { created_at: 2000 })];
  await h.choose('a', initial, { has_more: true, next_cursor: 'older-1' });
  const pane = h.node('timeline');
  pane.scrollTop = 40;
  const preAwaitHeight = pane.scrollHeight;

  // Start loadOlder() and leave its RPC pending.
  timelineButton(h, 'Load earlier messages').dispatch('click');
  await flush();
  const olderReq = h.requests('panel_history').at(-1);
  assert.equal(olderReq.message.params.arguments.cursor, 'older-1');

  // While loadOlder() is in-flight, a background poll appends 2 newer messages at the bottom!
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();
  const pollHist = h.requests('panel_history').at(-1);
  assert.equal(pollHist.message.params.arguments.cursor, undefined);
  h.reply(pollHist, {
    session_id: 'a',
    messages: [...initial, record('m3', 'Third', { created_at: 3000 }), record('m4', 'Fourth', { created_at: 4000 })],
    has_more: true,
    next_cursor: 'older-1',
    warnings: [],
  });
  await flush();

  const beforePrependHeight = pane.scrollHeight;
  assert.ok(beforePrependHeight > preAwaitHeight, 'mid-flight messages must have grown scrollHeight');
  assert.equal(pane.scrollTop, 40, 'mid-flight background refresh must preserve reading scrollTop');

  // Now older page arrives with 1 earlier message.
  h.reply(olderReq, { session_id: 'a', messages: [record('m0', 'Zero', { created_at: 500 })], has_more: false, next_cursor: null, warnings: [] });
  await flush();

  const expectedDelta = pane.scrollHeight - beforePrependHeight;
  assert.equal(pane.scrollTop, 40 + expectedDelta, 'scrollTop must shift only by the prepended height delta, not mid-flight growth');
  assert.notEqual(pane.scrollTop, 40 + (pane.scrollHeight - preAwaitHeight));
});

test('R7-8: theme switching clears stale --color-* inline vars, removes null/empty vars, and blocks --fallback-* overrides', async () => {
  const h = harness();
  const style = h.document.documentElement.style;
  h.emit({
    jsonrpc: '2.0',
    id: h.outgoing[0].message.id,
    result: {
      protocolVersion: '2026-01-26',
      hostContext: {
        theme: 'dark',
        styles: {
          variables: {
            '--color-background-primary': '#181818',
            '--color-text-primary': '#ffffff',
            '--font-sans': 'Host Sans',
            '--fallback-background-primary': '#ff00ff',
          },
        },
      },
    },
  });
  await flush();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher() });
  await flush();
  await h.bootstrap;

  assert.equal(style.getPropertyValue('--fallback-background-primary'), '', '--fallback-* overrides must be blocked');
  assert.equal(style.getPropertyValue('--color-background-primary'), '#181818');
  assert.equal(style.getPropertyValue('--color-text-primary'), '#ffffff');
  assert.equal(style.getPropertyValue('--font-sans'), 'Host Sans');

  // Switch theme dark -> light supplying only --color-background-secondary: stale dark --color-* vars are cleared, --font-sans stays.
  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'light', styles: { variables: { '--color-background-secondary': '#eeeeee', '--fallback-text-primary': '#00ff00' } } },
  });
  await flush();
  assert.equal(h.document.documentElement.dataset.theme, 'light');
  assert.equal(style.getPropertyValue('--color-background-primary'), '', 'stale dark --color-background-primary must be cleared');
  assert.equal(style.getPropertyValue('--color-text-primary'), '', 'stale dark --color-text-primary must be cleared');
  assert.equal(style.getPropertyValue('--color-background-secondary'), '#eeeeee');
  assert.equal(style.getPropertyValue('--font-sans'), 'Host Sans');
  assert.equal(style.getPropertyValue('--fallback-text-primary'), '', '--fallback-* overrides must remain blocked');

  // Explicit null and empty string remove applied custom properties.
  h.emit({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { styles: { variables: { '--font-sans': null, '--color-background-secondary': '' } } },
  });
  await flush();
  assert.equal(style.getPropertyValue('--font-sans'), '');
  assert.equal(style.getPropertyValue('--color-background-secondary'), '');
});

test('R7-9: narrow <= 620px viewport moves keyboard focus to #back (or #message) on select() and restores row or #search on #back click', async () => {
  const narrow = harness('', { matchMedia: query => ({ matches: query === '(max-width: 620px)' }) });
  const h = await live(narrow);

  // Selecting a chat in narrow viewport focuses #back instead of the now-hidden sidebar row.
  await h.choose('a', []);
  assert.equal(h.document.activeElement, h.node('back'));

  // Clicking #back returns focus to the previously selected chat row in #chat-list.
  h.node('back').dispatch('click');
  await flush();
  const rowA = h.node('chat-list').children.find(n => n.dataset.sessionId === 'a');
  assert.equal(h.document.activeElement, rowA);

  // When the previously selected chat is filtered out of #chat-list, #back falls back to #search.
  await h.choose('a', []);
  h.node('search').value = 'nonexistent-query-xyz';
  h.node('search').dispatch('input');
  h.node('back').dispatch('click');
  await flush();
  assert.equal(h.document.activeElement, h.node('search'));

  // If #back is hidden/disabled, select() falls back to enabled #message.
  h.node('search').value = '';
  h.node('search').dispatch('input');
  h.node('back').hidden = true;
  await h.choose('b', []);
  assert.equal(h.document.activeElement, h.node('message'));
});

test('R7-10: state.ready false -> true transition re-renders timeline so disabled timeline buttons become enabled', async () => {
  const storage = {
    getItem: () => JSON.stringify({ drafts: [['claude\0c', 'Archived draft']], pending: [] }),
    setItem() {},
    removeItem() {},
  };
  const h = harness('', { storage });
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();

  // Page 1 arrives with cursor 'c2' so acceptLauncher restores chat 'c' (live: false) while catalogPages awaits page 2 (state.ready === false!).
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c2' }) });
  await flush();
  const page2Req = h.requests('bridge_panel').at(-1);
  assert.equal(page2Req.message.params.arguments.cursor, 'c2');

  // Re-render list via search input so restored chat 'c' is clickable while state.ready is still false.
  h.node('search').value = '';
  h.node('search').dispatch('input');
  const rowC = h.node('chat-list').children.find(n => n.dataset.sessionId === 'c');
  assert.ok(rowC, 'restored chat c must be listed while initial catalog pages are still loading');
  rowC.dispatch('click');
  await flush();
  h.reply(h.requests('panel_history').at(-1), {
    session_id: 'c',
    messages: [record('n1', 'Sent earlier', { manual: true, notice_status: 'failed', notice_retryable: true })],
    has_more: true,
    next_cursor: 'older-c',
    warnings: [],
  });
  await flush();

  // While state.ready === false, timeline action buttons must be disabled.
  assert.equal(timelineButton(h, 'Load earlier messages').disabled, true);
  assert.equal(timelineButton(h, 'Post the copy again').disabled, true);

  // Page 2 finishes -> state.ready flips false -> true while chat c remains live: false (liveChanged === false!).
  h.result(page2Req, launcher([], { cursor: null }));
  await flush();

  // Timeline MUST have re-rendered immediately from applyCatalog (before refresh()'s follow-up panel_history resolves)!
  assert.equal(timelineButton(h, 'Load earlier messages').disabled, false, 'Load earlier messages must enable when state.ready flips false -> true');
  assert.equal(timelineButton(h, 'Post the copy again').disabled, false, 'Post the copy again must enable when state.ready flips false -> true');

  // Settle refresh()'s post-catalog panel_history call so bootstrap finishes cleanly.
  const followUpHist = h.requests('panel_history').at(-1);
  if (followUpHist) {
    h.reply(followUpHist, {
      session_id: 'c',
      messages: [record('n1', 'Sent earlier', { manual: true, notice_status: 'failed', notice_retryable: true })],
      has_more: true,
      next_cursor: 'older-c',
      warnings: [],
    });
    await flush();
  }
  await h.bootstrap;
  assert.equal(timelineButton(h, 'Load earlier messages').disabled, false);
  assert.equal(timelineButton(h, 'Post the copy again').disabled, false);
});

test('C9-P2-2: _meta-stripped tool-result does not cancel active catalogLoading, preserves catalogCursor via quiet reload, and guards against reload loops', async () => {
  const strippedNotification = () => ({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        ...panel,
        sessions: panel.sessions.filter(chat => chat.live),
      },
    },
  });

  // 1. Active catalogLoading (#catalog-more append) is NOT canceled by a _meta-stripped notification, and no competing RPC is sent.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1' }) });
    await flush();
    for (let i = 1; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
      await flush();
    }
    await h.bootstrap;

    h.node('catalog-more').dispatch('click');
    await flush();
    const appendReq = h.requests('bridge_panel').at(-1);
    assert.equal(appendReq.message.params.arguments.cursor, 'c6');
    const callsDuringAppend = h.requests('bridge_panel').length;

    // Host emits a _meta-stripped tool-result while append is still in-flight.
    h.emit(strippedNotification());
    await flush();
    assert.equal(h.requests('bridge_panel').length, callsDuringAppend, 'stripped notification must not cancel active append or issue a competing RPC');

    // Original append completes cleanly across its 5-page batch and adds its archived row while advancing cursor to 'c11'.
    const extra = { session_id: 'old-p7', title: 'Page 7 Archive', cwd: 'C:/projects/p7', live: false, last_activity_at: 100, last_contact_at: null };
    h.result(appendReq, launcher([extra], { cursor: 'c7' }));
    await flush();
    for (let i = 7; i <= 10; i++) {
      h.result(h.requests('bridge_panel').at(-1), launcher([], { cursor: `c${i + 1}` }));
      await flush();
    }
    h.node('tab-all').dispatch('click');
    assert.ok(h.node('chat-list').children.some(n => n.dataset.sessionId === 'old-p7'), 'in-flight append result must still apply');

    // 2. Post-startup stripped notification triggers ONE quiet reload (page 1 only, cursor NOT rewound from 'c11'), and echoed stripped notifications do not loop!
    const callsBeforeReload = h.requests('bridge_panel').length;
    h.emit(strippedNotification());
    await flush();
    assert.equal(h.requests('bridge_panel').length, callsBeforeReload + 1, 'post-startup stripped notification triggers one reload');
    const reloadReq = h.requests('bridge_panel').at(-1);
    assert.deepEqual(reloadReq.message.params.arguments, {});

    // Reply with full page 1 (which itself reports cursor: 'c1'). Because reload was quiet, state.catalogCursor stays 'c11' (not rewound to 'c1' or 'c6')!
    h.result(reloadReq, launcher(panel.sessions, { cursor: 'c1' }));
    await flush();
    assert.equal(h.requests('bridge_panel').length, callsBeforeReload + 1, 'quiet reload must not fetch pages 2..6');

    // Immediate echoed _meta-stripped notifications after reload settles must NOT trigger an infinite reload loop!
    h.emit(strippedNotification());
    h.emit(strippedNotification());
    await flush();
    assert.equal(h.requests('bridge_panel').length, callsBeforeReload + 1, 'echoed stripped notifications must not cause a reload loop');

    // Clicking #catalog-more proves state.catalogCursor remained 'c11' (not rewound!).
    h.node('catalog-more').dispatch('click');
    await flush();
    assert.equal(h.requests('bridge_panel').at(-1).message.params.arguments.cursor, 'c11', 'quiet reload must preserve state.catalogCursor');
  }

  // 3. When the bridge_panel RPC itself strips _meta, future stripped notifications never re-trigger loadCatalog even after cooldown elapses.
  {
    let clock = 10_000;
    const h = await live(harness('', { now: clock }));
    const callsBefore = h.requests('bridge_panel').length;
    h.emit(strippedNotification());
    await flush();
    assert.equal(h.requests('bridge_panel').length, callsBefore + 1);
    // RPC responds WITHOUT _meta.
    h.reply(h.requests('bridge_panel').at(-1), { ...panel, sessions: panel.sessions.filter(chat => chat.live) });
    await flush();
    // Archived chat 'c' is preserved (C9-P2-5) and subsequent stripped notifications do not loop!
    assert.ok(h.node('chat-list').children.some(n => n.dataset.sessionId === 'c'));
    h.emit(strippedNotification());
    await flush();
    assert.equal(h.requests('bridge_panel').length, callsBefore + 1, 'permanently _meta-stripped RPC must not loop on subsequent notifications');
  }
});

test('C9-P2-3: switching historyOrder in catalogOf reloads selected chat history when panel is active', async () => {
  // 1. Active panel with a selected chat: tool-result switches history_order -> 'commit', restarting boundary and quietly reloading panel_history.
  {
    const h = await live();
    await h.choose('a', [record('m1', 'Recent')], { has_more: true, next_cursor: 'civil-older' });
    assert.ok(timelineButton(h, 'Load earlier messages'));
    const histCallsBefore = h.requests('panel_history').length;

    const commitCatalog = launcher();
    commitCatalog._meta[CATALOG].history_order = 'commit';
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: commitCatalog });
    await flush();

    assert.equal(h.requests('panel_history').length, histCallsBefore + 1, 'historyOrder switch must reload selected chat history');
    const reload = h.requests('panel_history').at(-1);
    assert.equal(reload.message.params.arguments.session_id, 'a');
    assert.equal(reload.message.params.arguments.history_order, 'commit');
    assert.equal(reload.message.params.arguments.cursor, undefined);

    h.reply(reload, { session_id: 'a', messages: [record('m1', 'Recent')], has_more: true, next_cursor: 'commit-older', warnings: [] });
    await flush();
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'commit-older');
  }

  // 2. No selected chat: switching historyOrder does not issue panel_history.
  {
    const h = await live();
    const commitCatalog = launcher();
    commitCatalog._meta[CATALOG].history_order = 'commit';
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: commitCatalog });
    await flush();
    assert.equal(h.requests('panel_history').length, 0);
  }
});

test('C9-P2-4: 12s quiet poll preserves continuation warnings (pages 2+ / append) while updating page-1 warnings', async () => {
  const h = harness();
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'c1', warnings: ['Page 1 warning.'] }) });
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: 'c2', warnings: ['Page 2 warning.'] }));
  await flush();
  for (let i = 2; i <= 5; i++) {
    h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: `c${i + 1}` }));
    await flush();
  }
  await h.bootstrap;
  assert.match(h.node('list-note').textContent, /Page 1 warning\./);
  assert.match(h.node('list-note').textContent, /Page 2 warning\./);

  // Append page 7..11 batch with page-7 warning and remaining cursor 'c11'.
  const extra = { session_id: 'old-p7', title: 'Old P7', cwd: 'C:/projects/p7', live: false, last_activity_at: 100, last_contact_at: null };
  h.node('catalog-more').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher([extra], { cursor: 'c7', warnings: ['Page 7 warning.'] }));
  await flush();
  for (let i = 7; i <= 10; i++) {
    h.result(h.requests('bridge_panel').at(-1), launcher([], { cursor: `c${i + 1}` }));
    await flush();
  }
  assert.match(h.node('list-note').textContent, /Page 1 warning\./);
  assert.match(h.node('list-note').textContent, /Page 2 warning\./);
  assert.match(h.node('list-note').textContent, /Page 7 warning\./);

  // 12s quiet poll returns clean page 1 (warnings: []) with cursor: 'c1' -> page-1 warning clears, continuation warnings SURVIVE!
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: 'c1', warnings: [] }));
  await flush();
  assert.doesNotMatch(h.node('list-note').textContent, /Page 1 warning\./);
  assert.match(h.node('list-note').textContent, /Page 2 warning\./, 'quiet poll must preserve page-2 continuation warning');
  assert.match(h.node('list-note').textContent, /Page 7 warning\./, 'quiet poll must preserve append continuation warning');

  // Finish append (cursor -> null); next partial poll still preserves continuation warnings while page 2+ rows stay active.
  h.node('catalog-more').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher([], { cursor: null, warnings: [] }));
  await flush();
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: 'c1', warnings: [] }));
  await flush();
  assert.match(h.node('list-note').textContent, /Page 2 warning\./);
  assert.match(h.node('list-note').textContent, /Page 7 warning\./);

  // Once a poll returns a complete page 1 (full: true, cursor: null) with no active catalogCursor, stale continuation warnings clear.
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher(panel.sessions, { cursor: null, warnings: [] }));
  await flush();
  assert.equal(h.node('list-foot').hidden, true);
  assert.equal(h.node('list-note').textContent, '');
});

test('C9-P2-5: _meta-stripped bridge_panel RPC responses never drop previously visible archived chats', async () => {
  const h = await live();
  assert.ok(h.node('chat-list').children.some(n => n.dataset.sessionId === 'c'), 'archived chat c must be visible initially');

  // 1. Quiet 12s poll returns a _meta-stripped response containing only live sessions.
  h.intervals[0]();
  await flush();
  h.reply(h.requests('bridge_panel').at(-1), { ...panel, sessions: panel.sessions.filter(chat => chat.live) });
  await flush();
  assert.ok(h.node('chat-list').children.some(n => n.dataset.sessionId === 'c'), 'quiet poll with stripped _meta must keep archived chat c');

  // 2. Manual refresh (replace mode) returns a _meta-stripped response containing only live sessions.
  h.node('refresh').dispatch('click');
  await flush();
  h.reply(h.requests('bridge_panel').at(-1), { ...panel, sessions: panel.sessions.filter(chat => chat.live) });
  await flush();
  assert.ok(h.node('chat-list').children.some(n => n.dataset.sessionId === 'c'), 'manual refresh with stripped _meta must keep archived chat c');
});

test('C9-P1-2: confirmed and aged-out outbox receipts never jump to the bottom of the timeline, while unsettled receipts still overlay when paged back in', async () => {
  // 1. Settled outbox entry (status + notice_status submitted) is pruned on confirmation and never jumps to the bottom when aged off page 1.
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'First sent');
    h.node('composer').dispatch('submit');
    await flush();
    const send = h.requests('panel_send').at(-1);
    const id = send.message.params.arguments.message_id;
    h.reply(send, {
      delivery: delivery(id, 'First sent', { manual: true, created_at: 1000 }),
      manual: true,
      notice_status: 'submitted',
      outcome: { delivered: true, reason: 'submitted', retry: 'no' },
      notice_outcome: { delivered: true, reason: 'submitted', retry: 'no' },
    });
    await flush();
    // Server confirms both status and notice_status as submitted.
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'First sent', { manual: true, created_at: 1000, notice_status: 'submitted' })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['First sent']);

    // Later poll slides past First sent (now behind has_more: true).
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m2', 'Newer 2', { created_at: 2000 }), record('m3', 'Newer 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-1',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Newer 2', 'Newer 3'], 'aged-out settled outbox row must not jump to the bottom');
  }

  // 2. Confirmed receipt retained in outbox (e.g. notice_note: settlement_failed) does NOT jump to the bottom when aged off page 1,
  //    yet restores its overlay in place when paged back via Load earlier messages.
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'Unrecorded copy');
    h.node('composer').dispatch('submit');
    await flush();
    const send = h.requests('panel_send').at(-1);
    const id = send.message.params.arguments.message_id;
    h.reply(send, {
      delivery: delivery(id, 'Unrecorded copy', { manual: true, created_at: 1000 }),
      manual: true,
      notice_status: 'submitted',
      outcome: { delivered: true, reason: 'submitted', retry: 'no' },
      notice_outcome: { delivered: true, reason: 'settlement_failed', retry: 'no' },
    });
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'Unrecorded copy', { manual: true, created_at: 1000, notice_status: 'pending' })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.match(h.node('timeline').textContent, /bridge could not record that/);

    // Poll jumps ahead to newer page -> confirmed row must NOT append to bottom.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m2', 'Newer 2', { created_at: 2000 }), record('m3', 'Newer 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-page',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Newer 2', 'Newer 3']);

    // Load earlier messages restores it at the top with its retained settlement_failed note intact!
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(id, 'Unrecorded copy', { manual: true, created_at: 1000, notice_status: 'pending' })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Unrecorded copy', 'Newer 2', 'Newer 3']);
    assert.match(h.node('timeline').textContent, /bridge could not record that/);
  }

  // 3. Unconfirmed outbox row older than cache.rows[0] while hasMore is true does NOT jump to bottom,
  //    while a newer unconfirmed outbox row still renders immediately at the bottom.
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'Old unconfirmed');
    h.node('composer').dispatch('submit');
    await flush();
    const oldSend = h.requests('panel_send').at(-1);
    h.reply(oldSend, {
      delivery: delivery(oldSend.message.params.arguments.message_id, 'Old unconfirmed', { manual: true, created_at: 1000 }),
      manual: true,
      notice_status: 'submitted',
    });
    await flush();
    // Follow-up history already jumped ahead past timestamp 1000 with has_more: true (never saw Old unconfirmed).
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m2', 'Recent 2', { created_at: 2000 }), record('m3', 'Recent 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-1',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Recent 2', 'Recent 3'], 'unconfirmed row older than oldest shown row behind hasMore must not append');

    // A newer unconfirmed send (created_at >= cache.rows[0].created_at) DOES append immediately before history catches up.
    type(h, 'Fresh unconfirmed');
    h.node('composer').dispatch('submit');
    await flush();
    const freshSend = h.requests('panel_send').at(-1);
    h.reply(freshSend, {
      delivery: delivery(freshSend.message.params.arguments.message_id, 'Fresh unconfirmed', { manual: true, created_at: 4000 }),
      manual: true,
      notice_status: 'submitted',
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Recent 2', 'Recent 3', 'Fresh unconfirmed']);
  }
});

test('C9-P1-3: quiet polling caps unbounded history growth, advances cursor, prunes stale nodes while reusing overlapping nodes, and honors reading scroll/expanded state up to ceiling', async () => {
  const poll = async (h, page) => {
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    h.reply(h.requests('panel_history').at(-1), { session_id: 'a', warnings: [], ...page });
    await flush();
  };

  // 1. Near bottom & !expanded: sliding quiet poll trims older rows, reuses overlapping DOM nodes, evicts trimmed node, and advances cursor!
  {
    const h = await live();
    await h.choose('a', [
      record('m1', 'One', { created_at: 1000 }),
      record('m2', 'Two', { created_at: 2000 }),
      record('m3', 'Three', { created_at: 3000 }),
    ], { has_more: true, next_cursor: 'c1' });
    const [b1, b2, b3] = bubbles(h);

    await poll(h, {
      messages: [
        record('m2', 'Two', { created_at: 2000 }),
        record('m3', 'Three', { created_at: 3000 }),
        record('m4', 'Four', { created_at: 4000 }),
      ],
      has_more: true,
      next_cursor: 'c2',
    });
    const after = bubbles(h);
    assert.deepEqual(after.map(n => n.textContent), ['Two', 'Three', 'Four'], 'quiet poll near bottom must trim dropped rows instead of growing unboundedly');
    assert.equal(after[0], b2, 'overlapping row Two must reuse its DOM node');
    assert.equal(after[1], b3, 'overlapping row Three must reuse its DOM node');

    // Load earlier messages must use the advanced cursor 'c2', and reloaded One must be a fresh DOM node (proving stale node was pruned).
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    const olderReq = h.requests('panel_history').at(-1);
    assert.equal(olderReq.message.params.arguments.cursor, 'c2');
    h.reply(olderReq, { session_id: 'a', messages: [record('m1', 'One', { created_at: 1000 })], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['One', 'Two', 'Three', 'Four']);
    assert.notEqual(bubbles(h)[0], b1, 'trimmed row node must have been removed from cache.nodes');
  }

  // 2. Scrolled up while !expanded: quiet poll below hard ceiling preserves reading rows; once back near bottom, next quiet poll trims cleanly.
  {
    const h = await live();
    const initial = Array.from({ length: 6 }, (_, i) => record(`m${i + 1}`, `Msg ${i + 1}`, { created_at: (i + 1) * 1000 }));
    await h.choose('a', initial, { has_more: true, next_cursor: 'c1' });
    const pane = h.node('timeline');
    pane.scrollTop = 10; // Scrolled up away from bottom.

    await poll(h, {
      messages: Array.from({ length: 6 }, (_, i) => record(`m${i + 3}`, `Msg ${i + 3}`, { created_at: (i + 3) * 1000 })),
      has_more: true,
      next_cursor: 'c2',
    });
    assert.equal(bubbles(h).length, 8, 'scrolled-up reader below ceiling keeps earlier rows');
    assert.equal(pane.scrollTop, 10, 'reading scroll position stays intact');

    // Scroll back near bottom -> next quiet poll trims to the newest page and advances cursor.
    pane.scrollTop = pane.scrollHeight;
    await poll(h, {
      messages: Array.from({ length: 6 }, (_, i) => record(`m${i + 5}`, `Msg ${i + 5}`, { created_at: (i + 5) * 1000 })),
      has_more: true,
      next_cursor: 'c3',
    });
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Msg 5', 'Msg 6', 'Msg 7', 'Msg 8', 'Msg 9', 'Msg 10']);
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'c3');
  }

  // 3. Hard ceiling (> 500 rows): even after Load earlier (expanded === true), exceeding 500 rows trims back to newest page and advances cursor.
  {
    const h = await live();
    const mkRange = (start, count) => Array.from({ length: count }, (_, i) => record(`r${start + i}`, `Row ${start + i}`, { created_at: (start + i) * 1000 }));
    await h.choose('a', mkRange(401, 100), { has_more: true, next_cursor: 'p4' });
    for (let step = 4; step >= 1; step--) {
      timelineButton(h, 'Load earlier messages').dispatch('click');
      await flush();
      h.reply(h.requests('panel_history').at(-1), {
        session_id: 'a',
        messages: mkRange((step - 1) * 100 + 1, 100),
        has_more: step > 1,
        next_cursor: step > 1 ? `p${step - 1}` : null,
        warnings: [],
      });
      await flush();
    }
    assert.equal(bubbles(h).length, 500);

    // Sliding poll adds 5 newer rows (merged = 505 > 500 hard ceiling) -> trims back to 100-row newest page!
    await poll(h, { messages: mkRange(406, 100), has_more: true, next_cursor: 'p5_trimmed' });
    assert.equal(bubbles(h).length, 100, 'exceeding 500-row ceiling must trim back to newest page');
    assert.equal(bubbles(h)[0].textContent, 'Row 406');
    assert.equal(bubbles(h).at(-1).textContent, 'Row 505');
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'p5_trimmed');
  }
});

test('C9-P2-1: freezeOwner clears poll interval and cancels non-keepOnStop RPCs, and failed/frozen startup never starts poll interval', async () => {
  // 1. Live panel freezes on owner change while both a non-keepOnStop RPC (bridge_panel) and a keepOnStop RPC (panel_send) are in-flight.
  {
    const values = new Map(), storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
    const h = await live(harness('', { storage }));
    assert.equal(h.intervals.length, 1);
    assert.deepEqual(h.cleared, []);
    await h.choose('a', []);
    type(h, 'In-flight send');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;

    // Also start a manual refresh (non-keepOnStop bridge_panel RPC).
    h.node('refresh').dispatch('click');
    await flush();
    const refreshReq = h.requests('bridge_panel').at(-1);
    assert.ok(h.timers.size >= 2, 'both panel_send and bridge_panel must hold pending timers');

    // Trigger owner change -> freezeOwner() clears poll interval, cancels bridge_panel, clears ALL timers, keeps panel_send settlement alive!
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    assert.deepEqual(h.cleared, [1], 'freezeOwner must clear the 12s poll interval');
    assert.equal(h.timers.size, 0, 'freezeOwner must clear all rpcPending timeout timers');
    assert.equal(h.node('connection-label').textContent, 'Disconnected');

    // Late reply to the cancelled bridge_panel RPC is ignored cleanly.
    h.result(refreshReq, launcher(panel.sessions));
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Disconnected');

    // Late reply to the keepOnStop panel_send still settles the frozen snapshot cleanly!
    h.reply(sendReq, { delivery: delivery(sendId, 'In-flight send', { manual: true }), manual: true, notice_status: 'submitted' });
    await flush();
    assert.equal(values.has('bridge:frozen-drafts:codex-owner'), false, 'keepOnStop panel_send must still settle frozen snapshot');
  }

  // 2. Failed ui/initialize never starts the 12s poll interval (hostOrigin is null).
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, error: { code: -32000, message: 'Init failed.' } });
    await flush();
    await h.bootstrap;
    assert.equal(h.intervals.length, 0, 'failed ui/initialize must not start poll interval');
  }

  // 3. Owner change before bootstrap completes cancels pending continuation RPC and never starts the 12s poll interval.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26' } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { cursor: 'p2' }) });
    await flush();
    assert.ok(h.timers.size >= 1, 'continuation bridge_panel RPC timer must be active');
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    await h.bootstrap;
    assert.equal(h.timers.size, 0, 'freezeOwner during bootstrap must clear pending continuation RPC timer');
    assert.equal(h.intervals.length, 0, 'frozen bootstrap must not start poll interval');
    assert.equal(h.node('connection-label').textContent, 'Disconnected');
  }
});

test('C9-P2-3: initial catalog error clears Connecting… label and evicted chat loadHistory never resurrects via cache.again', async () => {
  // 1. Initial catalog failure after ui/initialize succeeds transitions #connection-label from Connecting… to Not connected,
  //    then recovers to Desktop connected on retry; post-ready refresh errors keep Desktop connected.
  {
    const h = harness();
    h.node('connection-label').textContent = 'Connecting…';
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    for (const timer of [...h.timers.values()]) if (timer.ms === 250) timer.callback();
    await flush();
    const initialCall = h.requests('bridge_panel').at(-1);
    h.emit({ jsonrpc: '2.0', id: initialCall.message.id, error: { message: 'Catalog RPC failed.' } });
    await flush();
    await h.bootstrap;
    assert.equal(h.node('connection-label').textContent, 'Not connected', 'initial catalog failure must not stay stuck on Connecting…');

    // Recover via Refresh -> Desktop connected.
    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Desktop connected');

    // Subsequent manual refresh failure while already ready keeps Desktop connected.
    h.node('refresh').dispatch('click');
    await flush();
    h.emit({ jsonrpc: '2.0', id: h.requests('bridge_panel').at(-1).message.id, error: { message: 'Transient refresh error.' } });
    await flush();
    assert.equal(h.node('connection-label').textContent, 'Desktop connected');
  }

  // 2. Evicted chat with an in-flight loadHistory and cache.again === true does NOT resurrect itself or evict an active cached chat.
  {
    const sessions = Array.from({ length: 8 }, (_, index) => ({
      session_id: `s${index}`,
      title: `Session ${index}`,
      cwd: `C:/p/${index}`,
      live: true,
      last_contact_at: 1000 + index,
      last_activity_at: 1000 + index,
    }));
    const h = await live(undefined, sessions);

    // Click s0 -> starts loadHistory('s0') and leave its RPC pending.
    const row = id => h.node('chat-list').children.find(c => c.dataset.sessionId === id);
    row('s0').dispatch('click');
    await flush();
    const s0FirstReq = h.requests('panel_history').at(-1);
    assert.equal(s0FirstReq.message.params.arguments.session_id, 's0');

    // Trigger a second loadHistory('s0') while still loading (sets cache0.again = true) via history_order switch.
    const commitUpdate = launcher(sessions);
    commitUpdate._meta[CATALOG].history_order = 'commit';
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: commitUpdate });
    await flush();
    assert.equal(h.requests('panel_history').length, 1, 'in-flight s0 queues cache.again instead of issuing a concurrent call');

    // Visit s1..s6 (6 chats === KEEP_HISTORIES), evicting s0 from state.histories!
    for (let i = 1; i <= 6; i++) {
      await h.choose(`s${i}`, [record(`m${i}`, `Msg ${i}`)]);
    }
    const callsBeforeSettle = h.requests('panel_history').length;

    // Settle s0's stale in-flight RPC -> finally sees state.histories.get(s0) !== cache0 and MUST NOT re-invoke loadHistory('s0')!
    h.reply(s0FirstReq, { session_id: 's0', messages: [record('m0', 'Stale 0')], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.equal(h.requests('panel_history').length, callsBeforeSettle, 'evicted chat must not re-fire loadHistory from finally');

    // Confirm s1 (oldest surviving cached chat) was NOT evicted by a resurrected s0!
    row('s1').dispatch('click');
    await flush();
    assert.equal(h.requests('panel_history').length, callsBeforeSettle, 's1 must still be cached in memory');
  }
});

test('R10 C9 P1-1: confirmReceipts marks aged-out outbox rows only on applyNewest with hasMore, preserving settlement_failed, newer writes, active notice retries, and loadOlder', async () => {
  // 1. primary_note === 'settlement_failed' outbox row is NEVER marked agedOut even when newest page jumps past its timestamp with hasMore.
  {
    const h = await live();
    await h.choose('a', []);
    type(h, 'Unsettled primary');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const id = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: delivery(id, 'Unsettled primary', { manual: true, created_at: 1000 }),
      manual: true,
      notice_status: 'submitted',
      outcome: { delivered: true, reason: 'settlement_failed' },
    });
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m2', 'Recent 2', { created_at: 2000 }), record('m3', 'Recent 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-1',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Recent 2', 'Recent 3', 'Unsettled primary'], 'settlement_failed row must never be hidden as agedOut');
    assert.match(h.node('timeline').textContent, /Not recorded by the bridge; do not send it again/);
  }

  // 2. An older in-flight panel_history read (readVersion < row.version) does NOT age out a newer send even with older timestamp;
  //    a subsequent post-send read (readVersion >= row.version) DOES mark it agedOut and removes it even when page rows are unchanged.
  {
    const h = await live();
    await h.choose('a', [
      record('m2', 'Recent 2', { created_at: 2000 }),
      record('m3', 'Recent 3', { created_at: 3000 }),
    ], { has_more: true, next_cursor: 'older-1' });

    // Start quiet poll BEFORE the send so its readVersion predates the send.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    const staleHistoryReq = h.requests('panel_history').at(-1);

    type(h, 'Clock-skewed send');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: delivery(sendId, 'Clock-skewed send', { manual: true, created_at: 1500 }),
      manual: true,
      notice_status: 'submitted',
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Recent 2', 'Recent 3', 'Clock-skewed send']);

    // Settle the older history read: row.version > readVersion -> MUST NOT age out!
    h.reply(staleHistoryReq, {
      session_id: 'a',
      messages: [record('m2', 'Recent 2', { created_at: 2000 }), record('m3', 'Recent 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-1',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Recent 2', 'Recent 3', 'Clock-skewed send'], 'stale history read must not age out a newer outbox row');

    // Follow-up cache.again read started AFTER the send -> same unchanged page now marks agedOut and triggers re-render!
    const freshHistoryReq = h.requests('panel_history').at(-1);
    assert.notEqual(freshHistoryReq, staleHistoryReq);
    h.reply(freshHistoryReq, {
      session_id: 'a',
      messages: [record('m2', 'Recent 2', { created_at: 2000 }), record('m3', 'Recent 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-1',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Recent 2', 'Recent 3'], 'post-send newest page must age out unseen older outbox row');

    // Load earlier messages restores it at the top in its historical slot.
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record(sendId, 'Clock-skewed send', { manual: true, created_at: 1500, notice_status: 'submitted' })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Clock-skewed send', 'Recent 2', 'Recent 3']);
  }

  // 3. Active noticeRetries keeps an outbox row visible even when a poll jumps past its timestamp with hasMore.
  {
    const h = await live();
    await h.choose('a', [record('m1', 'Init', { created_at: 1000 })], { has_more: true, next_cursor: 'older-0' });
    type(h, 'Retry in flight');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: delivery(sendId, 'Retry in flight', { manual: true, created_at: 1500 }),
      manual: true,
      notice_status: 'failed',
      notice_retryable: true,
    });
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m1', 'Init', { created_at: 1000 })],
      has_more: true,
      next_cursor: 'older-0',
      warnings: [],
    });
    await flush();

    // Start notice retry and keep it in-flight.
    timelineButton(h, 'Post the copy again').dispatch('click');
    await flush();
    assert.equal(h.requests('panel_retry_notice').length, 1);

    // Background poll jumps ahead past created_at 1500 with hasMore: true.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m2', 'Later 2', { created_at: 2000 }), record('m3', 'Later 3', { created_at: 3000 })],
      has_more: true,
      next_cursor: 'older-1',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Later 2', 'Later 3', 'Retry in flight'], 'row with active noticeRetry must not be marked agedOut');
  }

  // 4. loadOlder() does NOT pass hasMore: true to confirmReceipts, so loading an older page never ages out unconfirmed outbox rows.
  {
    const h = await live();
    await h.choose('a', [record('m2', 'Mid', { created_at: 2000 })], { has_more: true, next_cursor: 'older-1' });
    type(h, 'Unconfirmed older ts');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: delivery(sendId, 'Unconfirmed older ts', { manual: true, created_at: 1500 }),
      manual: true,
      notice_status: 'submitted',
    });
    await flush();
    // Return incomplete on the post-send newest read so confirmReceipts has not run from applyNewest.
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [],
      has_more: true,
      next_cursor: 'older-1',
      incomplete: true,
      warnings: ['Partial read'],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Mid', 'Unconfirmed older ts']);

    // Load an older page whose oldest row is 1600 (> 1500) with has_more: true.
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m1', 'Earlier', { created_at: 1600 })],
      has_more: true,
      next_cursor: 'older-0',
      warnings: [],
    });
    await flush();
    assert.deepEqual(bubbles(h).map(n => n.textContent), ['Earlier', 'Mid', 'Unconfirmed older ts'], 'loadOlder must never age out outbox rows');
  }
});

test('R10 C9 P2-1: unloaded timelines show Panel disconnected and Codex chat changed instead of Loading history… or active-send copy', async () => {
  // 1. Teardown while initial history load is in-flight shows Panel disconnected (never stuck on Loading history… or active-send copy).
  {
    const h = await live();
    const rowA = h.node('chat-list').children.find(c => c.dataset.sessionId === 'a');
    rowA.dispatch('click');
    await flush();
    assert.match(h.node('timeline').textContent, /Loading history…/);

    h.emit({ jsonrpc: '2.0', id: 'teardown-loading', method: 'ui/resource-teardown', params: {} });
    await flush();
    assert.match(h.node('timeline').textContent, /Panel disconnected/);
    assert.match(h.node('timeline').textContent, /Reopen Multi-Agent Bridge from Codex Desktop to view history\./);
    assert.doesNotMatch(h.node('timeline').textContent, /Loading history…|No bridge messages yet|Messages you write below/);
  }

  // 2. Owner change while initial history load is in-flight AND selecting another unloaded chat after owner change show Codex chat changed.
  {
    const h = await live();
    const findRow = id => h.node('chat-list').children.find(c => c.dataset.sessionId === id);
    findRow('a').dispatch('click');
    await flush();
    assert.match(h.node('timeline').textContent, /Loading history…/);

    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: launcher(panel.sessions, { owner: 'other-owner' }) });
    await flush();
    assert.match(h.node('timeline').textContent, /Codex chat changed/);
    assert.match(h.node('timeline').textContent, /Reopen Multi-Agent Bridge in the original Codex chat to view history\./);
    assert.doesNotMatch(h.node('timeline').textContent, /Loading history…|No bridge messages yet|Messages you write below/);

    // Clicking another unloaded chat while ownerChanged must NOT fall back to "No bridge messages yet" active-send copy!
    findRow('b').dispatch('click');
    await flush();
    assert.match(h.node('timeline').textContent, /Codex chat changed/);
    assert.match(h.node('timeline').textContent, /Reopen Multi-Agent Bridge in the original Codex chat to view history\./);
    assert.doesNotMatch(h.node('timeline').textContent, /Loading history…|No bridge messages yet|Messages you write below/);
  }

  // 3. A genuinely loaded empty chat still displays "No bridge messages yet".
  {
    const h = await live();
    await h.choose('a', []);
    assert.match(h.node('timeline').textContent, /No bridge messages yet/);
  }
});

test('R10 C9 P2-2: applyNewest clears cache.olderError and cache.olderWarnings on !more and first < 0 gap replacements', async () => {
  // 1. !more replacement clears stale olderError and olderWarnings.
  {
    const h = await live();
    await h.choose('a', [record('m2', 'Two', { created_at: 2000 })], { has_more: true, next_cursor: 'c1' });
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [],
      has_more: true,
      next_cursor: 'c1',
      incomplete: true,
      warnings: ['Stale older warning.'],
    });
    await flush();
    assert.equal(h.node('conversation-alert').hidden, false);
    assert.match(h.node('alert-text').textContent, /Earlier messages could not be read in full\./);
    assert.ok(timelineButton(h, 'Retry earlier messages'));

    // Refresh returns complete history (!more) -> clears olderError & olderWarnings.
    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m2', 'Two', { created_at: 2000 })],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.equal(h.node('conversation-alert').hidden, true, '!more replacement must clear olderError and olderWarnings');
  }

  // 2. first < 0 gap replacement clears stale olderError and olderWarnings and resets the Retry earlier messages button.
  {
    const h = await live();
    await h.choose('a', [record('m2', 'Two', { created_at: 2000 })], { has_more: true, next_cursor: 'c1' });
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [],
      has_more: true,
      next_cursor: 'c1',
      incomplete: true,
      warnings: ['Stale gap older warning.'],
    });
    await flush();
    assert.equal(h.node('conversation-alert').hidden, false);
    assert.ok(timelineButton(h, 'Retry earlier messages'));

    // Refresh returns a disjoint newest page (first < 0) with a new cursor.
    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), launcher());
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      session_id: 'a',
      messages: [record('m9', 'Nine', { created_at: 9000 })],
      has_more: true,
      next_cursor: 'c9',
      warnings: [],
    });
    await flush();
    assert.equal(h.node('conversation-alert').hidden, true, 'first < 0 gap replacement must clear olderError and olderWarnings');
    assert.ok(timelineButton(h, 'Load earlier messages'), 'Retry earlier messages button must reset to Load earlier messages');
    assert.equal(timelineButton(h, 'Retry earlier messages'), undefined);
  }
});

test('R10 C9 P2-3: hostNotification guards strippedReloadAt against backward wall-clock NTP steps', async () => {
  let nowMs = 10_000;
  const h = await live(harness('', { now: () => nowMs }));
  const stripped = {
    structuredContent: {
      ...panel,
      sessions: panel.sessions.filter(chat => chat.live),
    },
  };

  // Initial stripped notification triggers a full reload and records strippedReloadAt = 10_000.
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: stripped });
  await flush();
  assert.equal(h.requests('bridge_panel').length, 1);
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();

  // Within 2000ms forward window: throttled.
  nowMs = 11_000;
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: stripped });
  await flush();
  assert.equal(h.requests('bridge_panel').length, 1, 'stripped reload must still throttle within 2000ms forward');

  // Backward wall-clock NTP step (nowMs < strippedReloadAt): elapsed < 0 must allow reload immediately!
  nowMs = 5_000;
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: stripped });
  await flush();
  assert.equal(h.requests('bridge_panel').length, 2, 'backward NTP clock step must bypass stale strippedReloadAt throttle');
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();

  // After resetting strippedReloadAt to 5_000, normal forward throttling resumes.
  nowMs = 6_000;
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: stripped });
  await flush();
  assert.equal(h.requests('bridge_panel').length, 2, 'forward throttling resumes cleanly after clock-step reset');
});

test('R11 C9 P1-1: applyCatalog preserves live page-2+ OpenCode sessions against page-1 contact stubs during quiet poll and capped Refresh', async () => {
  const providers = [
    { id: 'claude', display_name: 'Claude Code', short_name: 'Claude', direction: 'to_claude', accent: '#d97757', paginates_live: false },
    { id: 'opencode', display_name: 'OpenCode', short_name: 'OpenCode', direction: 'to_opencode', accent: '#3b82f6', paginates_live: true },
  ];
  const makePage = (sessions, cursor = null, pendingCursorApps = []) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers,
      sessions: sessions.filter(c => c.live),
      warnings: [],
    },
    _meta: { [CATALOG]: { sessions, warnings: [], next_cursor: cursor, pending_cursor_apps: pendingCursorApps } },
  });

  const h = harness();
  h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
  await flush();

  const clLive = { app: 'claude', session_id: 'cl-1', title: 'Claude 1', cwd: 'C:/work/cl', live: true, last_contact_at: 3000, last_activity_at: 3000 };
  const ocP1 = { app: 'opencode', session_id: 'ses_p1', title: 'OpenCode P1', cwd: 'C:/work/oc1', status: 'idle', live: true, last_contact_at: 2500, last_activity_at: 2500 };
  const ocP7Live = { app: 'opencode', session_id: 'ses_p7', title: 'OpenCode Page 7', cwd: 'C:/work/oc7', status: 'running', live: true, last_contact_at: 2000, last_activity_at: 2200 };
  // Contact stub emitted on page 1 when ses_p7 was contacted but has not been reached on page 1 yet.
  const ocP7Stub = { app: 'opencode', session_id: 'ses_p7', title: 'ses_p7', cwd: '', live: false, last_contact_at: 4500, last_activity_at: null };

  // Initial load: page 1 + 5 auto pages (capped at 6), then user clicks "Load more conversations" to load page 7 containing ocP7Live.
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocP1, ocP7Stub], 'c2', ['opencode']) });
  await flush();
  for (let i = 2; i <= 6; i++) {
    h.result(h.requests('bridge_panel').at(-1), makePage([{ app: 'opencode', session_id: `ses_p${i}`, title: `OC P${i}`, cwd: `C:/oc${i}`, live: true, last_contact_at: null, last_activity_at: 100 + i }], `c${i + 1}`, ['opencode']));
    await flush();
  }
  await h.bootstrap;

  // Append page 7 -> ses_p7 becomes live with full metadata.
  h.node('catalog-more').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), makePage([ocP7Live], null, []));
  await flush();

  const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
  findRow('opencode', 'ses_p7').dispatch('click');
  await flush();
  h.reply(h.requests('panel_history').at(-1), { app: 'opencode', session_id: 'ses_p7', messages: [], has_more: false, next_cursor: null, warnings: [] });
  await flush();
  assert.equal(h.node('composer').hidden, false);
  assert.match(findRow('opencode', 'ses_p7').textContent, /OpenCode Page 7/);
  assert.match(findRow('opencode', 'ses_p7').textContent, /Open · Running/);

  // 1. 12s quiet poll returns page 1 with ocP7Stub (live: false) AND pending_cursor_apps: ['opencode'] -> ses_p7 MUST stay live with metadata preserved and updated last_contact_at!
  const ocP7StubNewerContact = { ...ocP7Stub, last_contact_at: 5500 };
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocP1, ocP7StubNewerContact], 'c2', ['opencode']));
  await flush();
  const histPoll = h.requests('panel_history').at(-1);
  if (histPoll) {
    h.reply(histPoll, { app: 'opencode', session_id: 'ses_p7', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
  }
  assert.equal(h.node('composer').hidden, false, 'quiet poll contact stub must not demote live page-2+ OpenCode session while opencode has pending cursor');
  assert.match(findRow('opencode', 'ses_p7').textContent, /OpenCode Page 7/, 'full title must be preserved over empty contact stub');
  assert.match(findRow('opencode', 'ses_p7').textContent, /Open · Running/);

  // 2. Capped Refresh (mode === 'replace') fetches 6 pages ending with pending_cursor_apps: ['opencode'] and page 1 includes ocP7Stub -> ses_p7 MUST stay live!
  h.node('refresh').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocP1, ocP7StubNewerContact], 'c2', ['opencode']));
  await flush();
  for (let i = 2; i <= 6; i++) {
    h.result(h.requests('bridge_panel').at(-1), makePage([{ app: 'opencode', session_id: `ses_p${i}`, title: `OC P${i}`, cwd: `C:/oc${i}`, live: true, last_contact_at: null, last_activity_at: 100 + i }], `c${i + 1}`, ['opencode']));
    await flush();
  }
  const histRefresh = h.requests('panel_history').at(-1);
  if (histRefresh) {
    h.reply(histRefresh, { app: 'opencode', session_id: 'ses_p7', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
  }
  assert.equal(h.node('composer').hidden, false, 'capped Refresh contact stub must not demote live page-7 OpenCode session while opencode has pending cursor');
  assert.match(findRow('opencode', 'ses_p7').textContent, /OpenCode Page 7/);

  // 3. Once opencode has NO pending cursor (pending_cursor_apps: ['claude']), a page-1 live: false stub DOES demote ses_p7 immediately.
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocP1, ocP7StubNewerContact], 'cl_c2', ['claude']));
  await flush();
  const histClosed = h.requests('panel_history').at(-1);
  if (histClosed) {
    h.reply(histClosed, { app: 'opencode', session_id: 'ses_p7', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
  }
  assert.equal(h.node('composer').hidden, true, 'when opencode is not in pending_cursor_apps, live: false contact stub must demote the closed session');
  assert.match(findRow('opencode', 'ses_p7').textContent, /Not open/);
});

test('R11 C9 P2-2: applyNewest preserves has_more and updated next_cursor when first === 0 without clobbering olderError on unchanged polls', async () => {
  const h = await live();
  // 1. Initial page has has_more: false; subsequent newest refresh starts at the same index-0 row (first === 0) with has_more: true + next_cursor: 'c1'.
  await h.choose('a', [record('m1', 'One', { created_at: 1000 }), record('m2', 'Two', { created_at: 2000 })], { has_more: false, next_cursor: null });
  assert.equal(timelineButton(h, 'Load earlier messages'), undefined);

  h.node('refresh').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();
  h.reply(h.requests('panel_history').at(-1), {
    session_id: 'a',
    messages: [record('m1', 'One', { created_at: 1000 }), record('m2', 'Two', { created_at: 2000 }), record('m3', 'Three', { created_at: 3000 })],
    has_more: true,
    next_cursor: 'c1',
    warnings: [],
  });
  await flush();
  assert.ok(timelineButton(h, 'Load earlier messages'), 'has_more: true with first === 0 must not be dropped');

  // Trigger an older-page failure so olderError is set with cursor 'c1'.
  timelineButton(h, 'Load earlier messages').dispatch('click');
  await flush();
  const olderReq1 = h.requests('panel_history').at(-1);
  assert.equal(olderReq1.message.params.arguments.cursor, 'c1');
  h.reply(olderReq1, { session_id: 'a', messages: [], has_more: true, next_cursor: 'c1', incomplete: true, warnings: ['Older warning.'] });
  await flush();
  assert.ok(timelineButton(h, 'Retry earlier messages'));
  assert.match(h.node('alert-text').textContent, /Earlier messages could not be read in full\./);

  // 2. Routine unchanged quiet poll (first === 0 && cache.hasMore && cache.cursor === 'c1') stays in branch 3b and preserves olderError!
  h.intervals[0]();
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();
  h.reply(h.requests('panel_history').at(-1), {
    session_id: 'a',
    messages: [record('m1', 'One', { created_at: 1000 }), record('m2', 'Two', { created_at: 2000 }), record('m3', 'Three', { created_at: 3000 })],
    has_more: true,
    next_cursor: 'c1',
    warnings: [],
  });
  await flush();
  assert.ok(timelineButton(h, 'Retry earlier messages'), 'routine unchanged poll with first === 0 and same cursor must preserve olderError');

  // 3. Newest page with first === 0 and UPDATED next_cursor: 'c2' replaces cursor to 'c2' and clears stale olderError.
  h.node('refresh').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher());
  await flush();
  h.reply(h.requests('panel_history').at(-1), {
    session_id: 'a',
    messages: [record('m1', 'One', { created_at: 1000 }), record('m2', 'Two', { created_at: 2000 }), record('m3', 'Three', { created_at: 3000 })],
    has_more: true,
    next_cursor: 'c2',
    warnings: [],
  });
  await flush();
  assert.equal(h.node('conversation-alert').hidden, true, 'updated cursor at first === 0 must clear stale olderError');
  const loadOlderBtn = timelineButton(h, 'Load earlier messages');
  assert.ok(loadOlderBtn);
  loadOlderBtn.dispatch('click');
  await flush();
  assert.equal(h.requests('panel_history').at(-1).message.params.arguments.cursor, 'c2', 'Load earlier messages must use updated cursor c2');
});

test('R11 C9 P2-3: keepChat retains deselected offline conversations with unsettled settlement_failed receipts in state.outbox', async () => {
  const h = await live();
  // Select chat 'd' (no prior last_contact_at) via All tab, send a message whose receipt has primary_note: 'settlement_failed'.
  h.node('tab-all').dispatch('click');
  await flush();
  await h.choose('d', []);
  type(h, 'Unsettled receipt message');
  h.node('composer').dispatch('submit');
  await flush();
  const sendReq = h.requests('panel_send').at(-1);
  const id = sendReq.message.params.arguments.message_id;
  h.reply(sendReq, {
    delivery: delivery(id, 'Unsettled receipt message', { to: { app: 'claude', id: 'd' }, status: 'submitted', primary_note: 'settlement_failed' }),
    manual: true,
    notice_status: 'submitted',
    outcome: { delivered: true, reason: 'settlement_failed', retry: 'no' },
  });
  await flush();

  // Deselect 'd' by switching to 'a'.
  await h.choose('a', []);
  assert.equal(h.node('message').value, '');

  // Complete catalog refresh omits 'd' (it went offline and had no server-recorded last_contact_at).
  const withoutD = panel.sessions.filter(chat => chat.session_id !== 'd');
  h.node('refresh').dispatch('click');
  await flush();
  h.result(h.requests('bridge_panel').at(-1), launcher(withoutD));
  await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
  await flush();

  // 'd' MUST still be visible in the sidebar (both All and Messaged tabs) as Not open, and selectable to view its unsettled receipt!
  const rowInAll = h.node('chat-list').children.find(n => n.dataset.sessionId === 'd');
  assert.ok(rowInAll, 'deselected offline chat with unsettled outbox receipt must remain in sidebar (All tab)');
  assert.match(rowInAll.textContent, /Not open/);

  h.node('tab-contacted').dispatch('click');
  await flush();
  const rowInMessaged = h.node('chat-list').children.find(n => n.dataset.sessionId === 'd');
  assert.ok(rowInMessaged, 'deselected offline chat with unsettled outbox receipt must remain accessible in Messaged tab');

  rowInMessaged.dispatch('click');
  await flush();
  h.reply(h.requests('panel_history').at(-1), { session_id: 'd', messages: [], has_more: false, next_cursor: null, warnings: [] });
  await flush();
  assert.deepEqual(bubbles(h).map(n => n.textContent), ['Unsettled receipt message']);
});

test('R12 C9 P2-2: confirmReceipts propagates accepted_into_queue to cache.index and evicts settled queued sends from state.outbox', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const makeCatalog = (sessions, cursor = null, pendingCursorApps = []) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: sessions.filter(s => s.live),
      warnings: [],
    },
    _meta: {
      [CATALOG]: {
        history_order: 'commit',
        default_app: 'claude',
        providers: descriptors,
        sessions,
        warnings: [],
        next_cursor: cursor,
        pending_cursor_apps: pendingCursorApps,
      },
    },
  });

  // 1. Settled queued send (applyNewest): panel_history omits accepted_into_queue, yet "(queued)" survives
  //    on cached history across subsequent refreshes AND state.outbox evicts cleanly so keepChat drops offline chat.
  {
    const clA = { app: 'claude', session_id: 'a', title: 'Claude A', cwd: 'C:/work/cl', live: true, last_contact_at: 2000, last_activity_at: 2000 };
    const ocQ = { app: 'opencode', session_id: 'ses_q1', title: 'OpenCode Queue', cwd: 'C:/work/oc', status: 'idle', live: true, last_contact_at: null, last_activity_at: 3000 };
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makeCatalog([clA, ocQ]) });
    await flush();
    await h.bootstrap;

    h.node('tab-all').dispatch('click');
    await flush();
    const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
    findRow('opencode', 'ses_q1').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'opencode', session_id: 'ses_q1', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();

    type(h, 'Queued message 1');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: {
        message_id: sendId,
        message: 'Queued message 1',
        from: { app: 'codex', id: 'codex-owner' },
        to: { app: 'opencode', id: 'ses_q1' },
        created_at: 3100,
        status: 'submitted',
        manual: true,
        accepted_into_queue: true,
      },
      manual: true,
      notice_status: 'submitted',
      outcome: { delivered: true, retry: 'no', reason: 'submitted' },
      notice_outcome: { delivered: true, retry: 'no', reason: 'submitted' },
    });
    await flush();
    assert.match(h.node('timeline').textContent, /Handed to OpenCode \(queued\)/);

    // Confirming panel_history omits accepted_into_queue (matching uiMessage schema).
    const historyRow = { id: sendId, direction: 'to_opencode', message: 'Queued message 1', created_at: 3100, status: 'submitted', manual: true, notice_status: 'submitted' };
    h.reply(h.requests('panel_history').at(-1), {
      app: 'opencode',
      session_id: 'ses_q1',
      messages: [historyRow],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.match(h.node('timeline').textContent, /Handed to OpenCode \(queued\)/, 'accepted_into_queue must propagate onto cached history row');

    // Second history poll (also without accepted_into_queue) must keep "(queued)" via setRows merge from cache.index.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makeCatalog([clA, ocQ]));
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      app: 'opencode',
      session_id: 'ses_q1',
      messages: [historyRow],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.match(h.node('timeline').textContent, /Handed to OpenCode \(queued\)/, 'cached accepted_into_queue must survive subsequent history refreshes');

    // Deselect ses_q1 and complete-refresh without ses_q1: because state.outbox evicted the settled queued send,
    // keepChat must NOT pin ses_q1 indefinitely in the sidebar!
    findRow('claude', 'a').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'claude', session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();

    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makeCatalog([clA]));
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'claude', session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.equal(findRow('opencode', 'ses_q1'), undefined, 'settled queued send must evict cleanly from state.outbox rather than pinning offline chat');
  }

  // 2. Settled queued send confirmed via loadOlder() also propagates accepted_into_queue onto cache.index and evicts from state.outbox.
  {
    const clA = { app: 'claude', session_id: 'a', title: 'Claude A', cwd: 'C:/work/cl', live: true, last_contact_at: 2000, last_activity_at: 2000 };
    const ocOld = { app: 'opencode', session_id: 'ses_q2', title: 'OpenCode Older Queue', cwd: 'C:/work/oc2', status: 'idle', live: true, last_contact_at: null, last_activity_at: 3000 };
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makeCatalog([clA, ocOld]) });
    await flush();
    await h.bootstrap;

    h.node('tab-all').dispatch('click');
    await flush();
    const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
    findRow('opencode', 'ses_q2').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      app: 'opencode',
      session_id: 'ses_q2',
      messages: [{ id: 'recent-1', direction: 'to_codex', message: 'Recent 1', created_at: 5000, status: 'submitted' }],
      has_more: true,
      next_cursor: 'older-q',
      warnings: [],
    });
    await flush();

    type(h, 'Older queued send');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: {
        message_id: sendId,
        message: 'Older queued send',
        from: { app: 'codex', id: 'codex-owner' },
        to: { app: 'opencode', id: 'ses_q2' },
        created_at: 1500,
        status: 'submitted',
        manual: true,
        accepted_into_queue: true,
      },
      manual: true,
      notice_status: 'submitted',
      outcome: { delivered: true, retry: 'no', reason: 'submitted' },
      notice_outcome: { delivered: true, retry: 'no', reason: 'submitted' },
    });
    await flush();
    // Newest page has only newer messages -> queued row ages off page 1 while still in state.outbox.
    h.reply(h.requests('panel_history').at(-1), {
      app: 'opencode',
      session_id: 'ses_q2',
      messages: [{ id: 'recent-1', direction: 'to_codex', message: 'Recent 1', created_at: 5000, status: 'submitted' }],
      has_more: true,
      next_cursor: 'older-q',
      warnings: [],
    });
    await flush();

    // Load earlier messages returns the queued row without accepted_into_queue -> confirmReceipts propagates it and evicts from state.outbox.
    timelineButton(h, 'Load earlier messages').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      app: 'opencode',
      session_id: 'ses_q2',
      messages: [{ id: sendId, direction: 'to_opencode', message: 'Older queued send', created_at: 1500, status: 'submitted', manual: true, notice_status: 'submitted' }],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.match(h.node('timeline').textContent, /Handed to OpenCode \(queued\)/, 'loadOlder confirmReceipts must propagate accepted_into_queue onto cached row');

    // Deselect and complete refresh without ses_q2 -> evicted cleanly.
    findRow('claude', 'a').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'claude', session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makeCatalog([clA]));
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'claude', session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.equal(findRow('opencode', 'ses_q2'), undefined, 'settled queued send confirmed via loadOlder must evict cleanly from state.outbox');
  }

  // 3. Unsettled queued send (notice_status: 'failed') stays in state.outbox until notice settles, then evicts cleanly while preserving "(queued)".
  {
    const clA = { app: 'claude', session_id: 'a', title: 'Claude A', cwd: 'C:/work/cl', live: true, last_contact_at: 2000, last_activity_at: 2000 };
    const ocPending = { app: 'opencode', session_id: 'ses_q3', title: 'OpenCode Pending Notice', cwd: 'C:/work/oc3', status: 'idle', live: true, last_contact_at: null, last_activity_at: 3000 };
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makeCatalog([clA, ocPending]) });
    await flush();
    await h.bootstrap;

    h.node('tab-all').dispatch('click');
    await flush();
    const findRow = (app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);
    findRow('opencode', 'ses_q3').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'opencode', session_id: 'ses_q3', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();

    type(h, 'Queued with failed notice');
    h.node('composer').dispatch('submit');
    await flush();
    const sendReq = h.requests('panel_send').at(-1);
    const sendId = sendReq.message.params.arguments.message_id;
    h.reply(sendReq, {
      delivery: {
        message_id: sendId,
        message: 'Queued with failed notice',
        from: { app: 'codex', id: 'codex-owner' },
        to: { app: 'opencode', id: 'ses_q3' },
        created_at: 3200,
        status: 'submitted',
        manual: true,
        accepted_into_queue: true,
      },
      manual: true,
      notice_status: 'failed',
      notice_retryable: true,
      outcome: { delivered: true, retry: 'no', reason: 'submitted' },
      notice_outcome: { delivered: false, retry: 'same_id', reason: 'target_busy' },
    });
    await flush();
    h.reply(h.requests('panel_history').at(-1), {
      app: 'opencode',
      session_id: 'ses_q3',
      messages: [{ id: sendId, direction: 'to_opencode', message: 'Queued with failed notice', created_at: 3200, status: 'submitted', manual: true, notice_status: 'failed', notice_retryable: true }],
      has_more: false,
      next_cursor: null,
      warnings: [],
    });
    await flush();
    assert.ok(timelineButton(h, 'Post the copy again'));
    assert.match(h.node('timeline').textContent, /Handed to OpenCode \(queued\)/);

    // Deselect while notice is still unsettled -> keepChat retains ses_q3.
    findRow('claude', 'a').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'claude', session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    h.node('refresh').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makeCatalog([clA]));
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'claude', session_id: 'a', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.ok(findRow('opencode', 'ses_q3'), 'unsettled queued send must still retain offline chat until notice settles');
  }
});

test('R12 C9 P2-3: applyCatalog clears stale catalogCursor, pendingCursorApps, catalogMoreWarnings, and catalogAppendError when a full page-1 poll completes', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const makePage = (sessions, { cursor = null, pendingCursorApps = [], warnings = [] } = {}) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: sessions.filter(s => s.live),
      warnings: [],
    },
    _meta: {
      [CATALOG]: {
        history_order: 'commit',
        default_app: 'claude',
        providers: descriptors,
        sessions,
        warnings,
        next_cursor: cursor,
        pending_cursor_apps: pendingCursorApps,
      },
    },
  });

  const clLive = { app: 'claude', session_id: 'cl-1', title: 'Claude 1', cwd: 'C:/work/cl', live: true, last_contact_at: 3000, last_activity_at: 3000 };
  const ocLive = { app: 'opencode', session_id: 'oc-1', title: 'OpenCode 1', cwd: 'C:/work/oc', status: 'idle', live: true, last_contact_at: 2000, last_activity_at: 2500 };

  for (const deliveryMode of ['interval-poll', 'tool-result-notification']) {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();

    // Multi-page startup: page 1 + 5 auto pages leave catalogCursor: 'c6', pendingCursorApps: ['opencode'], and a page-2 warning.
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocLive], { cursor: 'c1', pendingCursorApps: ['opencode'] }) });
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([], { cursor: 'c2', pendingCursorApps: ['opencode'], warnings: ['Page 2 continuation warning.'] }));
    await flush();
    for (let i = 2; i <= 5; i++) {
      h.result(h.requests('bridge_panel').at(-1), makePage([], { cursor: `c${i + 1}`, pendingCursorApps: ['opencode'] }));
      await flush();
    }
    await h.bootstrap;

    assert.equal(h.node('catalog-more').hidden, false);
    assert.equal(h.node('catalog-more').textContent, 'Load more conversations');
    assert.match(h.node('list-note').textContent, /Page 2 continuation warning\./);

    // Click #catalog-more and fail it so state.catalogAppendError is populated.
    h.node('catalog-more').dispatch('click');
    await flush();
    const appendReq = h.requests('bridge_panel').at(-1);
    assert.equal(appendReq.message.params.arguments.cursor, 'c6');
    h.emit({ jsonrpc: '2.0', id: appendReq.message.id, error: { message: 'Temporary append failure.' } });
    await flush();
    assert.match(h.node('list-note').textContent, /Temporary append failure\./);

    // 1. Partial full page-1 poll (cursor: 'c1') preserves catalogCursor, pendingCursorApps, catalogMoreWarnings, and catalogAppendError.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: 'c1', pendingCursorApps: ['opencode'] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, false, 'partial poll must preserve catalogCursor');
    assert.match(h.node('list-note').textContent, /Page 2 continuation warning\./);
    assert.match(h.node('list-note').textContent, /Temporary append failure\./);

    // 2. _meta-stripped poll (full: false) does NOT clear catalogCursor, catalogMoreWarnings, or catalogAppendError.
    h.intervals[0]();
    await flush();
    h.reply(h.requests('bridge_panel').at(-1), {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: [clLive, ocLive],
      warnings: [],
    });
    await flush();
    assert.equal(h.node('catalog-more').hidden, false, '_meta-stripped poll must not clear catalogCursor');
    assert.match(h.node('list-note').textContent, /Page 2 continuation warning\./);
    assert.match(h.node('list-note').textContent, /Temporary append failure\./);

    // 3. Complete full page-1 poll (full: true, cursor: null, pending_cursor_apps: []) clears catalogCursor,
    //    updates pendingCursorApps, and clears both catalogMoreWarnings and catalogAppendError!
    const completePage = makePage([clLive, ocLive], { cursor: null, pendingCursorApps: [], warnings: [] });
    if (deliveryMode === 'interval-poll') {
      h.intervals[0]();
      await flush();
      h.result(h.requests('bridge_panel').at(-1), completePage);
      await flush();
    } else {
      h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: completePage });
      await flush();
    }

    assert.equal(h.node('catalog-more').hidden, true, `${deliveryMode}: complete full page-1 poll must clear stale catalogCursor`);
    assert.equal(h.node('list-foot').hidden, true, `${deliveryMode}: list footer must hide once cursor, warnings, and appendError clear`);
    assert.equal(h.node('list-note').textContent, '', `${deliveryMode}: stale catalogMoreWarnings and catalogAppendError must clear`);

    // Search empty-state copy proves neither catalogCursor nor pendingCursorApps remains stale.
    h.node('search').value = 'no-such-chat-xyz';
    h.node('search').dispatch('input');
    assert.match(h.node('chat-list').textContent, /Try another title, project or ID\./);
    assert.doesNotMatch(h.node('chat-list').textContent, /load more conversations|archived conversations/i);
  }
});

test('R14 C9 P1-1: mergeChat preserves richer metadata across multi-page replace, 12s poll, append, and transient provider failure while applying real updates', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const makePage = (sessions, { cursor = null, pendingCursorApps = [], warnings = [] } = {}) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: sessions.filter(s => s.live),
      warnings,
    },
    _meta: {
      [CATALOG]: {
        history_order: 'commit',
        default_app: 'claude',
        providers: descriptors,
        sessions,
        warnings,
        next_cursor: cursor,
        pending_cursor_apps: pendingCursorApps,
      },
    },
  });
  const start = async (page1, extraPages = []) => {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: page1 });
    await flush();
    for (const nextPage of extraPages) {
      h.result(h.requests('bridge_panel').at(-1), nextPage);
      await flush();
    }
    await h.bootstrap;
    return h;
  };
  const findRow = (h, app, id) => h.node('chat-list').children.find(n => n.dataset.app === app && n.dataset.sessionId === id);

  // 1. Multi-page replace: stub on page 1 + full row on page 2 AND rich live row on page 1 + nameless live duplicate on page 2.
  {
    const clArchStub = { app: 'claude', session_id: 'arch-1', title: '', cwd: '', project_id: '', live: false, last_contact_at: 5000, last_activity_at: null };
    const clArchFull = { app: 'claude', session_id: 'arch-1', title: 'Archived Design', cwd: 'C:/work/design', project_id: 'proj-design', live: false, last_contact_at: null, last_activity_at: 4000 };
    const clLiveFull = { app: 'claude', session_id: 'live-1', title: 'Live Feature', cwd: 'C:/work/feat', project_id: 'proj-feat', live: true, entrypoint: 'cli', last_contact_at: 3000, last_activity_at: 4500 };
    const clLiveNameless = { app: 'claude', session_id: 'live-1', title: '', cwd: '', project_id: '', live: true, entrypoint: '', last_contact_at: null, last_activity_at: null };
    const clMid = { app: 'claude', session_id: 'mid-1', title: 'Mid Chat', cwd: 'C:/work/mid', live: true, last_contact_at: 2000, last_activity_at: 3500 };

    const h = await start(
      makePage([clArchStub, clLiveFull, clMid], { cursor: 'c2', pendingCursorApps: ['claude'] }),
      [makePage([clArchFull, clLiveNameless], { cursor: null, pendingCursorApps: [] })],
    );

    // Messaged tab includes arch-1 (last_contact_at preserved from page-1 stub) and preserves activity sort order: live-1 (4500) > arch-1 (4000) > mid-1 (3500).
    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['live-1', 'arch-1', 'mid-1']);
    assert.match(findRow(h, 'claude', 'arch-1').textContent, /Archived Design/);
    assert.match(findRow(h, 'claude', 'arch-1').textContent, /work \/ design/);
    assert.match(findRow(h, 'claude', 'live-1').textContent, /Live Feature/);
    assert.match(findRow(h, 'claude', 'live-1').textContent, /Claude CLI · Open · work \/ feat/);

    // project_id preserved for search on both merged rows.
    h.node('search').value = 'proj-design';
    h.node('search').dispatch('input');
    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['arch-1']);
    h.node('search').value = 'proj-feat';
    h.node('search').dispatch('input');
    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['live-1']);
    h.node('search').value = '';
    h.node('search').dispatch('input');

    // 2. 12s poll returning a blank contact stub for arch-1 and a nameless live row for live-1 preserves all richer metadata.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([
      { app: 'claude', session_id: 'arch-1', title: '', cwd: '', project_id: '', live: false, last_contact_at: 6000, last_activity_at: null },
      { app: 'claude', session_id: 'live-1', title: '', cwd: '', project_id: '', live: true, status: 'running', entrypoint: '', last_contact_at: null, last_activity_at: null },
      clMid,
    ], { cursor: 'c2', pendingCursorApps: ['claude'] }));
    await flush();

    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['live-1', 'arch-1', 'mid-1'], 'preserved last_activity_at must keep sort order');
    assert.match(findRow(h, 'claude', 'arch-1').textContent, /Archived Design/);
    assert.match(findRow(h, 'claude', 'arch-1').textContent, /work \/ design/);
    assert.doesNotMatch(findRow(h, 'claude', 'arch-1').textContent, /Claude Code conversation/);
    assert.match(findRow(h, 'claude', 'live-1').textContent, /Live Feature/);
    assert.match(findRow(h, 'claude', 'live-1').textContent, /Claude CLI · Open · Running · work \/ feat/);
    h.node('search').value = 'proj-design';
    h.node('search').dispatch('input');
    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['arch-1'], 'project_id must survive blank poll stub');
  }

  // 3. Append stub preservation: page-7 full row merges with page-1 stub (preserving last_contact_at), while a page-7 blank stub does not wipe rich page-1 metadata.
  {
    const stubP7 = { app: 'opencode', session_id: 'oc-p7', title: '', cwd: '', project_id: '', live: false, last_contact_at: 7000, last_activity_at: null };
    const richP1 = { app: 'claude', session_id: 'cl-rich', title: 'Rich Page 1', cwd: 'C:/work/rich', project_id: 'proj-rich', live: false, last_contact_at: 2000, last_activity_at: 6000 };
    const anchor = { app: 'claude', session_id: 'cl-mid', title: 'Anchor', cwd: 'C:/work/a', live: true, last_contact_at: 1000, last_activity_at: 5000 };
    const autoPages = [];
    for (let i = 2; i <= 6; i++) {
      autoPages.push(makePage([{ app: 'opencode', session_id: `oc-p${i}`, title: `OC ${i}`, cwd: `C:/oc${i}`, live: true, last_contact_at: null, last_activity_at: 100 + i }], { cursor: `c${i + 1}`, pendingCursorApps: ['opencode'] }));
    }
    const h = await start(makePage([stubP7, richP1, anchor], { cursor: 'c2', pendingCursorApps: ['opencode'] }), autoPages);

    h.node('catalog-more').dispatch('click');
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([
      { app: 'opencode', session_id: 'oc-p7', title: 'Page 7 Live', cwd: 'C:/work/p7', project_id: 'proj-p7', status: 'idle', live: true, last_contact_at: null, last_activity_at: 6500 },
      { app: 'claude', session_id: 'cl-rich', title: '', cwd: '', project_id: '', live: false, last_contact_at: 8000, last_activity_at: null },
    ], { cursor: null, pendingCursorApps: [] }));
    await flush();

    // Messaged tab still includes oc-p7 (last_contact_at preserved from stub) and cl-rich keeps its rich title/cwd/activity!
    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['oc-p7', 'cl-rich', 'cl-mid']);
    assert.match(findRow(h, 'opencode', 'oc-p7').textContent, /Page 7 Live/);
    assert.match(findRow(h, 'opencode', 'oc-p7').textContent, /Open · work \/ p7/);
    assert.match(findRow(h, 'claude', 'cl-rich').textContent, /Rich Page 1/);
    assert.match(findRow(h, 'claude', 'cl-rich').textContent, /work \/ rich/);
    assert.doesNotMatch(findRow(h, 'claude', 'cl-rich').textContent, /Claude Code conversation/);
    h.node('search').value = 'proj-rich';
    h.node('search').dispatch('input');
    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['cl-rich']);
  }

  // 4. Transient provider failure + real new title/activity/location updates.
  {
    const agLive = { app: 'antigravity', session_id: 'ag-1', title: 'AG Deploy', cwd: '', project_id: 'proj-ag', status: 'running', live: true, last_contact_at: 3000, last_activity_at: 9000 };
    const clUntitled = { app: 'claude', session_id: 'cl-u', title: '', cwd: 'C:/work/u', live: true, entrypoint: 'cli', last_contact_at: 2000, last_activity_at: 5000 };
    const h = await start(makePage([agLive, clUntitled], { cursor: null, pendingCursorApps: [] }));

    assert.match(findRow(h, 'claude', 'cl-u').textContent, /Claude Code conversation/);
    findRow(h, 'antigravity', 'ag-1').dispatch('click');
    await flush();
    h.reply(h.requests('panel_history').at(-1), { app: 'antigravity', session_id: 'ag-1', messages: [], has_more: false, next_cursor: null, warnings: [] });
    await flush();
    assert.equal(h.node('conversation-title').textContent, 'AG Deploy');
    assert.match(h.node('conversation-subtitle').textContent, /Antigravity · Open · Running · proj-ag/);

    // Transient provider error emits blank contact stub for ag-1 (live: false) alongside a provider warning.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([
      { app: 'antigravity', session_id: 'ag-1', title: '', cwd: '', project_id: '', status: '', live: false, entrypoint: '', last_contact_at: 3000, last_activity_at: null },
      { app: 'claude', session_id: 'cl-u', title: '', cwd: '', project_id: '', live: false, entrypoint: '', last_contact_at: 2000, last_activity_at: null },
    ], { cursor: null, pendingCursorApps: [], warnings: ['Antigravity host temporarily unavailable.'] }));
    await flush();
    const histAfterErr = h.requests('panel_history').at(-1);
    if (histAfterErr) {
      h.reply(histAfterErr, { app: 'antigravity', session_id: 'ag-1', messages: [], has_more: false, next_cursor: null, warnings: [] });
      await flush();
    }

    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['ag-1', 'cl-u'], 'preserved last_activity_at keeps AG ahead of cl-u during transient failure');
    assert.equal(h.node('conversation-title').textContent, 'AG Deploy', 'transient provider failure stub must not wipe title');
    assert.match(h.node('conversation-subtitle').textContent, /Antigravity · Not open · proj-ag/, 'transient failure marks offline while preserving project_id');
    assert.match(findRow(h, 'claude', 'cl-u').textContent, /Claude Code · Not open · work \/ u/, 'going offline clears stale live entrypoint while keeping cwd');

    // Provider recovers with real new title, cwd, project_id, status, and newer activity -> updates cleanly!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([
      { app: 'antigravity', session_id: 'ag-1', title: 'AG Deploy v2', cwd: 'C:/work/ag-v2', project_id: 'proj-ag-v2', status: 'idle', live: true, last_contact_at: 3000, last_activity_at: 10000 },
      { app: 'claude', session_id: 'cl-u', title: 'Named Later', cwd: 'C:/work/u2', project_id: 'proj-u2', live: true, entrypoint: 'claude-vscode', last_contact_at: 2000, last_activity_at: 12000 },
    ], { cursor: null, pendingCursorApps: [] }));
    await flush();
    const histAfterRecover = h.requests('panel_history').at(-1);
    if (histAfterRecover) {
      h.reply(histAfterRecover, { app: 'antigravity', session_id: 'ag-1', messages: [], has_more: false, next_cursor: null, warnings: [] });
      await flush();
    }

    assert.deepEqual(h.node('chat-list').children.map(n => n.dataset.sessionId), ['cl-u', 'ag-1'], 'newer last_activity_at re-sorts cleanly');
    assert.equal(h.node('conversation-title').textContent, 'AG Deploy v2');
    assert.match(h.node('conversation-subtitle').textContent, /Antigravity · Open · work \/ ag-v2/);
    assert.match(findRow(h, 'claude', 'cl-u').textContent, /Named Later/);
    assert.match(findRow(h, 'claude', 'cl-u').textContent, /Claude VS Code · Open · work \/ u2/);
  }
});

test('R14 C9 P2-1: catalogExhausted surfaces #catalog-more when single-page grows on poll, blocks resurrection after multi-page or append exhaustion, and resets on shrink-to-1-page', async () => {
  const { panelProviderDescriptors } = await import('../lib/providers/index.mjs');
  const descriptors = panelProviderDescriptors();
  const publicDescriptors = panelProviderDescriptors({ publicOnly: true });
  const makePage = (sessions, { cursor = null, pendingCursorApps = [], warnings = [] } = {}) => ({
    structuredContent: {
      owner_thread_id: 'codex-owner',
      application: 'codex',
      default_app: 'claude',
      providers: publicDescriptors,
      sessions: sessions.filter(s => s.live),
      warnings: [],
    },
    _meta: {
      [CATALOG]: {
        history_order: 'commit',
        default_app: 'claude',
        providers: descriptors,
        sessions,
        warnings,
        next_cursor: cursor,
        pending_cursor_apps: pendingCursorApps,
      },
    },
  });
  const clLive = { app: 'claude', session_id: 'cl-1', title: 'Claude 1', cwd: 'C:/work/cl', live: true, last_contact_at: 3000, last_activity_at: 3000 };
  const ocLive = { app: 'opencode', session_id: 'oc-1', title: 'OpenCode 1', cwd: 'C:/work/oc', status: 'idle', live: true, last_contact_at: 2000, last_activity_at: 2500 };

  // 1. Single-page startup -> grows to multi-page during 12s poll -> surfaces #catalog-more with updated pendingCursorApps.
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocLive], { cursor: null, pendingCursorApps: [] }) });
    await flush();
    await h.bootstrap;

    assert.equal(h.node('catalog-more').hidden, true);

    // 12s poll returns page 1 with a new cursor -> surfaces #catalog-more!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['opencode'] }));
    await flush();

    assert.equal(h.node('catalog-more').hidden, false, 'single-page -> multi-page poll must surface #catalog-more');
    assert.equal(h.node('catalog-more').disabled, false);
    assert.equal(h.node('catalog-more').textContent, 'Load more conversations');

    // Clicking #catalog-more follows cursor 'c2'.
    h.node('catalog-more').dispatch('click');
    await flush();
    const appendReq = h.requests('bridge_panel').at(-1);
    assert.equal(appendReq.message.params.arguments.cursor, 'c2');
    h.result(appendReq, makePage([{ app: 'opencode', session_id: 'oc-2', title: 'OpenCode 2', cwd: 'C:/work/oc2', live: true, last_contact_at: 1000, last_activity_at: 1000 }], { cursor: null, pendingCursorApps: [] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true);
  }

  // 2. Multi-page startup exhaustion (2 pages -> cursor: null) -> subsequent 12s poll with cursor: 'c2' does NOT resurrect #catalog-more;
  //    shrink-to-1-page complete poll resets catalogExhausted (and clears page-2 warnings) so a later growth surfaces #catalog-more again!
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['opencode'] }) });
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage(
      [{ app: 'opencode', session_id: 'oc-2', title: 'OpenCode 2', cwd: 'C:/work/oc2', live: true, last_contact_at: 1000, last_activity_at: 1500 }],
      { cursor: null, pendingCursorApps: [], warnings: ['Page 2 transient warning.'] },
    ));
    await flush();
    await h.bootstrap;

    assert.equal(h.node('catalog-more').hidden, true, '2-page startup finished all pages');
    assert.match(h.node('list-note').textContent, /Page 2 transient warning\./);

    // 12s poll returns page 1 with cursor: 'c2' -> must NOT resurrect #catalog-more!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['opencode'] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true, 'multi-page startup exhaustion must prevent poll from resurrecting #catalog-more');
    assert.match(h.node('list-note').textContent, /Page 2 transient warning\./);

    // Shrink-to-1-page complete poll (cursor: null) resets catalogExhausted AND clears catalogMoreWarnings!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: null, pendingCursorApps: [] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true);
    assert.equal(h.node('list-foot').hidden, true, 'complete poll must clear stale catalogMoreWarnings');
    assert.equal(h.node('list-note').textContent, '');

    // Subsequent growth on 12s poll (cursor: 'c2') now surfaces #catalog-more!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['claude'] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, false, 'after shrink-to-1-page reset, multi-page growth poll must surface #catalog-more');
    assert.equal(h.node('catalog-more').textContent, 'Search more archived conversations');
  }

  // 3. Append exhaustion (>6 pages -> user clicks #catalog-more -> cursor: null) -> subsequent 12s poll does NOT resurrect #catalog-more,
  //    and shrink-to-1-page reset re-enables surfacing on later growth!
  {
    const h = harness();
    h.emit({ jsonrpc: '2.0', id: h.outgoing[0].message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await flush();
    h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['opencode'] }) });
    await flush();
    for (let i = 2; i <= 6; i++) {
      h.result(h.requests('bridge_panel').at(-1), makePage([], { cursor: `c${i + 1}`, pendingCursorApps: ['opencode'] }));
      await flush();
    }
    await h.bootstrap;
    assert.equal(h.node('catalog-more').hidden, false);

    // Click #catalog-more -> page 7 exhausts the catalog (cursor: null).
    h.node('catalog-more').dispatch('click');
    await flush();
    assert.equal(h.requests('bridge_panel').at(-1).message.params.arguments.cursor, 'c7');
    h.result(h.requests('bridge_panel').at(-1), makePage([{ app: 'opencode', session_id: 'oc-7', title: 'OpenCode 7', cwd: 'C:/oc7', live: true, last_contact_at: 1000, last_activity_at: 1200 }], { cursor: null, pendingCursorApps: [] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true);

    // 12s poll returns page 1 with cursor: 'c2' -> must NOT resurrect #catalog-more!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['opencode'] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true, 'append exhaustion must prevent poll from resurrecting #catalog-more');

    // Shrink-to-1-page complete poll resets catalogExhausted.
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: null, pendingCursorApps: [] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, true);

    // Catalog grows again -> 12s poll surfaces #catalog-more!
    h.intervals[0]();
    await flush();
    h.result(h.requests('bridge_panel').at(-1), makePage([clLive, ocLive], { cursor: 'c2', pendingCursorApps: ['opencode'] }));
    await flush();
    assert.equal(h.node('catalog-more').hidden, false, 'after shrink-to-1-page reset from append exhaustion, multi-page poll must surface #catalog-more');
    assert.equal(h.node('catalog-more').textContent, 'Load more conversations');
  }
});
