// One local DeepSeek Harness Web profile per bridge state directory. TLS-PSK
// authenticates both ends of the pipe before sending any conversation data.
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { constants, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isUtf8 } from 'node:buffer';
import { beforeWrite, CallDeadlineError, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { pinnedPowerShellPath, scrubChildEnv } from '../../child-env.mjs';
import { hasUnsafeNodeDebug } from '../../node-debug.mjs';
import { failure } from '../../outcome.mjs';
import { ensureStateDirectory, resolveStateDirectory, stateDirectoryPrivacyWarning } from '../../state-directory.mjs';
import { readBoundedJson, replaceTextSync } from '../../state-files.mjs';
import { processAlive, withStateLockAsync } from '../../state-lock.mjs';

const transport = {
  minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'PSK-AES128-GCM-SHA256',
  secureOptions: constants.SSL_OP_NO_TICKET,
};
const MAX_FRAME = 1024 * 1024;
const TIMEOUT = 10_000;
const refusals = new Set(['target_unavailable', 'target_changed', 'target_busy', 'access_denied', 'request_rejected', 'invalid_argument']);
const badState = () => failure('Could not verify the private DSH registration directory or file.', 'state_unavailable');
const noRoute = () => failure('Start the DeepSeek Harness bridge plugin in a Web profile.', 'route_unavailable');
const invalid = () => failure('Invalid DeepSeek Harness request or frame size.', 'invalid_argument');
const uncertain = () => failure('DSH did not confirm receipt. Check the conversation before sending again.',
  'delivery_unconfirmed', { deliveryUnknown: true });
const endpoint = generation => process.platform === 'win32'
  ? '\\\\.\\pipe\\mab-dsh-' + generation
  : '/tmp/mab-dsh-' + generation + '.sock'; // macOS limits Unix socket paths to 103 bytes.

function checkDebug() {
  if (hasUnsafeNodeDebug()) throw failure('Disable unsafe Node.js debug tracing to use the DSH bridge.', 'access_denied');
}

// Supply the private ACL at creation only. Never rewrite an existing ACL.
const createPrivateDir = [
  "$ErrorActionPreference = 'Stop'",
  '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$acl = [Security.AccessControl.DirectorySecurity]::new()',
  '$acl.SetAccessRuleProtection($true, $false)',
  "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))",
  '[void][IO.Directory]::CreateDirectory($env:MAB_DSH_DIR, $acl)',
].join('\n');

async function privateDirectory(stateDir) {
  const dir = path.join(resolveStateDirectory(stateDir), 'dsh');
  ensureStateDirectory(stateDir);
  try {
    if (process.platform !== 'win32') fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    else if (!fs.existsSync(dir)) {
      await promisify(execFile)(pinnedPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', createPrivateDir], {
        env: { ...scrubChildEnv(), MAB_DSH_DIR: dir }, timeout: 8000, windowsHide: true,
      });
    }
    if (!fs.lstatSync(dir).isDirectory() || await stateDirectoryPrivacyWarning(dir)) throw badState();
    return dir;
  } catch { throw badState(); }
}

function registration(dir) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw badState();
    return readBoundedJson(path.join(dir, 'host.json'), 1024, {
      invalid: badState,
      validate(value) {
        if (!Number.isInteger(value?.pid) || value.pid <= 0 || value.pid > 0x7fffffff ||
            typeof value.generation !== 'string' || !/^[a-f0-9]{32}$/.test(value.generation) ||
            typeof value.key !== 'string' || !/^[a-f0-9]{64}$/.test(value.key)) throw badState();
        return value;
      },
    });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw badState();
  }
}

export function hasDshHost(stateDir) {
  return fs.existsSync(path.join(stateDir, 'dsh', 'host.json'));
}

// Exactly one length-bounded JSON line per direction, including fragmented UTF-8.
function receive(socket, handle, reject) {
  let size = 0;
  const chunks = [];
  const read = chunk => {
    size += chunk.length;
    const newline = chunk.indexOf(10);
    if (size > MAX_FRAME || (newline >= 0 && newline !== chunk.length - 1)) return reject();
    chunks.push(chunk);
    if (newline < 0) return;
    socket.off('data', read);
    socket.pause();
    const data = Buffer.concat(chunks, size);
    if (!isUtf8(data)) return reject();
    let value;
    try { value = JSON.parse(data.toString('utf8')); } catch { return reject(); }
    handle(value);
  };
  socket.on('data', read);
}

function validInput({ method, id, text, sender } = {}) {
  if (sender !== undefined && (!sender || typeof sender.kind !== 'string' ||
      !/^[a-z]{1,24}$/.test(sender.kind) || typeof sender.id !== 'string' ||
      !sender.id.trim() || sender.id.length > 512 || /[\p{Cc}]/u.test(sender.id))) return false;
  return method === 'list' || (method === 'deliver' &&
    typeof id === 'string' && id.length <= 512 && id.trim() && !/[\p{Cc}]/u.test(id) &&
    typeof text === 'string' && text.length <= MAX_FRAME && text.trim() && !text.includes('\0') && text.isWellFormed());
}

export async function startDshHost({ stateDir, list, deliver }) {
  checkDebug();
  const dir = await privateDirectory(stateDir);
  const file = path.join(dir, 'host.json');
  const key = randomBytes(32);
  const generation = randomBytes(16).toString('hex');
  const server = tls.createServer({ ...transport, handshakeTimeout: 3000,
    pskCallback: (_, identity) => identity === generation ? key : null });
  server.maxConnections = 16;
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    const timer = setTimeout(() => socket.destroy(), TIMEOUT);
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket); });
  });
  server.on('secureConnection', socket => {
    socket.on('error', () => socket.destroy());
    receive(socket, async request => {
      if (!request || !validInput(request)) return socket.destroy();
      const sending = request.method === 'deliver';
      try {
        const result = sending
          ? await deliver({ id: request.id, text: request.text, ...(request.sender && { sender: request.sender }) })
          : await list(request.sender);
        const frame = JSON.stringify(sending ? { accepted: true } : { sessions: result }) + '\n';
        if (Buffer.byteLength(frame) > MAX_FRAME) return socket.destroy();
        socket.end(frame);
      } catch (error) {
        const reason = !error?.deliveryUnknown && refusals.has(error?.reason)
          ? error.reason : sending ? 'delivery_unconfirmed' : 'route_unverified';
        socket.end(JSON.stringify({ reason }) + '\n');
      }
    }, () => socket.destroy());
  });

  let closing;
  const close = () => closing ??= (async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    if (!fs.existsSync(file)) return;
    await withStateLockAsync(dir, () => {
      if (registration(dir)?.generation === generation) fs.unlinkSync(file);
    }, { stateDir });
  })();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint(generation), resolve);
    });
    await withStateLockAsync(dir, () => {
      const prior = registration(dir);
      if (prior && processAlive(prior.pid)) throw failure('A DSH profile is already registered here.', 'state_busy');
      replaceTextSync(file, JSON.stringify({ pid: process.pid, generation, key: key.toString('hex') }));
    }, { stateDir });
    return { close };
  } catch (error) {
    await close().catch(() => {});
    if (error.reason) throw error;
    throw badState();
  }
}

export async function requestDsh({ stateDir, method, id, text, sender, signal }) {
  throwIfStopped(signal);
  checkDebug();
  if (!validInput({ method, id, text, sender })) throw invalid();
  const sending = method === 'deliver';
  const frame = JSON.stringify(sending ? { method, id, text, sender } : { method, sender }) + '\n';
  if (Buffer.byteLength(frame) > MAX_FRAME) throw invalid();
  const host = registration(path.join(resolveStateDirectory(stateDir), 'dsh'));
  if (!host || !processAlive(host.pid)) throw noRoute();

  return new Promise((resolve, reject) => {
    let sent = false, finished = false;
    const socket = tls.connect({ ...transport, path: endpoint(host.generation),
      pskCallback: () => ({ identity: host.generation, psk: Buffer.from(host.key, 'hex') }),
      // Server identity is proven by PSK rather than an X.509 certificate.
      checkServerIdentity: () => undefined });
    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (error) reject(error); else resolve(result);
    }
    const onAbort = () => finish(sent ? uncertain() : stopError(signal));
    const broken = () => finish(sent ? uncertain() :
      failure('The local DSH host could not be verified.', 'route_unverified'));
    const remaining = remainingMs(signal);
    const timer = setTimeout(() => {
      if (remaining <= TIMEOUT && !sent) finish(new CallDeadlineError(signal));
      else broken();
    }, Math.min(TIMEOUT, remaining));
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('error', broken);
    socket.once('close', broken);
    socket.once('secureConnect', () => {
      if (finished) return;
      try {
        if (sending) beforeWrite(signal);
        else throwIfStopped(signal);
        sent = sending;
        socket.write(frame);
      } catch (error) { return finish(sent ? uncertain() : error); }
      receive(socket, response => {
        if (refusals.has(response?.reason)) return finish(failure('DSH refused this request.', response.reason));
        if (sending && response?.accepted === true) return finish();
        if (!sending && Array.isArray(response?.sessions)) return finish(null, response.sessions);
        broken();
      }, broken);
    });
  });
}
