// Opt-in Windows test. Use a development copy of the DSH runtime, never a live profile.
// DSH_TEST_NODE_MODULES must point to its node_modules containing @deepseek-ai/*.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stageDshBundle } from '../../scripts/install-dsh.mjs';
import { encodeFrame, mockPipe, messageTool } from '../native-helpers.mjs';

const modules = process.env.DSH_TEST_NODE_MODULES;
const skip = process.platform !== 'win32' || !modules ? 'Requires Windows and DSH_TEST_NODE_MODULES' : false;

async function codexFixture(t, home) {
  const sent = [];
  const threadId = randomUUID();
  const listTool = { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
  const pipe = await mockPipe(t, { framed: true, onMessage(message, socket) {
    let result;
    if (message.method === 'tools/list') result = { tools: [messageTool, listTool] };
    else if (message.params.tool === 'list_threads') {
      const threads = [{ id: threadId, kind: 'codex', hostId: 'local', title: 'Fixture', status: 'idle', cwd: home }];
      result = { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads }) }] };
    } else {
      assert.equal(message.params.tool, 'send_message_to_thread');
      sent.push(message.params.arguments);
      result = { success: true, contentItems: [] };
    }
    socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result }));
  } });
  const env = { ...process.env, CODEX_APP_TOOLS_PIPE_PATH: pipe.pipePath, CODEX_THREAD_ID: threadId };
  const entry = fileURLToPath(new URL('../../scripts/mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const done = new Promise(resolve => {
    child.once('error', resolve);
    child.once('close', resolve);
  });
  const input = child.stdin;
  const output = createInterface({ input: child.stdout });
  const request = async (method, params) => {
    const id = randomUUID();
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MCP timeout')), 15000);
      output.once('line', frame => {
        clearTimeout(timer);
        try { resolve(JSON.parse(frame)); } catch (error) { reject(error); }
      });
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    assert.ok(!response.result.isError, JSON.stringify(response.result.content));
    return response.result.structuredContent;
  };
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: 'fixture' } });
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    sent, threadId,
    call: (name, args) => request('tools/call', { name, arguments: args, _meta: { 'openai/threadId': threadId } }),
    async close() { input.end(); assert.equal(await done, 0); },
  };
}

test('staged bundle: offline DSH AgentLoop ↔ MCP with a synthetic Codex Desktop', { skip, timeout: 45000 }, async t => {
  const absolute = path.resolve(modules);
  // DSH loads a native addon from the temporary profile. Windows locks it
  // for the lifetime of the process, so let the parent own profile cleanup.
  if (process.argv[2] !== '--isolated-dsh') {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mab-dsh-smoke-'));
    const system = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|PATH|ComSpec|WINDIR|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key)));
    try {
      const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--isolated-dsh'], {
        cwd: home, windowsHide: true, encoding: 'utf8', timeout: 40000,
        env: {
          ...system, DSH_TEST_NODE_MODULES: absolute,
          HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DSH_HOME: home,
          CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, TMP: home, TEMP: home,
          DSH_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1',
        },
      });
      if (run.error) throw run.error;
      assert.equal(run.status, 0, run.stderr + run.stdout);
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
    }
    return;
  }
  const home = process.cwd();
  assert.equal(process.env.DSH_HOME, home);
  const state = path.join(home, 'bridge');
  // native-helpers removes ambient Bridge settings on import.
  process.env.MULTI_AGENT_BRIDGE_STATE_DIR = state;
  process.env.MULTI_AGENT_BRIDGE_LOG = 'off';
  const require = createRequire(path.join(absolute, '..', 'fixture.cjs'));
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline test'); });
  const connect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const target = typeof first === 'string' ? first : first?.path;
    assert.ok(target?.startsWith('\\\\.\\pipe\\'), 'Only local test pipes are allowed');
    return connect.apply(this, args);
  });
  const { Context } = await load('cordis');
  const ctx = new Context();
  const handles = [];
  let client;
  try {
    const attach = async (name, config = {}) => {
      const plugin = await load('dsh-' + name);
      return ctx.plugin(plugin.default ?? plugin, config);
    };
    await attach('session-data-persisted');
    await attach('session-persistence-jsonl', { root: path.join(home, 'sessions'), compression: 'none' });
    for (const id of ['session-store', 'session-projection', 'storage']) await attach(id);
    await attach('storage-json', { root: path.join(home, 'storage') });
    await attach('storage-domain', { backend: 'json' });
    await attach('workspace');
    await attach('system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false });
    for (const id of ['tools', 'tool-registry-native', 'llm', 'agent', 'agent-loop']) await attach(id);
    await attach('session-title', { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 });

    const { LlmAdapter } = await load('dsh-llm');
    const turns = [];
    class Offline extends LlmAdapter {
      async *stream({ messages }) {
        turns.push(messages);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    ctx.llm.registerAdapter(['memory'], new Offline());
    const bundle = stageDshBundle(path.join(home, 'bridge bundle'));
    const boot = await load('dsh-app-boot');
    const name = '@local/multi-agent-bridge';
    const profileDir = path.join(home, 'profiles', 'web');
    const installAnchor = path.join(absolute, '@deepseek-ai/dsh/package.json');
    boot.initProfile(profileDir, [name]);
    const manifest = path.join(profileDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(manifest));
    pkg.dependencies[name] = 'link:' + bundle.replaceAll('\\', '/');
    fs.writeFileSync(manifest, JSON.stringify(pkg));
    const link = path.join(profileDir, 'node_modules', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(bundle, link, 'junction');
    const profile = boot.loadProfileDirectory('dsh', profileDir, installAnchor);
    assert.deepEqual(profile.skippedBundles, []);
    assert.equal(profile.layers[0].packageName, name);
    const resolution = await boot.createRuntimeResolution({ profile, installAnchor, home });
    assert.ok(resolution.linkedRoots.some(r => r.name === name));
    await ctx.plugin(boot.PluginPackages, { resolution });
    const loader = path.join(profileDir, 'loader.mjs');
    fs.writeFileSync(loader, 'export * from "@local/multi-agent-bridge";');
    const fiber = await ctx.plugin(await import(pathToFileURL(loader)), {});
    const invoke = async (agent, name, args = {}) => {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
        agent, signal: AbortSignal.timeout(12000),
      });
      assert.equal(results[0].result.isError, false, JSON.stringify(results));
      return JSON.stringify(results[0].result);
    };
    for (const title of ['测试会话 A', '测试会话 B']) {
      const handle = await ctx.agents.create({ sessionId: 'session-' + randomUUID(), agentOptions: { provider: 'memory', model: 'offline' } });
      handles.push(handle);
      ctx.sessionTitle.rename(handle.agent.session, title);
    }
    const [a, b] = handles.map(h => h.agent);
    const recipients = [];
    ctx.on('agent/inbox/inserted', ({ agent }) => recipients.push(agent.id));
    client = await codexFixture(t, home);
    const { conversations } = await client.call('list_conversations', { app: 'dsh' });
    assert.equal(conversations.length, 2);
    assert.equal(conversations.find(c => c.id === b.id).title, '测试会话 B');
    const request = { app: 'dsh', target_id: b.id, message: '你好 DSH', message_id: 'roundtrip' };
    for (let i = 0; i < 2; i++) assert.equal((await client.call('send', request)).delivery.status, 'submitted');
    await b.whenIdle();
    assert.deepEqual(recipients, [b.id]);
    assert.equal(turns.length, 1);
    assert.ok(JSON.stringify(turns).includes(request.message));
    assert.ok(JSON.stringify(turns).includes('修改或删除文件'));
    assert.ok((await invoke(b, 'bridge_list_conversations', { app: 'codex' })).includes(client.threadId));
    assert.ok((await invoke(b, 'bridge_doctor')).includes('dsh_host'));
    await invoke(b, 'bridge_send', { app: 'codex', target_id: client.threadId, transport: 'desktop', message: '你好 Codex' });
    assert.equal(client.sent.length, 1);
    assert.equal(client.sent[0].threadId, client.threadId);
    assert.ok(client.sent[0].prompt.includes(b.id));
    assert.ok(client.sent[0].prompt.split('\n')[0].includes('; model "offline"'));
    assert.ok(!(await invoke(a, 'bridge_list_deliveries')).includes('你好 Codex'));
    assert.ok((await invoke(b, 'bridge_list_deliveries')).includes('你好 Codex'));
    await fiber.dispose();
    assert.ok(!ctx.tools.get('bridge_send'));
    assert.ok(!fs.existsSync(path.join(state, 'dsh', 'host.json')));
  } finally {
    await client?.close();
    for (const handle of handles) await handle.dispose();
    await ctx.fiber.dispose();
  }
});
