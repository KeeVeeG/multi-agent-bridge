import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import { nativeFixture } from './native-helpers.mjs';
import { beforeWrite } from '../lib/call-time.mjs';
import path from 'node:path';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { WRITE_RESERVE_MS } from '../lib/call-time.mjs';
import { outcome } from '../lib/outcome.mjs';
import { readEnvLast, runMcpServer } from '../scripts/mcp.mjs';

// Promise.withResolvers is not available on the supported Node 20 runtime.
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const notification = (method, params) => request(undefined, method, params);
const tool = (id, name, args, extra) => request(id, 'tools/call', { name, arguments: args, ...extra });
const send = id => tool(id, 'send', { app: 'codex', target_id: 'fixture', message: String(id) });

function server(t, executor = () => assert.fail('unexpected executor call'), { holdOutput = false, env = { MULTI_AGENT_BRIDGE_LOG: 'off', CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), randomUUID()) }, platform } = {}) {
  const input = new PassThrough();
  const replies = [];
  let buffer = '';
  let writes = 0;
  let release;
  let holdNext = holdOutput;
  const output = new Writable({ highWaterMark: 1, write(chunk, encoding, callback) {
    writes++;
    const consume = () => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        replies.push(JSON.parse(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);
        output.emit('reply');
      }
      callback();
    };
    if (holdNext) { holdNext = false; release = consume; }
    else consume();
  } });
  const done = runMcpServer({ input, output, executor, env: { MULTI_AGENT_BRIDGE_LOG: 'off', ...env }, ...(platform !== undefined ? { platform } : {}) });
  t.after(async () => {
    if (input.listenerCount('error')) input.destroy(new Error('test teardown'));
    await done;
  });
  const write = (...messages) => input.write(`${messages.map(message => JSON.stringify(message)).join('\n')}\n`);
  async function waitFor(find) {
    const signal = AbortSignal.timeout(WRITE_RESERVE_MS);
    let result;
    while (!(result = find())) await once(output, 'reply', { signal });
    return result;
  }
  async function initialize(protocolVersion = '2025-11-25') {
    write(request('init', 'initialize', { protocolVersion }), notification('notifications/initialized'));
    return (await waitFor(() => replies.find(reply => reply.id === 'init'))).result;
  }
  return { input, output, replies, write, done, initialize, waitFor, writes: () => writes,
    stall: () => { holdNext = true; }, release: () => release(),
    response: id => waitFor(() => replies.find(reply => reply.id === id)) };
}

test('MCP catalogs, resources, and tools progress while sends retain order', async t => {
  const held = deferred();
  const started = deferred();
  t.after(() => held.resolve());
  const calls = [];
  const client = server(t, async (name, args) => {
    calls.push(args.message ?? name);
    if (args.message === 'first') { started.resolve(); await held.promise; }
    return {};
  });
  await client.initialize();
  client.write(send('first'));
  await started.promise;
  client.write(send('second'), send('third'), request('ping', 'ping'), request('tools', 'tools/list'),
    request('resources', 'resources/list'), request('read', 'resources/read', { uri: 'ui://bridge/thread-panel.html' }),
    tool('read-only', 'list_deliveries'));
  assert.deepEqual((await client.response('ping')).result, {});
  const [tools, resources, read, readOnly] = await Promise.all(['tools', 'resources', 'read', 'read-only'].map(client.response));
  assert.ok(tools.result.tools.length);
  assert.equal(read.result.contents[0].uri, resources.result.resources[0].uri);
  assert.deepEqual(readOnly.result.structuredContent, {});
  assert.deepEqual(calls, ['first', 'list_deliveries']);
  held.resolve();
  await client.response('third');
  assert.deepEqual(calls, ['first', 'list_deliveries', 'second', 'third']);
});

for (const disconnect of ['stdin EOF', 'stdin error', 'stdout error']) {
  test(`MCP ${disconnect} aborts all running requests and discards queued sends`, async t => {
    const held = deferred();
    t.after(() => held.resolve());
    const started = [];
    const client = server(t, async (name, args, { signal }) => {
      started.push({ name, message: args.message, signal });
      await held.promise;
      return {};
    });
    await client.initialize();
    client.write(send('running'), send('queued'), tool('reading', 'list_deliveries'), request('ready', 'ping'));
    assert.deepEqual((await client.response('ready')).result, {});
    await turn();
    if (disconnect === 'stdin EOF') client.input.end();
    else (disconnect === 'stdin error' ? client.input : client.output).destroy(new Error('test disconnect'));
    await turn();
    assert.equal(started.find(call => call.message === 'running')?.signal.aborted, true, 'running send aborts before it settles');
    assert.deepEqual(started.map(call => call.message ?? call.name).sort(), ['list_deliveries', 'running']);
    assert.ok(started.every(call => call.signal.aborted));
    await client.done;
    held.resolve();
    await turn();
    assert.deepEqual(client.replies.map(reply => reply.id), ['init', 'ready']);
    assert.equal(started.length, 2);
  });
}

test('a queued send expires at the production deadline even while the earlier send is held', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = deferred();
  const started = deferred();
  t.after(() => held.resolve());
  const calls = [];
  const client = server(t, async (name, args) => { calls.push(args.message); started.resolve(); await held.promise; return {}; });
  await client.initialize();
  client.write(send('held'));
  await started.promise;
  client.write(send('expired'), request('ready', 'ping'));
  assert.deepEqual((await client.response('ready')).result, {}, 'the server received the queued send');
  t.mock.timers.tick(55_000); // Independent of production policy: a 65 s deadline exceeds the host budget.
  await turn();
  const expired = client.replies.find(reply => reply.id === 'expired');
  assert.equal(expired?.result.isError, true);
  const machine = { outcome: outcome('deadline') };
  assert.deepEqual(JSON.parse(expired.result.content[1].text), machine);
  assert.deepEqual(expired.result._meta['multi-agent-bridge/outcome'], machine);
  assert.deepEqual(calls, ['held']);
  held.resolve();
  await client.response('held');
  assert.deepEqual(calls, ['held']);
});

for (const [limit, count, size] of [['request count', 64, 0], ['UTF-8 bytes', 4, 630_000]]) {
  test(`MCP rejects work beyond the ${limit} bound and reopens capacity after cancellation`, async t => {
    const held = deferred();
    t.after(() => held.resolve());
    const calls = [];
    const client = server(t, async (name, args) => { calls.push(args.message); await held.promise; return {}; });
    await client.initialize();
    const work = id => ({ ...send(id), params: { ...send(id).params, _meta: { padding: '界'.repeat(size) } } });
    for (let i = 0; i <= count; i++) client.write(work(i));
    const excess = await client.response(count);
    assert.equal(excess.error.code, -32000);
    assert.deepEqual(excess.error.data, { outcome: outcome('server_busy') });
    await turn();
    assert.deepEqual(calls, ['0']);
    client.write(notification('notifications/cancelled', { requestId: 1 }), work(count));
    held.resolve();
    await client.waitFor(() => client.replies.filter(reply => reply.id === count)[1]);
    assert.deepEqual(calls, [0, ...Array.from({ length: count - 1 }, (_, i) => i + 2)].map(String));
  });
}

test('MCP stops consuming lines on stdout backpressure and resumes only after drain', async t => {
  const calls = [];
  const client = server(t, async name => { calls.push(name); return {}; }, { holdOutput: true });
  client.write(request('init', 'initialize', { protocolVersion: '2025-11-25' }), notification('notifications/initialized'),
    tool('read', 'list_deliveries'));
  client.write(request('ping', 'ping'));
  await turn();
  assert.equal(client.writes(), 1, 'first write reached the stalled peer');
  assert.deepEqual(calls, [], 'a request already in the input chunk must still wait for drain');
  client.release();
  await client.response('read');
  assert.deepEqual((await client.response('ping')).result, {});
  assert.deepEqual(calls, ['list_deliveries']);
});

test('concurrent completions do not inflate the writable backlog when stdout is blocked', async t => {
  const held = deferred();
  t.after(() => held.resolve());
  const calls = [];
  const client = server(t, async (name, args) => { calls.push(args.limit); await held.promise; return {}; });
  await client.initialize();
  client.write(tool('one', 'list_deliveries', { limit: 1 }), tool('two', 'list_deliveries', { limit: 2 }), request('ready', 'ping'));
  await client.response('ready');
  assert.deepEqual(calls, [1, 2]);
  client.stall();
  client.write(request('stalled', 'ping'));
  await turn();
  const pendingWrite = client.output.writableLength;
  assert.ok(pendingWrite > 0);
  held.resolve();
  await turn();
  assert.equal(client.output.writableLength, pendingWrite, 'only the blocked write is in the stream buffer');
  client.release();
  await Promise.all(['stalled', 'one', 'two'].map(client.response));
});

test('MCP reserves message rows until drain and cancels queued reads before dispatch', async t => {
  let started = 0, serialized = 0;
  const client = server(t, () => {
    started++;
    // Count conversion to MCP text, without allocating 100 full messages per page.
    return { toJSON(key) { if (!key) serialized++; return { deliveries: [] }; } };
  });
  await client.initialize();
  client.stall();
  client.write(...Array.from({ length: 64 }, (_, id) => tool(id, 'list_deliveries', { limit: 100 })));
  await turn();
  assert.ok(client.output.writableLength > 0);
  assert.deepEqual([started, serialized], [2, 2]);
  client.write(notification('notifications/cancelled', { requestId: 2 }));
  await turn();
  client.release();
  await client.response(63);
  assert.equal(started, 63);
  assert.equal(serialized, 63);
  assert.ok(!client.replies.some(reply => reply.id === 2));
  assert.ok(client.replies.slice(1).every(reply => reply.result?.structuredContent?.deliveries.length === 0));
});

test('MCP message row pressure leaves control and mutations independent and preserves small batches', async t => {
  const held = deferred(), calls = [];
  t.after(() => held.resolve());
  const client = server(t, async (name, args) => {
    calls.push(args.message ?? args.limit);
    if (args.limit === 100) await held.promise;
    return {};
  });
  await client.initialize('2025-03-26');
  const page = id => tool(id, 'list_deliveries', { limit: 100 });
  client.write(page(1), page(2), page(3), send('once'), notification('notifications/cancelled', { requestId: 3 }),
    request('ready', 'ping'));
  await client.response('ready');
  await client.response('once');
  assert.deepEqual(calls, [100, 100, 'once']);
  held.resolve();
  await Promise.all([client.response(1), client.response(2)]);
  client.write([page(4), page(5), page(6), send('skip')]);
  const busy = await client.waitFor(() => client.replies.find(Array.isArray));
  assert.ok(busy.length === 4 && busy.every(reply => reply.error?.data?.outcome?.reason === 'server_busy'));
  client.write(Array.from({ length: 64 }, (_, id) => tool(id, 'list_deliveries', { limit: 1 })));
  const replies = await client.waitFor(() => client.replies.filter(Array.isArray)[1]);
  assert.equal(replies.length, 64);
  assert.deepEqual(calls, [100, 100, 'once', ...Array(64).fill(1)]);
  assert.ok(!client.replies.some(reply => reply.id === 3));
});

test('MCP history and deliveries share row capacity and queued reads retain the receipt deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = deferred(), calls = [];
  t.after(() => held.resolve());
  const client = server(t, async name => { calls.push(name); await held.promise; return {}; });
  await client.initialize();
  client.write(tool('history', 'panel_history', { expected_owner_thread_id: 'owner', session_id: 'peer' }),
    tool('full', 'list_deliveries', { limit: 100 }), tool('expired', 'list_deliveries'), request('ready', 'ping'));
  await client.response('ready');
  t.mock.timers.tick(55_000);
  await turn();
  const expired = client.replies.find(reply => reply.id === 'expired');
  assert.deepEqual(expired?.result?._meta?.['multi-agent-bridge/outcome'], { outcome: outcome('deadline') });
  held.resolve();
  await Promise.all([client.response('history'), client.response('full')]);
  assert.deepEqual(calls, ['panel_history', 'list_deliveries']);
});

test('MCP validates params before method dispatch, including control messages', async t => {
  const client = server(t);
  client.write(request('early-ping', 'ping', null), request('invalid-init', 'initialize', []),
    request('init', 'initialize', { protocolVersion: '2025-11-25' }), notification('notifications/initialized', []),
    request('not-ready', 'tools/list'), notification('notifications/initialized'));
  assert.equal((await client.response('early-ping')).error.code, -32602);
  assert.equal((await client.response('invalid-init')).error.code, -32602);
  assert.equal((await client.response('not-ready')).error.code, -32000);
  for (const method of ['ping', 'tools/list', 'resources/list', 'resources/read', 'tools/call', 'unknown']) {
    for (const [id, params] of [[1, null], [2, []], [3, 'string'], [4, false], [5, 1]]) {
      client.write(request(`${method}-${id}`, method, params));
      const { error } = await client.response(`${method}-${id}`);
      assert.equal(error.code, -32602);
      if (method === 'tools/call') assert.deepEqual(error.data, { outcome: outcome('invalid_argument') });
    }
  }
  client.write(request('ready', 'ping'));
  assert.deepEqual((await client.response('ready')).result, {});
});

test('MCP 2025-03-26 batches return one array, omit notifications, and apply normal validation', async t => {
  const client = server(t);
  client.write([request('before', 'ping')]);
  assert.equal((await client.response(null)).error.code, -32600);
  assert.equal((await client.initialize('2025-03-26')).protocolVersion, '2025-03-26');
  client.write([request('ping', 'ping'), notification('noop'), false, request('list', 'tools/list'),
    request('bad-ping', 'ping', [])]);
  const replies = await client.waitFor(() => client.replies.find(Array.isArray));
  assert.deepEqual(replies.map(reply => [reply.id, reply.error?.code]),
    [['ping', undefined], [null, -32600], ['list', undefined], ['bad-ping', -32602]]);
  assert.deepEqual(replies[0].result, {});
  assert.ok(replies[2].result.tools.length);
  client.write([], [notification('noop')], request('after', 'ping'));
  await client.response('after');
  assert.deepEqual(client.replies.slice(3).map(reply => [reply.id, reply.error?.code]), [[null, -32600], ['after', undefined]]);
});

for (const version of ['2024-11-05', '2025-06-18', '2025-11-25']) {
  test(`MCP ${version} refuses batches without running a member`, async t => {
    const client = server(t);
    assert.equal((await client.initialize(version)).protocolVersion, version);
    client.write([tool('tool', 'list_deliveries'), request('inner', 'ping')], request('outside', 'ping'));
    await client.response('outside');
    assert.deepEqual(client.replies.slice(1).map(reply => [reply.id, reply.error?.code]), [[null, -32600], ['outside', undefined]]);
  });
}

test('an oversized 2025-03-26 batch gets one busy response array with the original IDs', async t => {
  const client = server(t);
  await client.initialize('2025-03-26');
  const messages = Array.from({ length: 65 }, (_, id) => tool(id, 'list_deliveries'));
  client.write([...messages, notification('noop')]);
  const replies = await client.waitFor(() => client.replies.find(Array.isArray));
  assert.deepEqual(replies.map(reply => [reply.id, reply.error.code, reply.error.data.outcome.reason]),
    messages.map(({ id }) => [id, -32000, 'server_busy']));
});

test('a busy MCP batch still cancels an outstanding send before it can write', async t => {
  const held = deferred(), started = deferred();
  t.after(() => held.resolve());
  let writes = 0;
  const client = server(t, async (_name, _args, { signal }) => {
    started.resolve();
    await held.promise;
    beforeWrite(signal);
    writes++;
    return {};
  }, { env: { MULTI_AGENT_BRIDGE_LOG: 'off', CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), randomUUID()) } });
  await client.initialize('2025-03-26');
  client.write(send('pending'));
  await started.promise;
  client.write([...Array.from({ length: 64 }, (_, id) => request(id, 'ping')),
    notification('notifications/cancelled', { requestId: 'pending' })]);
  const replies = await client.waitFor(() => client.replies.find(Array.isArray));
  assert.equal(replies.length, 64);
  assert.ok(replies.every(reply => reply.error?.data?.outcome?.reason === 'server_busy'));
  held.resolve();
  await turn();
  assert.equal(writes, 0);
  assert.ok(!client.replies.some(reply => reply.id === 'pending'));
});

test('invalid UTF-8 cannot build an unbounded error queue behind a blocked MCP reply', async t => {
  const held = deferred(), started = deferred();
  t.after(() => held.resolve());
  let pending;
  const client = server(t, async (_name, _args, { signal }) => {
    pending = signal;
    started.resolve();
    await held.promise;
    beforeWrite(signal);
    assert.fail('blocked send reached its write');
  }, { env: { MULTI_AGENT_BRIDGE_LOG: 'off', CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), randomUUID()) } });
  await client.initialize();
  client.write(send('pending'));
  await started.promise;
  client.stall();
  client.write(request('blocked', 'ping'));
  await turn();
  client.input.write(Buffer.from([0xff, 10]));
  await turn();
  assert.equal(pending.reason?.code, 'BRIDGE_OUTPUT_BUSY');
  assert.doesNotMatch(pending.reason.message, /retry/i);
  held.resolve();
  client.release();
  assert.equal((await client.response(null)).error.code, -32700);
  const { result } = await client.response('pending');
  assert.deepEqual(JSON.parse(result.content[1].text).outcome, outcome('server_busy'));
  assert.match(result.content[0].text, /Message not sent.*Retry the same call/);
});

test('MCP shutdown tolerates a late output error while the final reply is still buffered', async t => {
  const client = server(t, undefined, { holdOutput: true });
  client.write(request('pending', 'ping'));
  await turn();
  assert.ok(client.output.writableLength > 0);
  client.input.end();
  await client.done;
  assert.doesNotThrow(() => client.output.emit('error', Object.assign(new Error(), { code: 'EPIPE' })));
  client.release();
});

for (const action of ['cancel', 'EOF', 'work before cancellation']) test('backpressure does not hide ' + action + ' from a pending write', async t => {
  const held = deferred(), started = deferred(); let writes = 0;
  t.after(() => held.resolve());
  const client = server(t, async (name, args, { signal }) => {
    started.resolve(); await held.promise; beforeWrite(signal); writes++; return {};
  });
  await client.initialize(); client.write(send('pending')); await started.promise;
  client.stall(); client.write(request('blocked', 'ping')); await turn();
  if (action === 'EOF') client.input.end();
  else {
    if (action === 'work before cancellation') client.write(request('more-work', 'ping'));
    client.write(notification('notifications/cancelled', { requestId: 'pending' }));
  }
  await turn(); held.resolve(); await turn(); client.release();
  assert.equal(writes, 0);
});

test('admission binds a queued parent-only Claude window, including a missing registration (A201)', async t => {
  const fixture = await nativeFixture(t), registry = path.join(fixture.root, 'sessions');
  fs.mkdirSync(registry);
  const file = path.join(registry, process.ppid + '.json');
  const register = sessionId => fs.writeFileSync(file, JSON.stringify({ sessionId, pid: process.ppid, entrypoint: 'cli', procStart: '123', pidDomain: 'fixture',
    messagingSocketPath: process.platform === 'win32' ? '\\\\.\\pipe\\fixture' : '/tmp/fixture.sock' }));
  register('A');
  const seen = [], started = deferred(), hold = deferred(); t.after(() => hold.resolve());
  const client = server(t, async (_, args, ctx) => { seen.push(ctx.callerSessionId); if (seen.length === 1) { started.resolve(); await hold.promise; } return {}; },
    { env: { MULTI_AGENT_BRIDGE_REGISTRY_DIR: registry, MULTI_AGENT_BRIDGE_DAEMON: 'off' } });
  await client.initialize(); client.write(send('held')); await started.promise;
  client.write(send('bound'), request('seen-a', 'ping')); await client.response('seen-a');
  fs.unlinkSync(file); client.write(send('missing'), request('seen-none', 'ping')); await client.response('seen-none');
  register('B'); hold.resolve(); await client.response('missing');
  assert.deepEqual(seen, ['A', 'A', null]);
});

test('R4-P2#6: stop() waits for receiver.close() handoff before calling stopProcessProbe()', async t => {
  // Structural invariant across all platforms: stopProcessProbe() runs only after receiver.close() settles.
  const source = fs.readFileSync(new URL('../scripts/mcp.mjs', import.meta.url), 'utf8');
  const stopMatch = source.match(/function stop\(\) \{[\s\S]*?\n  \}/);
  assert.ok(stopMatch, 'scripts/mcp.mjs must define stop()');
  const stopBody = stopMatch[0];
  const closeIdx = stopBody.indexOf('receiver.close()');
  const probeIdx = stopBody.indexOf('stopProcessProbe()');
  assert.ok(closeIdx > 0 && probeIdx > closeIdx, 'stopProcessProbe() must run after receiver.close() settles');

  // Behavioral end-to-end verification on Windows: warm WindowsProcessHelper survives receiver.close() handoff
  // (no mid-shutdown kill/respawn) and is cleanly terminated once receiver.close() settles.
  if (process.platform !== 'win32') return;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const fixture = await nativeFixture(t);
  const fakeHelper = path.join(fixture.root, 'fake-process-helper.mjs');
  const helperLog = path.join(fixture.root, 'helper-events.log');
  const procStart = '133700000000000099';
  fs.writeFileSync(fakeHelper, `
    import fs from 'node:fs';
    import { createInterface } from 'node:readline';
    const [logFile, startFt] = process.argv.slice(2);
    fs.appendFileSync(logFile, 'spawn\\n');
    process.stdout.write('R\\n');
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      fs.appendFileSync(logFile, 'query:' + line.trim() + '\\n');
      process.stdout.write('S:' + startFt + '\\n');
    });
    rl.on('close', () => {
      fs.appendFileSync(logFile, 'stdin_end\\n');
      process.exit(0);
    });
  `);
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { createHash, randomUUID } from 'node:crypto';
    import fs from 'node:fs';
    import net from 'node:net';
    import os from 'node:os';
    import path from 'node:path';
    import { PassThrough } from 'node:stream';
    import { once } from 'node:events';
    import { setTimeout as delay } from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';

    const [root, stateDir, helperScript, logFile, procStart] = process.argv.slice(1);
    let spawned = 0, killed = 0;
    const origSpawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (typeof command === 'string' && path.basename(command).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes("WriteLine('R')")) {
        spawned++;
        const child = origSpawn(process.execPath, [helperScript, logFile, procStart], options);
        const origKill = child.kill.bind(child);
        child.kill = (...kargs) => { killed++; return origKill(...kargs); };
        return child;
      }
      return origSpawn(command, args, options);
    };
    syncBuiltinESMExports();

    const { runMcpServer } = await import(${JSON.stringify(new URL('../scripts/mcp.mjs', import.meta.url).href)});
    const { sendToClaudeMod } = await import(${JSON.stringify(new URL('../lib/providers/claude/mod-inbox.mjs', import.meta.url).href)});

    const hash = value => createHash('sha256').update(value).digest('hex');
    const pipePath = '\\\\\\\\.\\\\pipe\\\\claude-codex-bridge-r4-stop-' + randomUUID();
    const received = [];
    const pipeServer = net.createServer(socket => {
      let buf = '';
      socket.on('error', () => {});
      socket.on('data', chunk => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          received.push(msg);
        }
      });
    });
    await new Promise((resolve, reject) => { pipeServer.once('error', reject); pipeServer.listen(pipePath, resolve); });

    try {
      const registryDir = path.join(root, 'registry');
      fs.mkdirSync(registryDir, { recursive: true });
      const sessionId = randomUUID();
      const instance = randomUUID();
      const token = randomUUID().replaceAll('-', '');
      const pidDomain = 'win32:' + os.hostname().toLowerCase();
      fs.writeFileSync(path.join(registryDir, process.ppid + '.json'), JSON.stringify({
        pid: process.ppid, sessionId, name: 'R4 Stop Fixture', cwd: root, entrypoint: 'cli',
        procStart, pidDomain, messagingSocketPath: pipePath,
      }));
      fs.writeFileSync(path.join(registryDir, process.ppid + '.' + hash(pipePath.toLowerCase()) + '.key'), JSON.stringify({
        peerToken: token, procStartFt: procStart, pidDomain,
      }));

      const input = new PassThrough(), output = new PassThrough();
      const replies = new Map();
      let text = '';
      output.on('data', chunk => {
        text += chunk.toString('utf8');
        while (text.includes('\\n')) {
          const i = text.indexOf('\\n');
          const r = JSON.parse(text.slice(0, i));
          text = text.slice(i + 1);
          replies.set(r.id, r);
          output.emit('reply');
        }
      });
      const env = {
        ...process.env,
        MULTI_AGENT_BRIDGE_STATE_DIR: stateDir,
        MULTI_AGENT_BRIDGE_REGISTRY_DIR: registryDir,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
        MULTI_AGENT_BRIDGE_LOG: 'off',
        CLAUDE_CODE_MESSAGING_SOCKET: pipePath,
      };
      const done = runMcpServer({ input, output, env });
      const sendRpc = (method, params, id) => input.write(JSON.stringify({ jsonrpc: '2.0', method, params, ...(id !== undefined ? { id } : {}) }) + '\\n');
      sendRpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code', version: 'test' } }, 1);
      sendRpc('notifications/initialized', {});
      while (!replies.has(1)) await once(output, 'reply', { signal: AbortSignal.timeout(5000) });

      // Start claude_mod_inbox take: warms WindowsProcessHelper (spawned === 1) and opens mod inbox.
      sendRpc('tools/call', {
        name: 'claude_mod_inbox',
        arguments: { action: 'take', session_id: sessionId, instance },
        _meta: { 'claudecode/toolUseId': 'toolu_plugin_r4' },
      }, 2);
      const regFile = path.join(stateDir, 'claude-mod-inbox', process.ppid + '.json');
      for (let i = 0; i < 200 && !fs.existsSync(regFile) && !replies.has(2); i++) await delay(25);
      assert.ok(fs.existsSync(regFile), 'mod inbox must register (reply=' + JSON.stringify(replies.get(2)) + ')');
      assert.equal(spawned, 1, 'warm WindowsProcessHelper must spawn once on take');

      const endpoint = { pid: process.ppid, sessionId, procStart, pidDomain, entrypoint: 'cli', socketPath: pipePath, token };
      // Message 1 completes take (id=2); Message 2 stays queued in the inbox for shutdown handoff.
      const m1 = await sendToClaudeMod({ stateDir, endpoint, message: 'First exposed item', from: 'Codex', verify: async () => {} });
      assert.equal(m1.status, 'queued');
      while (!replies.has(2)) await once(output, 'reply', { signal: AbortSignal.timeout(5000) });
      const m2 = await sendToClaudeMod({ stateDir, endpoint, message: 'Handoff during stop', from: 'Codex', verify: async () => {} });
      assert.equal(m2.status, 'queued');

      // Stop server -> receiver.close() must hand off Message 2 via sendToClaude using the EXISTING warm helper,
      // then stopProcessProbe() kills the helper after receiver.close() settles.
      input.end();
      await done;

      const userMessages = received.filter(m => m.type === 'user');
      assert.ok(userMessages.some(m => m.message?.content?.includes('Handoff during stop')), 'queued item must hand off to native pipe during stop()');
      assert.equal(spawned, 1, 'stop() must not kill and respawn WindowsProcessHelper before receiver.close() finishes');
      assert.equal(killed, 1, 'stopProcessProbe() must stop the helper once receiver.close() settles');
      const events = fs.readFileSync(logFile, 'utf8').trim().split('\\n').map(line => line.trim());
      const queries = events.filter(e => e === 'query:' + process.ppid);
      assert.ok(queries.length >= 3, 'take + claim proof + stop() handoff must all reuse the same helper, got: ' + JSON.stringify(events));
      assert.equal(events.filter(e => e === 'spawn').length, 1);
    } finally {
      await new Promise(resolve => pipeServer.close(resolve));
    }
  `;
  const res = await execFileAsync(process.execPath, ['--input-type=module', '-e', script, fixture.root, fixture.stateDir, fakeHelper, helperLog, procStart], {
    timeout: 20_000,
    windowsHide: true,
  });
  assert.equal(res.stderr, '');
});

test('R7-11: stop() aborts in-flight initialize startup tasks (Antigravity host & Codex host publish) immediately', async t => {
  const { withStateLockAsync } = await import('../lib/state-lock.mjs');
  const { readDiagnosticEvents, resetDiagnosticsCache } = await import('../lib/diagnostics.mjs');
  t.after(() => resetDiagnosticsCache());

  // 1. In-flight startAntigravityHostOnInitialize blocked on state lock aborts promptly on EOF without logging ag_host_init_failed.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const lockHeld = deferred(), releaseLock = deferred();
    t.after(() => releaseLock.resolve());
    const lockPromise = withStateLockAsync(fixture.stateDir, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;

    const client = server(t, undefined, {
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
        MULTI_AGENT_BRIDGE_LOG: 'warn',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42111',
        ANTIGRAVITY_CSRF_TOKEN: 'r7-test-csrf-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: '1' } }));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(client.replies.some(r => r.id === 'init'), false, 'initialize should still be waiting on the state lock');

    const startedAt = performance.now();
    client.input.end();
    await client.done;
    const elapsedMs = performance.now() - startedAt;
    releaseLock.resolve();
    await lockPromise;

    assert.ok(elapsedMs < 3000, `stop() must abort in-flight Antigravity host init instead of waiting 5s (took ${Math.round(elapsedMs)}ms)`);
    assert.equal(fs.existsSync(path.join(fixture.stateDir, 'antigravity-host.json')), false, 'aborted init must not register antigravity-host.json');
    const initFails = readDiagnosticEvents({ stateDir: fixture.stateDir }).filter(e => e.detail === 'ag_host_init_failed');
    assert.equal(initFails.length, 0, 'clean shutdown abort must not log ag_host_init_failed');
  }

  // 2. In-flight publishHostOnInitialize blocked on state lock aborts promptly on EOF and does not write codex-host.json.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const lockHeld = deferred(), releaseLock = deferred();
    t.after(() => releaseLock.resolve());
    const lockPromise = withStateLockAsync(fixture.stateDir, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;

    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\codex-r7-abort-${randomUUID()}`
      : `/tmp/codex-r7-abort-${randomUUID().slice(0, 8)}.sock`;
    const client = server(t, undefined, {
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_LOG: 'off',
        CODEX_APP_TOOLS_PIPE_PATH: pipePath,
        CODEX_THREAD_ID: 'r7-abort-thread',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-desktop', version: '1' } }));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(client.replies.some(r => r.id === 'init'), false, 'initialize should still be waiting on the state lock');

    const startedAt = performance.now();
    client.input.end();
    await client.done;
    const elapsedMs = performance.now() - startedAt;
    releaseLock.resolve();
    await lockPromise;

    assert.ok(elapsedMs < 3000, `stop() must abort in-flight publishHostOnInitialize instead of waiting 5s (took ${Math.round(elapsedMs)}ms)`);
    assert.equal(fs.existsSync(path.join(fixture.stateDir, 'codex-host.json')), false, 'aborted publishHostOnInitialize must not write codex-host.json');
  }
});

test('C9-P1-1: scripts/mcp.mjs avoids AbortSignal.any and classifies 5s initialize deadline as deadline while clean stop() stays quiet', async t => {
  const source = fs.readFileSync(new URL('../scripts/mcp.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bAbortSignal\.any\b/, 'scripts/mcp.mjs must remain compatible with Node 20.0.0–20.2.0 (no AbortSignal.any)');

  const { withStateLockAsync } = await import('../lib/state-lock.mjs');
  const { readDiagnosticEvents, resetDiagnosticsCache } = await import('../lib/diagnostics.mjs');
  t.after(() => resetDiagnosticsCache());

  // 1. Real 5s initialize deadline classifies as deadline (BRIDGE_DEADLINE, not ABORT_ERR) and logs ag_host_init_failed.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const lockHeld = deferred(), releaseLock = deferred();
    const lockPromise = withStateLockAsync(fixture.stateDir, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    t.after(async () => {
      t.mock.timers.reset();
      releaseLock.resolve();
      await lockPromise;
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const client = server(t, undefined, {
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
        MULTI_AGENT_BRIDGE_LOG: 'warn',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42112',
        ANTIGRAVITY_CSRF_TOKEN: 'c9-p1-1-csrf-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: '1' } }));
    for (let i = 0; i < 10; i++) await turn();
    t.mock.timers.tick(5_000);
    const reply = await client.response('init');
    assert.ok(reply?.result?.protocolVersion, 'initialize must resolve once the 5s startup deadline expires');

    client.input.end();
    await client.done;
    t.mock.timers.reset();
    releaseLock.resolve();
    await lockPromise;

    assert.equal(fs.existsSync(path.join(fixture.stateDir, 'antigravity-host.json')), false);
    const initFails = readDiagnosticEvents({ stateDir: fixture.stateDir }).filter(e => e.detail === 'ag_host_init_failed');
    assert.equal(initFails.length, 1, 'real 5s initialize deadline must log ag_host_init_failed');
    assert.equal(initFails[0].reason, 'deadline', '5s initialize deadline must classify as deadline, not cancelled');
    assert.equal(initFails[0].err_code, 'BRIDGE_DEADLINE');
  }

  // 2. Clean stop() before the 5s deadline aborts immediately without logging ag_host_init_failed.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const lockHeld = deferred(), releaseLock = deferred();
    const lockPromise = withStateLockAsync(fixture.stateDir, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    t.after(async () => {
      releaseLock.resolve();
      await lockPromise;
    });

    const client = server(t, undefined, {
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
        MULTI_AGENT_BRIDGE_LOG: 'warn',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42113',
        ANTIGRAVITY_CSRF_TOKEN: 'c9-p1-1-clean-stop-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: '1' } }));
    await new Promise(resolve => setTimeout(resolve, 60));

    const startedAt = performance.now();
    client.input.end();
    await client.done;
    const elapsedMs = performance.now() - startedAt;
    releaseLock.resolve();
    await lockPromise;

    assert.ok(elapsedMs < 3000, `clean stop() must abort immediately without waiting 5s (took ${Math.round(elapsedMs)}ms)`);
    const initFails = readDiagnosticEvents({ stateDir: fixture.stateDir }).filter(e => e.detail === 'ag_host_init_failed');
    assert.equal(initFails.length, 0, 'clean shutdown abort must not log ag_host_init_failed');
  }
});

test('C9-P1-5: stop() pauses input and absorbs mid-shutdown stdin/stdout errors until antigravityHost.close() and receiver.close() finish', async t => {
  const { withStateLockAsync } = await import('../lib/state-lock.mjs');

  // 1. Mid-shutdown input & output error events while antigravityHost.close() is pending do not crash or abort cleanup,
  //    and temporary error listeners are detached once shutdown settles.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');

    const client = server(t, undefined, {
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
        MULTI_AGENT_BRIDGE_LOG: 'off',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42114',
        ANTIGRAVITY_CSRF_TOKEN: 'c9-p1-5-mid-shutdown-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(
      request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: '1' } }),
      notification('notifications/initialized'),
    );
    const initReply = await client.response('init');
    assert.ok(initReply?.result?.protocolVersion);
    assert.equal(fs.existsSync(hostFile), true, 'Antigravity host must register antigravity-host.json on initialize');

    // Hold the state lock so antigravityHost.close() pauses inside stop()'s async Promise.all window.
    const lockHeld = deferred(), releaseLock = deferred();
    const lockPromise = withStateLockAsync(fixture.stateDir, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    t.after(async () => {
      releaseLock.resolve();
      await lockPromise;
    });
    await lockHeld.promise;

    let finished = false;
    client.done.then(() => { finished = true; });
    client.input.end();
    for (let i = 0; i < 6; i++) await turn();

    assert.equal(finished, false, 'shutdown must still be awaiting antigravityHost.close()');
    assert.equal(client.input.isPaused(), true, 'stop() must pause input during shutdown');
    assert.doesNotThrow(() => client.input.emit('error', Object.assign(new Error('mid-shutdown stdin EPIPE'), { code: 'EPIPE' })));
    assert.doesNotThrow(() => client.output.emit('error', Object.assign(new Error('mid-shutdown stdout EPIPE'), { code: 'EPIPE' })));

    releaseLock.resolve();
    await lockPromise;
    await client.done;

    assert.equal(finished, true);
    assert.equal(fs.existsSync(hostFile), false, 'antigravityHost.close() must finish removing antigravity-host.json');
    assert.equal(client.input.listenerCount('error'), 0, 'temporary input error listener must detach after shutdown');
    assert.equal(client.output.listenerCount('error'), 0, 'temporary output error listener must detach after shutdown');
  }

  // 2. Destroying input with an error mid-shutdown preserves a once-listener when input.errored is set and finishes cleanup cleanly.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');

    const client = server(t, undefined, {
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
        MULTI_AGENT_BRIDGE_LOG: 'off',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42115',
        ANTIGRAVITY_CSRF_TOKEN: 'c9-p1-5-errored-input-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(
      request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: '1' } }),
      notification('notifications/initialized'),
    );
    await client.response('init');
    assert.equal(fs.existsSync(hostFile), true);

    const lockHeld = deferred(), releaseLock = deferred();
    const lockPromise = withStateLockAsync(fixture.stateDir, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    t.after(async () => {
      releaseLock.resolve();
      await lockPromise;
    });
    await lockHeld.promise;

    client.input.end();
    for (let i = 0; i < 6; i++) await turn();
    // Destroy input with an error right as lock releases so input.errored is set during .finally().
    client.input.destroy(Object.assign(new Error('late stdin reset'), { code: 'ECONNRESET' }));
    releaseLock.resolve();
    await lockPromise;
    await client.done;
    await turn();

    assert.equal(fs.existsSync(hostFile), false, 'antigravityHost.close() must still complete cleanly');
  }
});

test('R11 C1 P2-1: readEnvLast honors win32 last-key case-insensitive overrides across initialize, host publishing, and caller checks', async t => {
  // 1. Direct unit checks for readEnvLast across win32 and POSIX platforms.
  assert.equal(readEnvLast(null, 'FOO', 'win32'), undefined);
  assert.equal(readEnvLast(undefined, 'FOO', 'linux'), undefined);
  assert.equal(readEnvLast({ MULTI_AGENT_BRIDGE_CLIENT: 'codex', multi_agent_bridge_client: 'antigravity' }, 'MULTI_AGENT_BRIDGE_CLIENT', 'win32'), 'antigravity');
  assert.equal(readEnvLast({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42001', antigravity_ls_address: '' }, 'ANTIGRAVITY_LS_ADDRESS', 'win32'), '');
  assert.equal(readEnvLast({ MULTI_AGENT_BRIDGE_CLIENT: 'codex', multi_agent_bridge_client: 'antigravity' }, 'MULTI_AGENT_BRIDGE_CLIENT', 'linux'), 'codex');
  assert.equal(readEnvLast({ multi_agent_bridge_client: 'antigravity' }, 'MULTI_AGENT_BRIDGE_CLIENT', 'linux'), undefined);

  // 2. startAntigravityHostOnInitialize uses lowercase win32 keys to start host and respects lowercase 'off' override.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');

    const client = server(t, undefined, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'opencode',
        multi_agent_bridge_client: 'antigravity',
        antigravity_ls_address: '127.0.0.1:42201',
        antigravity_csrf_token: 'r11-c1-p2-1-lowercase-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    await client.initialize();
    assert.equal(fs.existsSync(hostFile), true, 'lowercase antigravity_* + last-key client override must start Antigravity host on win32');
    client.input.end();
    await client.done;
    assert.equal(fs.existsSync(hostFile), false);
  }
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');

    const client = server(t, undefined, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST: 'on',
        multi_agent_bridge_antigravity_host: 'off',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42202',
        ANTIGRAVITY_CSRF_TOKEN: 'r11-c1-p2-1-off-token',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    client.write(
      request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: '1' } }),
      notification('notifications/initialized'),
    );
    await client.response('init');
    assert.equal(fs.existsSync(hostFile), false, 'lowercase multi_agent_bridge_antigravity_host=off must disable Antigravity host on win32');
    client.input.end();
    await client.done;
  }
  {
    // Lowercase codex_thread_id blocks ambient Antigravity host start when client is not explicitly antigravity.
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');

    const client = server(t, undefined, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        antigravity_ls_address: '127.0.0.1:42203',
        antigravity_csrf_token: 'r11-c1-p2-1-codex-blocked',
        codex_thread_id: 'codex-thread-lowercase',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    await client.initialize();
    assert.equal(fs.existsSync(hostFile), false, 'lowercase codex_thread_id must block ambient Antigravity host start on win32');
    client.input.end();
    await client.done;
  }

  // 3. publishHostOnInitialize honors lowercase codex_app_tools_pipe_path / codex_thread_id and suppresses on lowercase client/socket overrides.
  {
    const fixture = await nativeFixture(t);
    fs.mkdirSync(fixture.stateDir, { recursive: true, mode: 0o700 });
    const codexHostFile = path.join(fixture.stateDir, 'codex-host.json');
    const suppressedPipe = process.platform === 'win32'
      ? '\\\\.\\pipe\\codex-r11-suppressed'
      : path.join('/tmp', `mab-r11-sup-${randomUUID().slice(0, 8)}.sock`);
    const okPipe = process.platform === 'win32'
      ? '\\\\.\\pipe\\codex-r11-ok'
      : path.join('/tmp', `mab-r11-ok-${randomUUID().slice(0, 8)}.sock`);

    const suppressed = server(t, undefined, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        codex_app_tools_pipe_path: suppressedPipe,
        codex_thread_id: 'thread-r11-suppressed',
        multi_agent_bridge_client: 'opencode',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    await suppressed.initialize();
    assert.equal(fs.existsSync(codexHostFile), false, 'lowercase multi_agent_bridge_client=opencode must suppress publishHostOnInitialize');
    suppressed.input.end();
    await suppressed.done;

    const published = server(t, undefined, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        codex_app_tools_pipe_path: okPipe,
        codex_thread_id: 'thread-r11-ok',
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    await published.initialize();
    assert.equal(fs.existsSync(codexHostFile), true, 'lowercase codex_app_tools_pipe_path + codex_thread_id must publish Codex host on win32');
    const hosts = JSON.parse(fs.readFileSync(codexHostFile, 'utf8'));
    assert.ok(JSON.stringify(hosts).includes('thread-r11-ok'));
    published.input.end();
    await published.done;
  }

  // 4. claude_mod_inbox refuses calls and receive skips Claude callerSessionId lookup when lowercase multi_agent_bridge_client sets antigravity or opencode.
  for (const explicitApp of ['antigravity', 'opencode']) {
    const fixture = await nativeFixture(t);
    const sessionsDir = path.join(fixture.root, 'claude', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, `${process.ppid}.json`), JSON.stringify({
      sessionId: 'parent-claude-session',
      pid: process.ppid,
    }));
    const seenContexts = [];
    const client = server(t, async (_name, _args, ctx) => {
      seenContexts.push(ctx);
      return { application: explicitApp, sender_id: 'ok', deliveries: [] };
    }, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'codex',
        multi_agent_bridge_client: explicitApp,
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    // Check explicitNonClaude in receive() (without claude-code clientInfo): must not capture parent Claude sessionId.
    await client.initialize();
    client.write(tool('ld', 'list_deliveries', {}));
    const ldReply = await client.response('ld');
    assert.equal(ldReply.result.isError, undefined);
    assert.equal(seenContexts.length, 1);
    assert.equal(seenContexts[0].callerSessionId, undefined, `lowercase multi_agent_bridge_client=${explicitApp} must treat caller as explicitNonClaude`);
    client.input.end();
    await client.done;

    // Check claude_mod_inbox access_denied even if claude-code clientInfo initialized the connection.
    const modClient = server(t, undefined, {
      platform: 'win32',
      env: {
        MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
        MULTI_AGENT_BRIDGE_CLIENT: 'claude',
        multi_agent_bridge_client: explicitApp,
        CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
      },
    });
    modClient.write(
      request('init', 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code', version: '1' } }),
      notification('notifications/initialized'),
    );
    await modClient.response('init');
    modClient.write(tool('mod', 'claude_mod_inbox', {
      action: 'take',
      session_id: 'parent-claude-session',
      instance: '00000000-0000-4000-8000-000000000001',
    }));
    const modReply = await modClient.response('mod');
    assert.equal(modReply.result.isError, true);
    assert.equal(modReply.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');
    modClient.input.end();
    await modClient.done;
  }
});

test('R12 C9 P2-1: runMcpServer forwards platform consistently to defaultStateDir, safeStateDir, host initializers, and callTool context', async t => {
  const { readDiagnosticEvents, resetDiagnosticsCache } = await import('../lib/diagnostics.mjs');
  t.after(() => resetDiagnosticsCache());

  const source = fs.readFileSync(new URL('../scripts/mcp.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bdefaultStateDir\(\{\s*env\s*\}\)/, 'scripts/mcp.mjs must forward platform to every defaultStateDir call');
  assert.doesNotMatch(source, /\bsafeStateDir\(\s*env\s*\)/, 'scripts/mcp.mjs must forward platform to every safeStateDir call');

  for (const targetPlatform of ['win32', 'linux']) {
    // 1. callTool forwards platform in context and safeStateDir(env, platform) routes initialize & tool diagnostics.
    {
      const fixture = await nativeFixture(t);
      const dirA = path.join(fixture.root, 'state-upper');
      const dirB = path.join(fixture.root, 'state-lower');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const expectedDir = targetPlatform === 'win32' ? dirB : dirA;
      const otherDir = targetPlatform === 'win32' ? dirA : dirB;

      const seenContexts = [];
      const client = server(t, async (_name, _args, ctx) => {
        seenContexts.push(ctx);
        return {};
      }, {
        platform: targetPlatform,
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: dirA,
          multi_agent_bridge_state_dir: dirB,
          MULTI_AGENT_BRIDGE_LOG: 'info',
          CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
        },
      });
      await client.initialize();
      client.write(send(`ping-${targetPlatform}`));
      const reply = await client.response(`ping-${targetPlatform}`);
      assert.equal(reply.result.isError, undefined);
      client.input.end();
      await client.done;

      assert.equal(seenContexts.length, 1);
      assert.equal(seenContexts[0].platform, targetPlatform, `callTool context.platform must be forwarded for ${targetPlatform}`);
      const expectedEvents = readDiagnosticEvents({ stateDir: expectedDir });
      const otherEvents = readDiagnosticEvents({ stateDir: otherDir });
      assert.ok(expectedEvents.some(e => e.op === 'initialize'), `initialize diag event must route to ${targetPlatform} stateDir`);
      assert.ok(expectedEvents.some(e => e.op === 'send'), `tools/call diag event must route to ${targetPlatform} stateDir`);
      assert.equal(otherEvents.length, 0, `inactive stateDir must not receive diag events for ${targetPlatform}`);
    }

    // 2. publishHostOnInitialize routes codex-host.json via defaultStateDir({ env, platform }).
    {
      const fixture = await nativeFixture(t);
      const dirA = path.join(fixture.root, 'codex-upper');
      const dirB = path.join(fixture.root, 'codex-lower');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const expectedDir = targetPlatform === 'win32' ? dirB : dirA;
      const otherDir = targetPlatform === 'win32' ? dirA : dirB;
      const pipePath = process.platform === 'win32'
        ? `\\\\.\\pipe\\codex-r12-p21-${randomUUID()}`
        : path.join('/tmp', `mab-r12-p21-${randomUUID().slice(0, 8)}.sock`);

      const client = server(t, undefined, {
        platform: targetPlatform,
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: dirA,
          multi_agent_bridge_state_dir: dirB,
          CODEX_APP_TOOLS_PIPE_PATH: pipePath,
          CODEX_THREAD_ID: `r12-codex-${targetPlatform}`,
          CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
        },
      });
      await client.initialize();
      assert.equal(fs.existsSync(path.join(expectedDir, 'codex-host.json')), true, `publishHostOnInitialize must write codex-host.json to ${targetPlatform} stateDir`);
      assert.equal(fs.existsSync(path.join(otherDir, 'codex-host.json')), false, `publishHostOnInitialize must not write codex-host.json to inactive stateDir for ${targetPlatform}`);
      client.input.end();
      await client.done;
    }

    // 3. startAntigravityHostOnInitialize routes antigravity-host.json via defaultStateDir({ env, platform }).
    {
      const fixture = await nativeFixture(t);
      const dirA = path.join(fixture.root, 'ag-upper');
      const dirB = path.join(fixture.root, 'ag-lower');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const expectedDir = targetPlatform === 'win32' ? dirB : dirA;
      const otherDir = targetPlatform === 'win32' ? dirA : dirB;

      const client = server(t, undefined, {
        platform: targetPlatform,
        env: {
          MULTI_AGENT_BRIDGE_STATE_DIR: dirA,
          multi_agent_bridge_state_dir: dirB,
          MULTI_AGENT_BRIDGE_CLIENT: 'antigravity',
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42221',
          ANTIGRAVITY_CSRF_TOKEN: `r12-ag-${targetPlatform}`,
          CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
        },
      });
      await client.initialize();
      assert.equal(fs.existsSync(path.join(expectedDir, 'antigravity-host.json')), true, `startAntigravityHostOnInitialize must write antigravity-host.json to ${targetPlatform} stateDir`);
      assert.equal(fs.existsSync(path.join(otherDir, 'antigravity-host.json')), false, `startAntigravityHostOnInitialize must not write antigravity-host.json to inactive stateDir for ${targetPlatform}`);
      client.input.end();
      await client.done;
      assert.equal(fs.existsSync(path.join(expectedDir, 'antigravity-host.json')), false);
    }
  }
});
