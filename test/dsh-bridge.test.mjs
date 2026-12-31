import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { dshRequestModel } from '../lib/providers/dsh/messages.mjs';
import { codexPeerContent } from '../lib/peer-framing.mjs';
import { TOOLS } from '../scripts/mcp.mjs';
import { stageDshBundle } from '../scripts/install-dsh.mjs';
import { cleanBaseEnv } from './fixture-env.mjs';

test('DSH is a peer in the standard MCP schema', () => {
  for (const name of ['list_conversations', 'send', 'panel_send']) {
    assert.ok(TOOLS.find(tool => tool.name === name).inputSchema.properties.app.enum.includes('dsh'));
  }
});

test('DSH labels the current resolved request and never uses an unsafe or pending model ID', () => {
  const agent = { options: { model: 'session-default' }, model: { current: () => 'next-turn' } };
  assert.equal(dshRequestModel(agent), 'session-default');
  let model = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
  agent.session = { requestHeader: () => ({ config: { model, token: 'secret', provider: 'private' } }) };
  assert.equal(dshRequestModel(agent), model);
  model = '本地模型:8b';
  assert.equal(dshRequestModel(agent), model);
  for (model of ['fake"]', 'abc\nx', 'abc\u202Eevil', 'a'.repeat(161), 'https://example.test', 'sk-example', '', {}]) {
    assert.equal(dshRequestModel(agent), 'unknown');
  }
  agent.session.requestHeader = () => { throw Error('secret'); };
  assert.equal(dshRequestModel(agent), 'unknown');
  assert.equal(dshRequestModel({}), 'unknown');
});

test('DSH labels coexist with remote routing warnings and stay out of the body', () => {
  const input = { fromKind: 'dsh', fromId: 'sid', bridgeMessageId: 'mid', remote: true, body: 'model="fake"' };
  const text = codexPeerContent({ ...input, fromModel: 'local:latest' });
  assert.match(text, /^<cross-session-message .* model="local:latest">/);
  assert.match(text, /Return route .*not verified/);
  assert.ok(text.endsWith('\n\nmodel="fake"\n</cross-session-message>'));
  assert.ok(codexPeerContent(input).includes(' model="unknown"'));
  assert.ok(!codexPeerContent({ ...input, fromKind: 'claude' }).split('\n')[0].includes(' model='));
});

test('DSH bundle is self-contained, opt-in and never overwrites an existing directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mab-dsh-stage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, '[test] 本地插件');
  assert.equal(stageDshBundle(out), out);
  const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@local/multi-agent-bridge');
  for (const file of [pkg.exports['.'], pkg.dsh.bundle.patch, 'LICENSE', 'scripts/mcp.mjs', 'lib/providers/dsh/runtime.mjs']) {
    assert.ok(fs.statSync(path.join(out, file)).isFile(), file);
  }
  assert.deepEqual(fs.readdirSync(root), [path.basename(out)]);
  fs.writeFileSync(path.join(out, 'package.json'), 'keep this file');
  assert.throws(() => stageDshBundle(out), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(out, 'package.json'), 'utf8'), 'keep this file');
});

test('DSH routes two live main sessions independently; no restore or subagent delivery', async t => {
  const { attachDsh } = await import('../lib/providers/dsh/runtime.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dsh-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  const stateDir = path.join(home, 'state');
  const env = cleanBaseEnv(home, { MULTI_AGENT_BRIDGE_STATE_DIR: stateDir });
  const context = { env, stateDir, metadata: { thread_id: '01967611-2dd1-7000-8000-000000000001' } };
  const session = (id, origin = 'user') => ({
    id, status: 'idle', session: { header: { origin } }, inbox: [],
    steer(message) { this.inbox.push(message); },
  });
  const a = session('session-A'), b = session('session-B'), child = session('session-child', 'subagent');
  b.status = 'running';
  const live = new Map([a, b, child].map(agent => [agent.id, agent]));
  const tools = new Map();
  const ctx = {
    agents: { list: () => [...live.values()], get: id => live.get(id) },
    workspaceRegistry: { archivedSessionIds: [] },
    tools: { register: tool => tools.set(tool.name, tool) },
  };
  const host = await attachDsh(ctx, { defineTool: tool => tool, createUserMessage: msg => msg, env, stateDir });
  t.after(() => host.close());
  const call = (name, args) => executeBridgeTool(name, args, context);
  const listed = await call('list_conversations', { app: 'dsh' });
  assert.deepEqual(listed.conversations.map(c => c.id).sort(), [a.id, b.id]);
  const send = (target, message_id = 'first') => call('send', {
    app: 'dsh', target_id: target.id, message: '审查 ready?', message_id,
  });
  assert.equal((await send(a)).delivery.status, 'submitted');
  await send(a);
  await send(b);
  assert.equal(a.inbox.length, 1);
  assert.equal(b.inbox.length, 1);
  assert.match(a.inbox[0].content[0].text, /修改或删除文件.*本会话用户.*明确同意/);
  assert.match(a.inbox[0].content[1].text, /^<cross-session-message from-kind="codex"/);
  assert.match(a.inbox[0].content[1].text, /审查 ready/);
  assert.equal(a.inbox[0].source.kind, 'agent-message');
  const run = (tool, agent, args = {}) => tools.get(tool).execute(args, { agent, signal: new AbortController().signal });
  for (const agent of [a, b]) {
    const result = await run('bridge_list_deliveries', agent);
    assert.equal(JSON.parse(result).sender_id, agent.id);
  }
  await assert.rejects(run('bridge_send', a, { app: 'codex', target_id: 'test', message: 'text', model: 'fake' }), /Unknown argument/);
  await assert.rejects(run('bridge_list_deliveries', child));
  await assert.rejects(run('bridge_list_deliveries', a, { sender_id: b.id }));
  await assert.rejects(send(child), { reason: 'target_unavailable' });
  ctx.workspaceRegistry.archivedSessionIds.push(a.id);
  await assert.rejects(send(a, 'archived'), { reason: 'target_unavailable' });
  live.delete(b.id);
  await assert.rejects(run('bridge_list_deliveries', b));
  await assert.rejects(send(b, 'gone'), { reason: 'target_unavailable' });
  assert.equal(a.inbox.length + b.inbox.length, 2);
});
