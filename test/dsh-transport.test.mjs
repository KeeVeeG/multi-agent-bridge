import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { startCall } from '../lib/call-time.mjs';
import { errorOutcome, failure } from '../lib/outcome.mjs';
import { hasDshHost, requestDsh, startDshHost } from '../lib/providers/dsh/transport.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mab-dsh-'));
  const hosts = [];
  t.after(async () => {
    try { await Promise.all(hosts.map(host => host.close())); }
    finally { fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const request = (method, args) => requestDsh({ stateDir, method, ...args });
  const start = async options => {
    const host = await startDshHost({ stateDir, list: () => [], deliver() {}, ...options });
    hosts.push(host);
    return host;
  };
  return { stateDir, request, start, file: path.join(stateDir, 'dsh', 'host.json') };
}

test('DSH local IPC exposes only one host, delivers exactly once and unregisters on close', async t => {
  const { request, start, stateDir } = fixture(t);
  const sessions = [{ id: 'session-1', title: 'Code review', cwd: '', status: 'idle' }];
  const sent = [];
  assert.equal(hasDshHost(stateDir), false);
  await assert.rejects(request('list'), { reason: 'route_unavailable' });
  const host = await start({ list: async () => sessions, deliver: message => sent.push(message) });
  assert.equal(hasDshHost(stateDir), true);
  await assert.rejects(start(), { reason: 'state_busy' });
  assert.deepEqual(await request('list'), sessions);
  const message = { id: 'session-1', text: '你好\n'.repeat(6000) };
  await request('deliver', message);
  assert.deepEqual(sent, [message]);
  await host.close();
  assert.equal(hasDshHost(stateDir), false);
  await assert.rejects(request('list'), { reason: 'route_unavailable' });
});

test('DSH classifies explicit refusals, ambiguous exceptions and cancellation before and after a write', async t => {
  const { request, start } = fixture(t);
  const controller = new AbortController();
  const send = (id, signal) => request('deliver', { id, text: 'review', signal });
  const calls = [];
  await start({ deliver({ id }) {
    calls.push(id);
    if (id === 'gone') throw failure('private details', 'target_unavailable');
    if (id === 'unknown') throw new Error('private details');
    controller.abort();
  } });
  const isUnknown = e => e.deliveryUnknown && errorOutcome(e).delivered === 'unknown' && !e.message.includes('private');
  await assert.rejects(send('gone'), e => e.reason === 'target_unavailable' && !e.message.includes('private'));
  await assert.rejects(send('unknown'), isUnknown);
  await assert.rejects(send('before', AbortSignal.abort()), e => errorOutcome(e).reason === 'cancelled');
  const short = startCall({ deadlineMs: 1000 });
  try { await assert.rejects(send('short', short.signal), e => errorOutcome(e).reason === 'deadline'); }
  finally { short.dispose(); }
  await assert.rejects(send('during', controller.signal), isUnknown);
  await assert.rejects(request('other'), { reason: 'invalid_argument' });
  await assert.rejects(request('deliver', { id: 'test', text: 'X'.repeat(1024 * 1024) }), { reason: 'invalid_argument' });
  assert.deepEqual(calls, ['gone', 'unknown', 'during']);
});

test('DSH rejects altered credentials and malformed registrations before disclosing a message', async t => {
  const { file, start, request } = fixture(t);
  let count = 0;
  await start({ deliver() { count++; } });
  const original = fs.readFileSync(file, 'utf8');
  const host = JSON.parse(original);
  const send = () => request('deliver', { id: 'session-1', text: 'secret' });
  fs.writeFileSync(file, JSON.stringify({ ...host, key: '0'.repeat(64) }));
  await assert.rejects(send(), e => errorOutcome(e).delivered === false);
  fs.writeFileSync(file, JSON.stringify({ ...host, generation: '../external' }));
  await assert.rejects(send(), { reason: 'state_unavailable' });
  fs.writeFileSync(file, original);
  assert.equal(count, 0);
});

test('DSH retires a dead host, and a lost connection after handoff is uncertain', async t => {
  const { file, start, request } = fixture(t);
  const first = await start();
  const stale = JSON.parse(fs.readFileSync(file, 'utf8'));
  await first.close();
  fs.writeFileSync(file, JSON.stringify({ ...stale, pid: 0x7fffffff }), { mode: 0o600 });
  await assert.rejects(request('list'), { reason: 'route_unavailable' });
  const next = await start({ deliver: () => next.close() });
  assert.notEqual(JSON.parse(fs.readFileSync(file, 'utf8')).generation, stale.generation);
  await assert.rejects(request('deliver', { id: 'session-1', text: 'review' }), { deliveryUnknown: true });
});
