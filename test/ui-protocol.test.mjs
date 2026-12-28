import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runMcpServer, TOOLS } from '../scripts/mcp.mjs';

function peer(t, executor) {
  const input = new PassThrough(), output = new PassThrough();
  const pending = new Map();
  let nextId = 1, text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    text += chunk;
    for (;;) {
      const end = text.indexOf('\n');
      if (end < 0) return;
      const response = JSON.parse(text.slice(0, end));
      text = text.slice(end + 1);
      const entry = pending.get(response.id);
      if (entry) { clearTimeout(entry.timer); pending.delete(response.id); entry.resolve(response); }
    }
  });
  const done = runMcpServer({ input, output, executor, env: { MULTI_AGENT_BRIDGE_LOG: 'off' } });
  t.after(async () => { input.end(); await done; });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`No ${method} response`)), 3000);
    pending.set(id, { resolve, timer });
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { rpc, notify(method) { input.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); } };
}

async function initialize(client) {
  const response = await client.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'ui-contract-test', version: '1' } });
  assert.deepEqual(response.result.capabilities.resources, {});
  client.notify('notifications/initialized');
}

test('MCP Apps resource is self-contained and only the registered UI URI can be read', async t => {
  let calls = 0;
  const client = peer(t, async () => { calls++; });
  assert.equal((await client.rpc('resources/list', {})).error.code, -32000);
  await initialize(client);
  const listing = await client.rpc('resources/list', {});
  assert.equal(listing.result.resources.length, 1);
  const descriptor = listing.result.resources[0];
  assert.equal(descriptor.uri, 'ui://bridge/thread-panel.html');
  assert.equal(descriptor.mimeType, 'text/html;profile=mcp-app');
  const resource = await client.rpc('resources/read', { uri: descriptor.uri });
  const content = resource.result.contents[0];
  assert.equal(content.uri, descriptor.uri);
  assert.equal(content.mimeType, descriptor.mimeType);
  assert.match(content.text, /<!doctype html>/i);
  assert.match(content.text, /ui\/initialize/);
  assert.doesNotMatch(content.text, /<script[^>]+src=["']https?:|<link[^>]+href=["']https?:/i);
  assert.deepEqual(content._meta.ui.csp.connectDomains, []);
  assert.equal(content._meta['openai/ui'].preferredDisplayMode, 'fullscreen');
  assert.deepEqual(content._meta['openai/ui'].availableDisplayModes, ['inline', 'fullscreen']);
  assert.equal((await client.rpc('resources/read', { uri: '../.mcp.json' })).error.code, -32602);
  assert.equal(calls, 0, 'Reading UI assets must not invoke a send or a service tool.');
});

test('UI helper tools preserve trusted host metadata and reject widget-supplied source IDs', async t => {
  const calls = [];
  const client = peer(t, async (name, args, context) => {
    calls.push({ name, args, metadata: context.metadata });
    assert.ok(context.signal instanceof AbortSignal);
    return { session_id: args.session_id, messages: [], next_cursor: null, has_more: false, warnings: [] };
  });
  await initialize(client);
  const metadata = { thread_id: 'actual-owner', threadId: 'actual-owner' };
  const target = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const response = await client.rpc('tools/call', { name: 'panel_history',
    arguments: { session_id: target, expected_owner_thread_id: metadata.thread_id }, _meta: metadata });
  assert.deepEqual(response.result.structuredContent.messages, []);
  assert.deepEqual(calls[0].metadata, metadata);
  for (const field of ['owner_thread_id', 'thread_id', 'threadId', 'manual']) {
    const invalid = await client.rpc('tools/call', { name: 'panel_send', _meta: metadata,
      arguments: { session_id: target, expected_owner_thread_id: metadata.thread_id, message_id: 'one', message: 'user text', [field]: 'spoofed' } });
    assert.equal(invalid.result.isError, true);
  }
  assert.equal(calls.length, 1);
  for (const name of ['panel_history', 'panel_send', 'panel_retry_notice']) {
    assert.ok(TOOLS.find(tool => tool.name === name).inputSchema.required.includes('expected_owner_thread_id'));
    const cached = { session_id: target,
      ...(name === 'panel_history' ? {} : { message_id: 'one' }), ...(name === 'panel_send' ? { message: 'user text' } : {}) };
    const before = calls.length;
    const stale = await client.rpc('tools/call', { name, arguments: cached, _meta: metadata });
    assert.equal(stale.result.isError, true);
    assert.match(stale.result.content[0].text, /reload the bridge panel/i);
    assert.equal(calls.length, before);
    const args = { ...cached, expected_owner_thread_id: metadata.thread_id };
    const guarded = await client.rpc('tools/call', { name, arguments: args, _meta: metadata });
    assert.ok(!guarded.result.isError);
    assert.deepEqual(calls.at(-1), { name, args, metadata });
  }
  for (const name of ['panel_send', 'panel_retry_notice']) {
    const tool = TOOLS.find(item => item.name === name);
    assert.deepEqual(tool._meta.ui.visibility, ['app']);
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.readOnlyHint, false);
  }
});

test('PR02: the launcher gives the model only live sessions; archived titles and paths reach the panel as UI-only metadata', async t => {
  const { PANEL_CATALOG } = await import('../lib/bridge-service.mjs');
  const live = { session_id: 'live-1', title: 'Live work', cwd: 'C:/work/live', live: true, entrypoint: 'cli', last_activity_at: 2, last_contact_at: null };
  const archived = { session_id: 'old-1', title: 'Private archived plan', cwd: 'C:/secret/archive', live: false, entrypoint: 'cli', last_activity_at: 1, last_contact_at: null };
  const catalog = { sessions: [live, archived], warnings: [], next_cursor: 'scan-more' };
  const client = peer(t, async name => name === 'bridge_panel' ? { owner_thread_id: 'owner', application: 'codex', sessions: [live], warnings: [],
    composer_enter_behavior: 'cmdAlways', [PANEL_CATALOG]: catalog } : null);
  await initialize(client);
  const { result } = await client.rpc('tools/call', { name: 'bridge_panel', arguments: {} });
  assert.doesNotMatch(JSON.stringify([result.content, result.structuredContent]), /Private archived plan|secret|old-1|scan-more/);
  assert.deepEqual(result.structuredContent.sessions, [live]);
  assert.deepEqual(result._meta[PANEL_CATALOG], catalog);
  assert.equal(result._meta.ui.resourceUri, 'ui://bridge/thread-panel.html');
  // Previously issued launch results still resolve to the thread-bound panel.
  for (const uri of ['ui://bridge/panel-v8.html', 'ui://bridge/panel-v7.html', 'ui://bridge/panel-v6.html']) {
    const read = await client.rpc('resources/read', { uri });
    assert.equal(read.result.contents[0].uri, uri); assert.match(read.result.contents[0].text, /multi-agent-bridge\/catalog/);
    assert.match(read.result.contents[0].text, /expected_owner_thread_id/);
  }
});

test('R7-13: runMcpServer test harnesses disable live diagnostics logging by default', async () => {
  const fs = await import('node:fs');
  for (const rel of ['./ui-protocol.test.mjs', './mcp.test.mjs', './mcp-lifecycle.test.mjs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(src, /MULTI_AGENT_BRIDGE_LOG:\s*'off'/, `${rel} must isolate runMcpServer diagnostics with MULTI_AGENT_BRIDGE_LOG: 'off'`);
  }
});
