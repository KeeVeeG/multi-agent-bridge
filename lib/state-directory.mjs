import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pinnedPowerShellPath, scrubChildEnv } from './child-env.mjs';
import { throwIfStopped } from './call-time.mjs';
import { failure } from './outcome.mjs';

const currentVariable = 'MULTI_AGENT_BRIDGE_STATE_DIR';
const oldVariables = ['CLAUDE_CODEX_BRIDGE_STATE_DIR', 'CODEX_CLAUDE_BRIDGE_STATE_DIR'];

function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}
export const defaultStatePath = (homeDir = os.homedir()) => path.join(homeDir, '.local', 'share', 'multi-agent-bridge');
export const legacyStatePaths = (homeDir = os.homedir()) => [
  path.join(homeDir, '.local', 'share', 'claude-codex-bridge'),
  path.join(homeDir, '.local', 'share', 'codex-claude-desktop-bridge'),
];

function lstat(directory) {
  try { return fs.lstatSync(directory, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function sameIdentity(a, b) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function inspectDirectory(directory) {
  const selected = lstat(directory);
  if (!selected) {
    const { ancestor, tail } = splitExistingAncestor(directory);
    return { directory: tail.length ? path.join(ancestor.directory, ...tail) : ancestor.directory };
  }
  const before = selected.isSymbolicLink() ? fs.statSync(directory, { bigint: true }) : selected;
  const real = fs.realpathSync.native(directory);
  const after = lstat(real);
  if (!before.isDirectory() || !after?.isDirectory() || after.isSymbolicLink() ||
      (before.ino !== 0n && !sameIdentity(before, after))) throw new Error('Invalid state directory');
  return { directory: real, identity: before };
}

function sameDirectory(a, b) {
  if (a.identity && b.identity) {
    if (a.identity.ino !== 0n && b.identity.ino !== 0n) return sameIdentity(a.identity, b.identity);
    return a.directory === b.directory;
  }
  if (a.identity || b.identity) return false;
  return process.platform === 'win32'
    ? a.directory.toLowerCase() === b.directory.toLowerCase()
    : a.directory === b.directory;
}

function splitExistingAncestor(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    const stat = lstat(current);
    if (stat) {
      return { ancestor: inspectDirectory(current), tail: tail.reverse() };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return { ancestor: { directory: current }, tail: tail.reverse() };
    }
    tail.push(path.basename(current));
    current = parent;
  }
}

function sameLogicalPath(a, b) {
  const infoA = splitExistingAncestor(a);
  const infoB = splitExistingAncestor(b);
  if (infoA.tail.length !== infoB.tail.length) return false;
  if (!sameDirectory(infoA.ancestor, infoB.ancestor)) return false;
  return infoA.tail.every((segment, index) => (
    process.platform === 'win32'
      ? segment.toLowerCase() === infoB.tail[index].toLowerCase()
      : segment === infoB.tail[index]
  ));
}

const pathKey = directory => process.platform === 'win32' ? directory.toLowerCase() : directory;

function pinKey(directory) {
  const { ancestor, tail } = splitExistingAncestor(directory);
  const canonical = tail.length ? path.join(ancestor.directory, ...tail) : ancestor.directory;
  return pathKey(canonical);
}

/** Resolve an explicit root (including any junction) before handing it to state readers and writers. */
export function resolveStateDirectory(directory) {
  try { return inspectDirectory(path.resolve(directory)).directory; }
  catch { throw failure('The shared state location is not a verifiable directory. Check the configured path, its link target, and your access to it.', 'state_unavailable'); }
}

const legacyPins = new Map();
const movedPin = () => failure('The pinned previous ledger moved or changed while this bridge was running. Do not recreate it or resend. Stop all apps, check which directory contains the original receipts, and pin all writers to it.', 'state_unavailable');

function verifyLegacyPeers(live, peers) {
  for (const peerPath of peers) {
    const peer = inspectDirectory(peerPath);
    if (peer.identity && !sameDirectory(live, peer)) return false;
  }
  return true;
}

// A released process may rename the legacy default *after* selection. Never recursively create
// through such a pin: if it disappears between the check and mkdir of a child, ENOENT is safe.
export function ensureStateDirectory(directory) {
  const absolute = path.resolve(directory);
  if (!legacyPins.size) { fs.mkdirSync(absolute, { recursive: true, mode: 0o700 }); return; }
  let probe = absolute, pin;
  for (;;) {
    let key;
    const literal = pathKey(probe);
    try { key = pinKey(probe); } catch { key = literal; }
    // A replacement junction can change the canonical lookup key itself.
    pin = legacyPins.get(literal) ?? legacyPins.get(key);
    if (pin && pathKey(pin.root) !== key) throw movedPin();
    if (pin) break;
    const next = path.dirname(probe);
    if (next === probe) { fs.mkdirSync(absolute, { recursive: true, mode: 0o700 }); return; }
    probe = next;
  }
  const root = pin.root;
  const verify = () => {
    try {
      const live = inspectDirectory(root);
      if (!live.identity || !sameIdentity(live.identity, pin.identity) ||
          (pin.source !== root && !sameDirectory(live, inspectDirectory(pin.source))) ||
          !verifyLegacyPeers(live, pin.peers)) throw movedPin();
    } catch (error) {
      if (error?.reason === 'state_unavailable') throw error;
      throw movedPin();
    }
  };
  verify();
  let current = root;
  for (const component of path.relative(probe, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try { fs.mkdirSync(current, { mode: 0o700 }); }
    catch (e) { if (e.code !== 'EEXIST' || !fs.lstatSync(current).isDirectory()) throw e; }
  }
  verify();
}

const stoppedWriters = 'Fully quit all bridge apps, stop bridge servers and installers, and back up the existing state before changing directories.';
const legacyPin = `To keep the old directory, pin ${currentVariable} to that real directory in all apps (use CLAUDE_CODEX_BRIDGE_STATE_DIR for 1.x writers or CODEX_CLAUDE_BRIDGE_STATE_DIR for pre-1.0 writers).`;

/** Never move a ledger online. Released writers can stay bound to its old path,
 * and 1.0.x can still rename a legacy-only default unless explicitly pinned away
 * from its default. A new lock or marker cannot fence either of those writers.
 */
export function defaultStateDir({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const destination = path.resolve(defaultStatePath(homeDir));
  const sources = legacyStatePaths(homeDir).map(candidate => path.resolve(candidate));
  const configuredRaw = readEnvLast(env, currentVariable, platform);
  const configured = configuredRaw ? path.resolve(configuredRaw) : destination;
  try {
    const selected = inspectDirectory(configured);
    // A 1.0.x process can still rename the old default behind an explicit pin. A missing
    // pin is never permission to recreate that ledger. Compare deepest existing ancestors
    // by identity and trailing segments case-insensitively on Windows.
    const matchedLegacy = sources.find(source => sameLogicalPath(configured, source));
    let pendingLegacyPin = null;
    if (matchedLegacy) {
      if (!selected.identity) throw failure(`The pinned previous state directory (~/.local/share/${path.basename(matchedLegacy)}) is missing; an older bridge may have moved it. Do not recreate it or repeat a message. ${stoppedWriters} Check the current default and configure all apps to use the directory containing the original receipts.`, 'state_unavailable');
      const peers = [destination, ...sources.filter(source => source !== matchedLegacy)];
      const keys = [...new Set([pathKey(matchedLegacy), pinKey(selected.directory)])];
      if (keys.some(key => legacyPins.has(key) && !sameIdentity(legacyPins.get(key).identity, selected.identity)) ||
          legacyPins.size + keys.filter(key => !legacyPins.has(key)).length > 64) throw movedPin();
      if (!verifyLegacyPeers(selected, peers)) throw failure(`The old and current state directories are separate. Do not resend. ${stoppedWriters} Reconcile their receipts before selecting either copy.`, 'state_unavailable');
      pendingLegacyPin = { keys, value: { root: selected.directory, source: matchedLegacy, identity: selected.identity, peers } };
    }
    const targetsDestination = sameLogicalPath(configured, destination);
    for (const oldVariable of oldVariables) {
      const oldRaw = readEnvLast(env, oldVariable, platform);
      if (oldRaw) {
        const oldPath = path.resolve(oldRaw);
        if (!sameLogicalPath(oldPath, configured)) {
          throw failure(`The old state setting (${oldVariable}) points away from the ${targetsDestination ? 'current default' : 'selected state directory'}. ${stoppedWriters} Set ${currentVariable} to the authoritative real directory in all apps. Do not retry deliveries until you have checked that ledger.`, 'state_unavailable');
        }
      }
    }
    if (pendingLegacyPin) for (const key of pendingLegacyPin.keys) legacyPins.set(key, pendingLegacyPin.value);
    if (!targetsDestination) {
      let normal;
      try { normal = inspectDirectory(destination); } catch { /* No known alias; honor the explicit override. */ }
      if (!normal || !sameDirectory(selected, normal)) return selected.directory;
    }
    const existingLegacy = [];
    for (const source of sources) {
      const old = inspectDirectory(source);
      if (old.identity && !sameDirectory(old, selected)) existingLegacy.push(source);
    }
    if (existingLegacy.length > 0) {
      const names = existingLegacy.map(source => `~/.local/share/${path.basename(source)}`).join(', ');
      const detail = selected.identity
        ? `The old (${names}) and current default (~/.local/share/multi-agent-bridge) state directories are separate. Compare their delivery records with the receiving conversations. Do not resend from either copy. After reconciling, archive the unused directory outside the default locations or pin all apps to a separate reconciled directory.`
        : `The old default state directory (${names}) still exists. Move it to ~/.local/share/multi-agent-bridge only after all writers are stopped, or keep it and configure all apps to use it.`;
      throw failure(`${detail} ${stoppedWriters}${selected.identity ? '' : ` ${legacyPin}`}`, 'state_unavailable');
    }
    return selected.directory;
  } catch (error) {
    if (error.reason === 'state_unavailable') throw error;
    throw failure(`The bridge could not verify which state directory to use. Check access to the configured and previous state locations. ${stoppedWriters}`, 'state_unavailable');
  }
}

// Keep the existing doctor warning for a deliberate pin to an old default.
export function stateDirectoryWarning(directory, { homeDir = os.homedir() } = {}) {
  try {
    const selected = inspectDirectory(path.resolve(directory));
    for (const candidate of legacyStatePaths(homeDir)) {
      const previous = path.resolve(candidate);
      let old;
      try { old = inspectDirectory(previous); } catch { continue; }
      if (old.identity && sameDirectory(old, selected)) {
        return `The bridge uses the previous state directory (~/.local/share/${path.basename(previous)}). ${legacyPin} Do not start an unpinned 1.0.x process; it can still move that directory.`;
      }
    }
  } catch { /* Selection and the state-directory check report unreadable paths. */ }
}

const run = promisify(execFile);
// Use SIDs rather than localized account names. This is a conservative ACL
// warning, not an Effective Access check (deny ACEs and group expansion vary).
const ACL_PROBE = `
$ErrorActionPreference = 'Stop'
# Read only the DACL and owner. Do not load a provider module or translate account names.
try { $acl = [IO.Directory]::GetAccessControl($env:BRIDGE_ACL_TARGET, [Security.AccessControl.AccessControlSections]'Access, Owner') }
catch { exit 11 }
$sid = [System.Security.Principal.SecurityIdentifier]
$trusted = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
$rootExists = $env:BRIDGE_ACL_PARENT -eq '0'
$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $raw.DiscretionaryAcl -or ($rootExists -and $acl.GetOwner($sid).Value -notin $trusted)) { 'review'; exit }
foreach ($ace in $acl.GetAccessRules($true, $true, $sid)) {
  if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -in ($trusted + 'S-1-3-0')) { continue }
  $inherit = $ace.InheritanceFlags -ne 'None'
  $applies = ($ace.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0
  # List/read data, create/write/append, delete child/object, change ACL/ownership, generic rights.
  if (($inherit -or ($rootExists -and $applies)) -and ([int]$ace.FileSystemRights -band 0xF00D0047)) { 'review'; exit }
}
'clear'
`;

/** Check state-directory permissions for doctor only; never modify ACLs/modes or expose paths/SIDs in the result. */
export async function stateDirectoryPrivacyWarning(directory, { signal, timeoutMs = 8000 } = {}) {
  throwIfStopped(signal);
  if (process.platform !== 'win32') {
    try {
      const root = path.resolve(directory);
      if (!lstat(root)) return;
      const real = resolveStateDirectory(root);
      const stat = fs.lstatSync(real);
      if (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
        return 'The shared state directory ownership or permissions may grant other local accounts access to plaintext delivery records. Restrict it to your user (chmod 700) and stop all apps before changing or moving state.';
      }
    } catch {
      return 'The bridge could not verify the shared state directory’s permissions. Restrict it to your user (chmod 700) and stop all apps before changing or moving state.';
    }
    return;
  }
  const remedy = 'Use a private per-user state directory in all apps. Review Windows Properties > Security > Advanced (including inheritance and existing delivery files); stop all apps before moving state. The bridge does not change ACLs.';
  let detail = 'The state path could not be resolved.';
  try {
    const root = path.resolve(directory);
    let target = root;
    while (!lstat(target)) {
      const parent = path.dirname(target);
      if (parent === target) throw new Error('State parent not found');
      target = parent;
    }
    const real = resolveStateDirectory(target);
    detail = 'The Windows permissions probe did not complete.';
    const { stdout } = await run(pinnedPowerShellPath(process.env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ACL_PROBE], {
        env: { ...scrubChildEnv(process.env), BRIDGE_ACL_TARGET: real, BRIDGE_ACL_PARENT: target === root ? '0' : '1' },
        maxBuffer: 4096, timeout: timeoutMs, windowsHide: true, signal,
      });
    throwIfStopped(signal);
    if (stdout.trim() === 'clear') return;
    if (stdout.trim() === 'review') return `The Windows state directory or its inherited permissions may grant other accounts access to plaintext delivery records. ${remedy}`;
    detail = 'The Windows permissions probe returned an unrecognized result.';
  } catch (error) {
    throwIfStopped(signal);
    if (error.code === 11) detail = 'Windows could not read the directory security descriptor.';
    else if (error.killed) detail = 'The Windows permissions probe timed out.';
  }
  return `The bridge could not verify the Windows state directory's permissions. ${detail} ${remedy}`;
}
