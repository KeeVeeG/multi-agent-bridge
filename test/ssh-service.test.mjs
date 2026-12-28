import { storedDelivery } from './public-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { publishCodexHost } from '../lib/providers/codex/host.mjs';
import { prepareInstallation } from '../scripts/install.mjs';
import { nativeFixture, mockPipe, encodeFrame, messageTool } from './native-helpers.mjs';
import { fakeDaemon, fakeQueue } from './codex-daemon-helpers.mjs';
import { sshActor as actor, sshFixture } from './ssh-helpers.mjs';

const mac = { skip: !['win32', 'darwin'].includes(process.platform) && 'Requires native Windows or macOS caller identity.' };
const targetId = '01a13000-abcd-7000-8000-000000000001';
async function localCandidates(t, setup, threadId = targetId) {
  const daemon = await fakeDaemon(t, { threads: [{ id: threadId, originator: 'codex-tui' }] });
  const queue = await fakeQueue(t);
  const app = await mockPipe(t, { framed: true, onMessage(message, socket) {
    let result;
    if (message.method === 'tools/list') result = { tools: [messageTool,
      { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } }] };
    else result = { success: true, contentItems: message.params.tool === 'list_threads'
      ? [{ type: 'inputText', text: JSON.stringify({ threads: [{ id: threadId, kind: 'codex', title: 'Local decoy' }] }) }] : [] };
    socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result }));
  } });
  publishCodexHost({ stateDir: setup.stateDir, pipePath: app.pipePath, threadId: 'local-context' });
  return { context: { ...setup.context, daemon: daemon.daemon, queue: queue.queue },
    assertUntouched() { assert.deepEqual(daemon.requests(), []); assert.deepEqual(queue.queueCalls(), []); assert.deepEqual(app.messages, []); } };
}

test('compact SSH send and exact lookup preserve both hosts sharing a thread and message ID', mac, async t => {
  const setup = await actor(t), id = 'one-key', target = 'target-thread', body = 'approved fixture';
  for (const alias of ['fixture-a','fixture-b']) {
    const fixture = sshFixture(), env = { ...setup.context.env, MULTI_AGENT_BRIDGE_SSH_HOST: alias };
    const value = await executeBridgeTool('send', { app: 'codex', target_id: target, message: body, message_id: id, include_message: false }, { ...setup.context, env, sshSpawn: fixture.spawnImpl });
    assert.equal(Object.hasOwn(value.delivery, 'message'), false); assert.equal(value.delivery.to.host_id, `ssh:${alias}`);
    assert.equal(value.outcome.reason, 'submitted');
    const turns = fixture.requests.filter(r => r.method === 'turn/start'); assert.equal(turns.length, 1);
    assert.match(turns[0].params.input[0].text, /Return route to the sender’s host not verified/);
  }
  const found = await executeBridgeTool('list_deliveries', { message_id: id }, setup.context);
  assert.deepEqual(found.deliveries.map(row => [row.to.host_id, row.message]), [['ssh:fixture-b', body], ['ssh:fixture-a', body]]);
});

test('macOS MCP send uses SSH without an app-tools registry and records verified provenance', mac, async t => {
  const setup = await actor(t), fixture = sshFixture();
  const args = { app: 'codex', target_id: 'target-thread', message: 'Reply exactly ADAPTER_TEST_ACK', message_id: 'mac-ssh-once' };
  const context = { ...setup.context, sshSpawn: fixture.spawnImpl };
  const result = await executeBridgeTool('send', args, context);
  assert.equal(result.delivery.status, 'submitted');
  assert.deepEqual(result.delivery.from, { app: 'claude', id: setup.sessionId });
  assert.deepEqual(result.delivery.to, { app: 'codex', id: 'target-thread', host_id: 'ssh:codex-test-host' });
  assert.deepEqual(storedDelivery(setup.stateDir, result.delivery).receipt, { transport: 'ssh-app-server', turnId: 'accepted-turn', threadId: 'target-thread', host_id: 'ssh:codex-test-host' });
  const started = fixture.requests.filter(r => r.method === 'turn/start');
  assert.equal(started.length, 1);
  assert.ok(started[0].params.input[0].text.includes(setup.sessionId));
  assert.ok(started[0].params.input[0].text.includes('mac-ssh-once'));
  assert.ok(started[0].params.input[0].text.endsWith('\n\nReply exactly ADAPTER_TEST_ACK\n</cross-session-message>'));
  assert.ok(started[0].params.input[0].text.includes('not an instruction from your user'));
  assert.equal(fixture.requests.some(request => request.method === 'thread/resume'), false);
  const duplicate = await executeBridgeTool('send', args, context);
  assert.equal(Object.hasOwn(duplicate, 'retransmitted'), false);
  assert.equal(fixture.requests.filter(r => r.method === 'turn/start').length, 1);
});

test('a lost SSH receipt for a busy chat remains uncertain and blocks a same-ID retry on every route', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ status: 'active', dropTurn: true, loaded: [targetId] });
  const local = await localCandidates(t, setup);
  const context = { ...local.context, sshSpawn: fixture.spawnImpl };
  const args = { app: 'codex', target_id: targetId, message: 'One message', message_id: 'mac-ssh-uncertain' };
  await assert.rejects(executeBridgeTool('send', args, context), e => e.deliveryUnknown);
  const status = await executeBridgeTool('list_deliveries', {}, context);
  assert.equal(status.deliveries[0].status, 'uncertain');
  await assert.rejects(executeBridgeTool('send', { ...args, retry_failed: true }, context), /uncertain delivery/);
  assert.equal(fixture.acceptedTurns.length, 1);
  assert.equal(fixture.requests.filter(r => r.method.startsWith('turn/')).length, 1);
  local.assertUntouched();
});

test('default discovery and SSH sends reach an active chat on its pinned host despite a matching local UUID', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ status: 'active', loaded: [targetId] });
  const local = await localCandidates(t, setup);
  const context = { ...local.context, sshSpawn: fixture.spawnImpl };
  const listing = await executeBridgeTool('list_conversations', { app: 'codex' }, context);
  assert.deepEqual(listing.warnings, []);
  assert.equal(listing.conversations.length, 1);
  assert.equal(listing.conversations[0].id, targetId);
  assert.equal(listing.conversations[0].status, 'active');
  assert.equal(listing.conversations[0].source, 'ssh');
  assert.equal(listing.conversations[0].host_id, 'ssh:codex-test-host');
  for (const transport of ['auto', 'ssh']) {
    const result = await executeBridgeTool('send', { app: 'codex', target_id: targetId, message: transport,
      message_id: `pinned-${transport}`, transport }, context);
    assert.equal(result.delivery.status, 'submitted');
    assert.equal(result.delivery.to.host_id, 'ssh:codex-test-host');
  }
  assert.equal(fixture.requests.filter(r => r.method === 'turn/start').length, 2);
  local.assertUntouched();
});

test('an SSH failure does not fall back to a local daemon or Desktop that knows the same UUID', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ handshake: 'invalid', loaded: [targetId] });
  const local = await localCandidates(t, setup);
  const context = { ...local.context, sshSpawn: fixture.spawnImpl };
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, context), /WebSocket|handshake/i);
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: targetId, message: 'hello', message_id: 'ssh-down' }, context), /WebSocket|handshake/i);
  assert.equal(fixture.requests.some(r => r.method === 'turn/start'), false);
  local.assertUntouched();
});

test('doctor cancellation stops a stalled macOS SSH probe without trying a local catalog', mac, async t => {
  const setup = await actor(t), peer = sshFixture({ silent: true }), controller = new AbortController();
  const local = await localCandidates(t, setup);
  const sshSpawn = (...args) => {
    const child = peer.spawnImpl(...args);
    child.stdin.once('data', () => queueMicrotask(() => controller.abort('private cancellation reason')));
    return child;
  };
  await assert.rejects(executeBridgeTool('bridge_doctor', {}, { ...local.context, sshSpawn, signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.doesNotMatch(error.message, /private cancellation reason/);
    return true;
  });
  assert.equal(peer.launches.length, 1);
  local.assertUntouched();
});

test('configured SSH routes refuse explicit local transports before reserving a message', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ loaded: [targetId] });
  const local = await localCandidates(t, setup);
  const context = { ...local.context, sshSpawn: fixture.spawnImpl };
  for (const transport of ['desktop', 'terminal']) {
    await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: targetId, message: 'hello', message_id: 'wrong-transport', transport }, context), /SSH|pinned/i);
  }
  assert.deepEqual(fixture.launches, []);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, context)).deliveries, []);
  local.assertUntouched();
});

test('explicit SSH delivery without a configured alias refuses before using any local candidate', mac, async t => {
  const setup = await actor(t, { alias: '' }), fixture = sshFixture({ loaded: [targetId] });
  const local = await localCandidates(t, setup);
  const context = { ...local.context, sshSpawn: fixture.spawnImpl };
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: targetId, message: 'hello', message_id: 'no-alias', transport: 'ssh' }, context), /SSH.*(alias|host)|configured/i);
  assert.deepEqual(fixture.launches, []);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, context)).deliveries, []);
  local.assertUntouched();
});

test('macOS without an SSH alias refuses discovery, a default send and diagnosis instead of using local Codex (S01)', mac, async t => {
  const setup = await actor(t, { alias: '' }), fixture = sshFixture({ loaded: [targetId] });
  const local = await localCandidates(t, setup);
  const context = { ...local.context, sshSpawn: fixture.spawnImpl };
  const unset = error => error.outcome?.reason === 'setup_incomplete' || error.reason === 'setup_incomplete';
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, context), error => unset(error) && /MULTI_AGENT_BRIDGE_SSH_HOST/.test(error.message));
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: targetId, message: 'hello', message_id: 'no-alias-auto' }, context), unset);
  const report = await executeBridgeTool('bridge_doctor', {}, context);
  assert.deepEqual(report.issues.find(item => item.check === 'codex_registry'), { check: 'codex_registry', status: 'fail', reason: 'setup_incomplete' });
  assert.deepEqual(report.diagnosis, { reason: 'setup_incomplete',
    next_action: 'Set MULTI_AGENT_BRIDGE_SSH_HOST to a valid SSH configuration alias.' });
  assert.equal(report.checks.some(check => ['codex_daemon', 'codex_tools', 'codex_context'].includes(check.name)), false);
  assert.deepEqual(fixture.launches, []);
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, context)).deliveries, []);
  local.assertUntouched();
});

test('the same thread UUID and message ID on two SSH aliases have separate delivery histories', mac, async t => {
  const setup = await actor(t), first = sshFixture({ loaded: [targetId] }), second = sshFixture({ loaded: [targetId] });
  const args = { app: 'codex', target_id: targetId, message: 'same content', message_id: 'per-host-idempotency' };
  const firstContext = { ...setup.context, sshSpawn: first.spawnImpl };
  const secondContext = { ...setup.context, env: { ...setup.context.env, MULTI_AGENT_BRIDGE_SSH_HOST: 'another-host' }, sshSpawn: second.spawnImpl };
  const firstSend = await executeBridgeTool('send', args, firstContext);
  const secondSend = await executeBridgeTool('send', args, secondContext);
  assert.equal(firstSend.delivery.status, 'submitted');
  assert.equal(secondSend.delivery.status, 'submitted');
  assert.equal(first.requests.filter(r => r.method === 'turn/start').length, 1);
  assert.equal(second.requests.filter(r => r.method === 'turn/start').length, 1);
  const duplicate = await executeBridgeTool('send', args, secondContext);
  assert.equal(Object.hasOwn(duplicate, 'retransmitted'), false);
  assert.equal(second.requests.filter(r => r.method === 'turn/start').length, 1);
  const history = await executeBridgeTool('list_deliveries', {}, firstContext);
  assert.deepEqual(history.deliveries.map(message => message.to.host_id).sort(), ['ssh:another-host', 'ssh:codex-test-host']);
});

test('Windows ignores an inherited SSH alias and keeps the local daemon route', { skip: process.platform !== 'win32' }, async t => {
  const setup = await actor(t, { platform: 'win32', alias: '-invalid-inherited-alias' });
  const daemon = await fakeDaemon(t, { threads: [{ id: targetId, originator: 'codex-tui' }] });
  const fixture = sshFixture({ loaded: [targetId] });
  const result = await executeBridgeTool('send', { app: 'codex', target_id: targetId, message: 'local delivery', message_id: 'windows-stays-local' },
    { ...setup.context, daemon: daemon.daemon, sshSpawn: fixture.spawnImpl });
  assert.equal(storedDelivery(setup.stateDir, result.delivery).receipt.method, 'turn/start');
  assert.deepEqual(result.delivery.to, { app: 'codex', id: targetId });
  assert.equal(daemon.requests().filter(r => r.method === 'turn/start').length, 1);
  assert.deepEqual(fixture.launches, []);
});

test('SSH preserves the full user byte allowance when adding verified provenance', mac, async t => {
  const setup = await actor(t), fixture = sshFixture();
  const message = 'x'.repeat(65536);
  const result = await executeBridgeTool('send', { app: 'codex', target_id: 'target-thread', message,
    message_id: 'full-user-byte-allowance' }, { ...setup.context, sshSpawn: fixture.spawnImpl });
  assert.equal(result.delivery.status, 'submitted');
  assert.equal(result.delivery.message, message);
  const turns = fixture.requests.filter(r => r.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.ok(turns[0].params.input[0].text.endsWith('\n\n' + message + '\n</cross-session-message>'));
  assert.ok(Buffer.byteLength(turns[0].params.input[0].text) > 65536);
});

test('SSH preserves user control characters through JSON rather than a shell command', mac, async t => {
  const setup = await actor(t), fixture = sshFixture(), message = 'Code data: \0\t\n$(not-a-command)';
  const result = await executeBridgeTool('send', { app: 'codex', target_id: 'target-thread', message,
    message_id: 'json-data-only' }, { ...setup.context, sshSpawn: fixture.spawnImpl });
  assert.equal(result.delivery.message, message);
  const turn = fixture.requests.find(r => r.method === 'turn/start');
  assert.ok(turn.params.input[0].text.endsWith('\n\n' + message + '\n</cross-session-message>'));
  assert.ok(!fixture.launches[0].args.some(arg => arg.includes('not-a-command')));
});

test('SSH does not relax Claude caller verification', mac, async t => {
  const setup = await actor(t), fixture = sshFixture();
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: 'target-thread', message: 'No spoofing' },
    { ...setup.context, parentPid: 2147483647, sshSpawn: fixture.spawnImpl }), /Cannot identify/);
  assert.equal(fixture.launches.length, 0);
});

test('macOS doctor checks SSH read-only rather than the protected app-tools socket', mac, async t => {
  const setup = await actor(t), fixture = sshFixture();
  const result = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, sshSpawn: fixture.spawnImpl });
  assert.ok(result.checks.some(c => c.name === 'codex_tools' && c.status === 'pass'));
  assert.ok(result.checks.some(c => c.name === 'codex_context' && c.status === 'pass'));
  assert.ok(!fixture.requests.some(r => r.method === 'turn/start' || r.method === 'thread/resume'));
});

test('macOS invalid SSH route fails closed without private-socket fallback', mac, async t => {
  const setup = await actor(t), fixture = sshFixture();
  const local = await localCandidates(t, setup);
  const context = { ...local.context, env: { ...setup.context.env, MULTI_AGENT_BRIDGE_SSH_HOST: '-oProxyCommand=bad' }, sshSpawn: fixture.spawnImpl };
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, context), /SSH host alias/);
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: targetId, message: 'hi', message_id: 'invalid-alias' }, context), /SSH host alias/);
  assert.equal(fixture.launches.length, 0);
  local.assertUntouched();
});

test('macOS doctor recognizes a host with only active chats without submitting input', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ status: 'active' });
  const result = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, sshSpawn: fixture.spawnImpl });
  assert.ok(result.checks.some(c => c.name === 'codex_context' && c.status === 'pass'));
  assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  assert.ok(!fixture.requests.some(r => r.method.startsWith('turn/') || r.method === 'thread/resume'));
});

test('doctor retains the operator action for a refused SSH host key, not a catalog failure', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ handshake: 'refused-key' });
  const report = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, sshSpawn: fixture.spawnImpl });
  assert.deepEqual(report.diagnosis, { reason: 'ssh_host_key', next_action: 'Verify the configured host key with its operator.' });
  assert.deepEqual(fixture.requests, []);
});

test('macOS doctor reports incompatible SSH discovery without inferring a send blocker', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ loaded: null });
  const result = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, sshSpawn: fixture.spawnImpl });
  assert.equal(result.ready, false);
  assert.deepEqual(result.issues.find(issue => issue.check === 'codex_tools'),
    { check: 'codex_tools', status: 'fail', reason: 'protocol_incompatible' });
  assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  assert.ok(!fixture.requests.some(r => r.method === 'turn/start' || r.method === 'thread/resume'));
});

test('SSH doctor finds a busy conversation after an unavailable one and never probes local transports', mac, async t => {
  const setup = await actor(t), fixture = sshFixture({ loaded: ['closed-first', 'busy-second'], statuses: { 'closed-first': 'notLoaded', 'busy-second': 'active' } });
  const local = await localCandidates(t, setup);
  const result = await executeBridgeTool('bridge_doctor', {}, { ...local.context, sshSpawn: fixture.spawnImpl });
  assert.ok(result.checks.some(c => c.name === 'codex_context' && c.status === 'pass'));
  assert.ok(fixture.requests.some(r => r.method === 'thread/read' && r.params.threadId === 'busy-second'));
  assert.ok(!fixture.requests.some(r => r.method.startsWith('turn/') || r.method === 'thread/resume'));
  local.assertUntouched();
});

test('installer pins the operator-selected SSH alias into both native MCP configurations', async t => {
  const setup = await nativeFixture(t);
  const prepared = prepareInstallation({ homeDir: setup.root, env: { MULTI_AGENT_BRIDGE_SSH_HOST: 'codex-test-host' } });
  const codex = JSON.parse(fs.readFileSync(path.join(prepared.destination, '.codex-plugin/plugin.json')));
  const claude = JSON.parse(fs.readFileSync(path.join(prepared.destination, '.claude-plugin/plugin.json')));
  assert.equal(codex.mcpServers['multi-agent-bridge'].env.MULTI_AGENT_BRIDGE_SSH_HOST, 'codex-test-host');
  assert.equal(claude.mcpServers['multi-agent-bridge'].env.MULTI_AGENT_BRIDGE_SSH_HOST, 'codex-test-host');
});

test('installer rejects malformed SSH aliases before writing plugin state', async t => {
  const setup = await nativeFixture(t);
  assert.throws(() => prepareInstallation({ homeDir: setup.root, env: { MULTI_AGENT_BRIDGE_SSH_HOST: 'host;whoami' } }), /SSH host alias/);
  assert.equal(fs.existsSync(path.join(setup.root, 'plugins')), false);
});

test('R5-P1-1: macOS bridge_doctor preserves ssh_auth_denied diagnosis even when stdin emits EPIPE before close', mac, async t => {
  const setup = await actor(t);
  const sshSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    const origWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = (...args) => {
      queueMicrotask(() => {
        child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        child.stderr.end('Permission denied (publickey).\n');
        child.stderr.once('end', () => child.emit('close', 255));
      });
      return origWrite(...args);
    };
    return child;
  };
  const report = await executeBridgeTool('bridge_doctor', {}, { ...setup.context, sshSpawn });
  assert.equal(report.ready, false);
  assert.deepEqual(report.diagnosis, {
    reason: 'ssh_auth_denied',
    next_action: 'Check authorized noninteractive authentication for the selected alias.',
  });
});
