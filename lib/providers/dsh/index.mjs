// A DSH Web profile explicitly loads the companion bundle. The bridge never
// opens a saved conversation, starts Harness, or connects to its general API.
import { throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { codexPeerContent, formatSenderLabel, quoted, sanitizeSingleLine } from '../../peer-framing.mjs';
import { hasDshHost, requestDsh } from './transport.mjs';

const id = 'dsh';
const maxListLimit = 100;
export function validateDshId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(value)) {
    throw failure('Select an exact live DeepSeek Harness session ID.', 'invalid_argument');
  }
  return value;
}

async function list({ limit = 20 }, { signal, dshSender: sender }, { stateDir }) {
  const sessions = await requestDsh({ stateDir, method: 'list', sender, signal });
  if (!Array.isArray(sessions)) throw failure('Invalid DeepSeek Harness catalog.', 'protocol_incompatible');
  const conversations = sessions.slice(0, limit).map(session => ({
    app: id, id: validateDshId(session.id),
    title: sanitizeSingleLine(session.title, 512, ''),
    cwd: sanitizeSingleLine(session.cwd, 4096, '', { collapseSpaces: false }),
    status: session.status === 'running' ? 'active' : 'idle',
  }));
  return { app: id, conversations, warnings: [] };
}

async function listPanelCatalog({ config, exchange, signal, ownerThreadId }) {
  const rows = new Map();
  const warnings = [];
  if (hasDshHost(config.stateDir)) {
    try {
      const { conversations } = await list({ limit: maxListLimit }, { signal, dshSender: { kind: 'codex', id: ownerThreadId } }, config);
      for (const { id: session_id, ...row } of conversations) {
        rows.set(session_id, { ...row, session_id, live: true, last_activity_at: null, last_contact_at: null });
      }
    } catch {
      throwIfStopped(signal);
      warnings.push('Could not list DeepSeek Harness sessions. Check the local DSH bundle with bridge_doctor.');
    }
  }
  for (const [session_id, last_contact_at] of exchange?.contacts ?? []) {
    const row = rows.get(session_id) ?? { app: id, session_id, title: '', cwd: '', live: false, last_activity_at: null };
    rows.set(session_id, { ...row, last_contact_at });
  }
  return { sessions: [...rows.values()], warnings, publicWarnings: warnings, next_cursor: null };
}

function validateSend(args) {
  if (args.message.includes('\0')) throw failure('A DSH message cannot contain NUL.', 'invalid_argument');
  return { to: { kind: id, id: validateDshId(args.target_id) }, draftExtra: {} };
}

async function deliver({ route, messageId, message, context, config, signal, commit }) {
  const text = codexPeerContent({
    fromKind: route.from.kind, fromId: route.from.id, bridgeMessageId: messageId, body: message,
    manual: context.manual === true,
  });
  return commit(async () => {
    await requestDsh({ stateDir: config.stateDir, method: 'deliver', id: route.to.id, text, sender: route.from, signal });
    return { status: 'written', method: 'dsh/steer', acknowledged: false };
  });
}

async function doctor(context, config, { signal, dshSender }) {
  const { conversations } = await list({ limit: 1 }, { signal, dshSender }, config);
  const reachable = conversations.length > 0;
  const diagnosis = reachable ? undefined
    : { reason: 'target_unavailable', next_action: 'Open a permitted DSH main conversation in the profile running the bridge.' };
  return { reachable, diagnosis, checks: [{
    name: 'dsh_host', status: reachable ? 'pass' : 'fail',
    detail: reachable ? 'DeepSeek Harness has a live main conversation.' : 'DeepSeek Harness has no eligible live conversations.',
    ...(diagnosis ? { reason: diagnosis.reason } : {}),
  }] };
}

export const dshProvider = Object.freeze({
  id, displayName: 'DeepSeek Harness', direction: 'to_dsh', ledgerPrefix: 'dsh:', maxListLimit,
  panel: Object.freeze({
    shortName: 'DSH', accent: '#2563EB',
    handoffTooltip: 'DeepSeek Harness accepted the message into a live session inbox. This is not a read receipt.',
  }),
  ledgerId: who => 'dsh:' + who.sessionId,
  senderEndpoint: who => ({ kind: id, id: who.sessionId }),
  senderLabel: who => formatSenderLabel('DeepSeek Harness session', who.sessionId),
  clientName: () => id,
  manualNoticeTarget: sessionId => 'DeepSeek Harness session ' + quoted(sessionId),
  validateHistoryId: validateDshId,
  isRelevant: (config, { who, application }) => who?.kind === id || application === id || hasDshHost(config.stateDir),
  list, listPanelCatalog, validateSend, deliver, doctor,
});
