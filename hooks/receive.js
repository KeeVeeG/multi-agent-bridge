// Claude supplies the validated userConfig values at activation and reloads the
// module when they change. Project settings cannot enable this option.
const RETRY_MS = 15_000;
const RENEW_MS = 8_000;
// After Esc or Stop, Claude refuses or drops prompts until the user's next input.
const INTERRUPTED = /the session was stopped and nobody has sent input since|was removed from the queue before it ran/;

async function permitsInbox($) {
  const key = "crossSessionInbound";
  const [merged, ...layers] = await Promise.all([$.settings.read({ key }),
    ...["policy", "flag", "user", "project", "local"].map(source => $.settings.read({ key, source }))]);
  // A merged restriction can come from the host or a plugin. An accepting merge
  // must not mask a stricter project/local layer or any malformed file value.
  const allows = v => v === undefined || v === "accept";
  if (layers.some(v => !allows(v) && v !== "hold" && v !== "refuse")) return false;
  return allows(merged) && allows(layers.slice(0, 3).find(v => v !== undefined)) && layers.slice(3).every(allows);
}

async function callInbox($, run, args) {
  const reply = await $.mcp.call(run.server, "claude_mod_inbox", {
    session_id: run.sessionId, instance: run.instance, ...args
  });
  if (reply.isError) {
    let reason = reply._meta?.["multi-agent-bridge/outcome"]?.outcome?.reason;
    if (!reason && reply.content?.[1]?.type === "text") {
      try { reason = JSON.parse(reply.content[1].text).outcome?.reason; } catch { /* Older host diagnostics. */ }
    }
    throw Object.assign(new Error("Claude bridge inbox unavailable"), { reason });
  }
  // Some Claude versions expose only MCP text content to mods.
  return reply.structuredContent ?? JSON.parse(reply.content.find(part => part.type === "text").text);
}

async function closeLegacy($, binding, unseenId) {
  if (unseenId) {
    try { await callInbox($, binding, { action: "settle", id: unseenId, accepted: false }); }
    catch { /* This older receiver may already have expired the claim. */ }
  }
  await callInbox($, binding, { action: "close" });
}

// Keep the same close intent and instance across a lost reply. A later binding gets a new instance.
async function closeInbox($, run, args) {
  if (!run?.server) return;
  args ??= { action: run.nativeHandoff === false ? "close" : "discard" };
  const binding = { server: run.server, sessionId: run.sessionId, instance: run.instance };
  run.closePending = args;
  run.server = null;
  run.disposition = null;
  run.legacyClaim = false;
  try {
    if (args.action === "hand_off" && run.nativeHandoff === false) await closeLegacy($, binding, args.id);
    else {
      try { await callInbox($, binding, args); }
      catch (error) {
        // A restart can replace a capable MCP server with a released one. Only a
        // definitive protocol refusal permits the older close sequence.
        if (error.reason !== "invalid_argument" || args.action === "close") throw error;
        await closeLegacy($, binding, args.id);
      }
    }
    run.closePending = null;
    run.unsubmittedId = null;
    run.awaitingTake = false;
    run.nativeHandoff = undefined;
    run.instance = crypto.randomUUID();
  } catch { /* A live run retries before taking another item. */ }
}

function policyHandOff(run) {
  if (run.unsubmittedId) return { action: "hand_off", id: run.unsubmittedId };
  return run.awaitingTake ? { action: "hand_off", unsubmitted: true } : { action: "hand_off" };
}

async function connectInbox($, run) {
  const connection = await $.mcp.connect("multi-agent-bridge");
  if (!connection.isConnected || run.stopped) return false;
  run.server = connection.server;
  run.reconnect = false;
  return true;
}

async function finishClaim($, run) {
  await callInbox($, run, run.disposition);
  run.disposition = null;
  run.unsubmittedId = null;
  run.legacyClaim = false;
}

// A working chat can hold a submission until its next step, for minutes. Renewing shows
// the receiver that this mod is alive, so it keeps the queue and keeps accepting senders.
function renewWhileSubmitting($, run) {
  if (!run.nativeHandoff) return () => {};
  let timer, renewing = Promise.resolve();
  const arm = () => {
    timer = $.clock.after(RENEW_MS, () => {
      renewing = (run.server && !run.stopped ? callInbox($, run, { action: "renew" }) : Promise.resolve())
        .catch(() => { /* The next renewal or poll tries again. */ })
        .then(() => { if (timer && !run.stopped && run.server) arm(); else timer = null; });
      return renewing;
    });
  };
  arm();
  return async () => {
    timer?.cancel();
    timer = null;
    await renewing; // Keep this run's MCP calls in order.
  };
}

async function receive($, run, state) {
  if (state.submitting || run.stopped) return 500;
  if (run.closePending || !await permitsInbox($) || run.stopped) {
    if ((run.closePending || (run.reconnect && run.server)) && !run.stopped && !await connectInbox($, run)) return RETRY_MS;
    await closeInbox($, run, run.closePending ?? policyHandOff(run));
    return RETRY_MS;
  }
  if ((!run.server || run.reconnect) && !await connectInbox($, run)) return RETRY_MS;
  if (await $.session.id() !== run.sessionId || run.stopped) {
    await closeInbox($, run);
    return RETRY_MS;
  }
  // After Claude has seen a prompt, retry only its exact disposition, even if the
  // MCP reply was lost. The receiver can answer a repeated settlement harmlessly.
  if (run.disposition) {
    await finishClaim($, run);
    return 100;
  }
  run.unsubmittedId = null;
  run.awaitingTake = true;
  const item = await callInbox($, run, { action: "take" });
  run.awaitingTake = false;
  run.nativeHandoff = item.nativeHandoff === true;
  if (!item.id) return 500;
  run.unsubmittedId = item.id;
  run.legacyClaim = item.recoverable !== true;
  if (typeof item.text !== "string" || !item.text) throw new Error("Invalid bridge inbox item");
  if (run.stopped) return RETRY_MS;
  const allowed = await permitsInbox($);
  // A chat can switch during the settings reads, before session.load reaches the mod.
  if (await $.session.id() !== run.sessionId || run.stopped) {
    try { if (run.server) await callInbox($, run, { action: "settle", id: item.id, accepted: false }); }
    finally { await closeInbox($, run); }
    return RETRY_MS;
  }
  if (!allowed) {
    await closeInbox($, run, policyHandOff(run));
    return RETRY_MS;
  }
  // Omitting asUser preserves plugin attribution. With wait: false (Claude Code 2.1.333+)
  // a working chat can take the message at its next step. Claude skips this mod's own
  // hooks for its prompt, so the check above is the last one.
  state.submitting = run;
  const stopRenewing = renewWhileSubmitting($, run);
  run.unsubmittedId = null;
  let result;
  try { result = await $.prompt.submit({ text: item.text, wait: false }); }
  catch { /* A rejected promise can mean the prompt already entered the chat. */ }
  finally {
    await stopRenewing();
    state.submitting = null;
  }
  const entered = typeof result?.text === "string" && result.drop === undefined;
  const dropped = typeof result?.drop === "string" && result.text === undefined;
  if (run.stopped || !run.server) return RETRY_MS;
  // An interrupted chat gets the message again once the user writes; until then it keeps its place.
  const interrupted = run.nativeHandoff && dropped && INTERRUPTED.test(result.drop);
  if (interrupted) run.unsubmittedId = item.id;
  run.disposition = interrupted ? { action: "release", id: item.id }
    : entered || dropped ? { action: "settle", id: item.id, accepted: entered }
    : { action: "abandon", id: item.id };
  await finishClaim($, run);
  return interrupted ? RETRY_MS : 100;
}

function schedule($, run, state, delay) {
  if (run.stopped) return;
  run.timer = $.clock.after(delay, async () => {
    let wait = RETRY_MS;
    try { wait = await receive($, run, state); }
    catch (error) {
      if (run.legacyClaim || (run.disposition && ["invalid_argument", "delivery_unconfirmed", "access_denied"].includes(error?.reason))) {
        await closeInbox($, run, run.unsubmittedId ? { action: "hand_off", id: run.unsubmittedId } : { action: "hand_off" });
      } else run.reconnect = true;
    }
    schedule($, run, state, wait);
  });
}

function stop($, run) {
  run.stopped = true;
  run.timer?.cancel();
  void closeInbox($, run); // Best effort: never delay a chat change on an MCP call.
}

async function activate($, state) {
  const generation = ++state.generation;
  const sessionId = await $.session.id();
  if (state.generation !== generation || state.current?.sessionId === sessionId) return;
  if (state.current) stop($, state.current);
  const run = { sessionId, instance: crypto.randomUUID(), server: null, stopped: false, timer: null };
  state.current = run;
  schedule($, run, state, 1);
}

export function register(on, { receivePeerMessages = true } = {}) {
  if (receivePeerMessages !== true) return;
  const state = { current: null, submitting: null, generation: 0, interactive: false };
  on("session.start", async ($, event, next) => {
    const result = await next(event);
    state.interactive = event.isInteractive || ["desktop", "vscode"].includes(event.surface) ||
      ["claude-desktop", "claude-desktop-3p", "claude-vscode"].includes(await $.env.get("CLAUDE_CODE_ENTRYPOINT"));
    if (state.interactive) await activate($, state);
    return result;
  });
  on("session.attach", async ($, event, next) => {
    const result = await next(event);
    if (["desktop", "vscode"].includes(event.surface)) {
      state.interactive = true;
      await activate($, state);
    }
    return result;
  });
  on("session.load", async ($, event, next) => {
    const result = await next(event);
    // A /clear or /resume can bind a new session in the same process.
    if (state.interactive) await activate($, state);
    return result;
  });
  on("session.end", async ($, event, next) => {
    const run = state.current;
    if (!run || run.sessionId === event.sessionId) {
      state.generation++;
      state.current = null;
      if (run) stop($, run);
    }
    return next(event);
  });
}
