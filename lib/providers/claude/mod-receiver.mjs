import { throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';

const interactive = new Set(['cli', 'claude-desktop', 'claude-desktop-3p', 'claude-vscode']);
const idleMs = 30_000;
const shutdownMs = 10_000;
const claimActions = new Set(['settle', 'abandon', 'release']);
const changed = () => failure('Claude changed conversation or reloaded the receiving mod.', 'caller_changed');

function sameWindow(a, b) {
  return a.sessionId === b.sessionId && a.pid === b.pid && a.procStart === b.procStart &&
    a.pidDomain === b.pidDomain && a.entrypoint === b.entrypoint && a.socketPath === b.socketPath && a.token === b.token;
}

/** One connection to one Claude parent. A receiver instance owns its claim until settlement or retirement.
 * `forward(endpoint, { text, from }, signal)` writes one queued message to that window's native inbox. */
export function claudeModReceiver({ resolve, open, forward }) {
  let binding;
  let stopped = false;
  let revision = 0;
  const handing = new Map();
  const shutdown = new AbortController();

  // Work belongs to this exact Claude window. When the mod cannot submit it (an inbound policy, an
  // unloaded mod, a stopping server), the same window's native inbox gets what Claude never saw.
  // That write rechecks the conversation, so after a /clear or /resume nothing is delivered.
  function retire(current, handOff = false, legacyClose = false) {
    if (!current || current !== binding) return Promise.resolve();
    binding = undefined;
    revision++;
    clearTimeout(current.expiry);
    if (current.declinedId) {
      // Older hooks use settle(false) then close for an inbound-policy change. A subsequent
      // take instead completes an ordinary refusal. Legacy senders still get their receipt immediately.
      if (legacyClose) current.inbox.release(current.declinedId);
      else current.inbox.settle(current.declinedId, false);
    }
    if (handOff && current.claim && !current.exposedId) current.inbox.release(current.claim.id);
    const pass = handOff && forward ? { forward: item => forward(current.endpoint, item, shutdown.signal),
      signal: shutdown.signal, isStopping: () => stopped, exposedId: current.exposedId ?? null } : undefined;
    const closing = Promise.resolve(current.inbox.close(pass)).catch(() => { /* A later publication can replace the record. */ });
    handing.set(closing, current.endpoint);
    closing.finally(() => handing.delete(closing));
    return closing;
  }

  // The owning mod polls between prompts and renews while Claude holds one. Silence means
  // its module was unloaded or replaced, so release the window instead of keeping a queue nobody reads.
  function watch(current) {
    clearTimeout(current.expiry);
    current.expiry = setTimeout(() => {
      if (current.taking) watch(current); else void retire(current, true);
    }, idleMs);
    current.expiry.unref();
  }

  async function call(args, { metadata, callerSessionId, signal }) {
    // Claude supplies this metadata for $.mcp.call. A model tool_use has a different ID.
    // The marker is evidence only on this connection, after the OS identity check below.
    if (typeof metadata['claudecode/toolUseId'] !== 'string' || !metadata['claudecode/toolUseId'].startsWith('toolu_plugin_') ||
        Object.hasOwn(metadata, 'claudecode/agentId') || Object.hasOwn(metadata, 'claudecode/parentToolUseId')) {
      throw failure('Receiving requires a plugin call from the main Claude session.', 'access_denied');
    }
    const claimAction = claimActions.has(args.action);
    if ((claimAction ? !args.id : 'id' in args && args.action !== 'hand_off') ||
        ('unsubmitted' in args && (args.action !== 'hand_off' || 'id' in args || args.unsubmitted !== true)) ||
        (args.action === 'settle' ? typeof args.accepted !== 'boolean' : 'accepted' in args)) {
      throw failure('Settle, abandon and release require a claim ID. Only settle takes a confirmed disposition.', 'invalid_argument');
    }
    const observedRevision = revision, observedBinding = binding;
    const endpoint = await resolve(signal);
    throwIfStopped(signal);
    if (stopped || revision !== observedRevision) throw changed();
    if (binding && !sameWindow(binding.endpoint, endpoint)) {
      if (binding !== observedBinding) throw changed();
      void retire(binding); // Detaches now; generation-checked disk cleanup need not delay the new chat.
      if (args.action !== 'take') throw changed();
    }
    if (!interactive.has(endpoint.entrypoint) || !callerSessionId ||
        callerSessionId !== endpoint.sessionId || args.session_id !== endpoint.sessionId) throw changed();
    if (binding && binding.instance !== args.instance) throw failure('Another mod instance owns this receiver.', 'access_denied');
    if (args.action === 'close' || args.action === 'discard' || args.action === 'hand_off') {
      // An earlier take can still be proving its caller while the mod is being unloaded.
      if (!binding) revision++;
      // A hand-off can name the claim the mod took but never showed Claude; it goes first.
      else if (binding.claim && (binding.claim.id === args.id || args.unsubmitted)) binding.exposedId = undefined;
      const closing = retire(binding, args.action !== 'discard', args.action === 'close');
      if (args.action === 'discard') await closing;
      return {};
    }
    if (!binding) {
      // The receiver may have expired after a successful settlement whose reply was lost.
      if (claimAction || args.action === 'renew') return {};
      if (args.action !== 'take') throw changed();
      // The retiring listener remains the address for this window until its FIFO has drained.
      if (Array.from(handing.values()).some(prior => sameWindow(prior, endpoint))) return { nativeHandoff: true };
      binding = { endpoint, instance: args.instance, inbox: open(endpoint) };
    }
    const current = binding;
    watch(current);
    if (args.action === 'renew') {
      current.inbox.renew();
      return {};
    }
    if (claimAction) {
      current.inbox.renew?.();
      if (current.claim?.id !== args.id) {
        // A released claim returns with the same ID, so only an unclaimed ID can repeat a finished call.
        if (current.last?.id === args.id && current.last.action === args.action && current.last.accepted === args.accepted) return {};
        throw failure('This message is not claimed by this mod instance.', 'invalid_argument');
      }
      if (args.action === 'settle' && args.accepted === false && current.claim.queued) {
        current.declinedId = args.id;
      } else {
        const settled = args.action === 'settle' ? current.inbox.settle(args.id, args.accepted)
          : args.action === 'abandon' ? current.inbox.abandon(args.id) : current.inbox.release(args.id);
        if (settled === false) throw failure('The inbox no longer owns this claim.', 'delivery_unconfirmed');
      }
      current.claim = undefined;
      current.exposedId = undefined;
      current.last = { id: args.id, action: args.action, accepted: args.accepted };
      return {};
    }
    if (current.taking) throw failure('This receiver already has a poll in progress.', 'target_busy');
    current.taking = true;
    try {
      if (current.declinedId) {
        current.inbox.settle(current.declinedId, false);
        current.declinedId = undefined;
      }
      // A take or its final identity proof can lose its response. Until the same instance
      // settles, return that claim again, after rechecking the live window each time.
      // Replaying the claim skips inbox.take(), which normally extends the listener's lease.
      if (current.claim) current.inbox.renew();
      const item = current.claim ?? await current.inbox.take({ signal });
      if (binding !== current) throw changed();
      if (!item) return { nativeHandoff: true };
      current.claim = item;
      const latest = await resolve(signal);
      throwIfStopped(signal);
      if (binding !== current || !sameWindow(endpoint, latest)) throw changed();
      if (current.claim !== item) return { nativeHandoff: true };
      current.exposedId = item.id;
      return { id: item.id, text: item.text, recoverable: true, nativeHandoff: true };
    } catch (error) {
      if (error.reason === 'caller_changed') void retire(current);
      throw error;
    } finally {
      current.taking = false;
      if (binding === current) watch(current);
    }
  }

  return {
    call,
    // A stopping server hands its queue over too, within a bound: a closing Claude may never answer.
    async close() {
      stopped = true;
      const timer = setTimeout(() => shutdown.abort(), shutdownMs);
      timer.unref();
      void retire(binding, true);
      await Promise.all(handing.keys());
      clearTimeout(timer);
    },
  };
}
