# Multi-Agent Bridge — Reference

Operator reference for installation options, upgrades, uninstall, per-client transports, send semantics, outcome codes, and offline lock recovery. For the quickstart overview, see [README.md](../README.md).

## Git marketplace install

Install Claude Code and Codex directly from the Git marketplace instead of the local installer. Add the Claude outbound `send` allow rule in `/permissions` yourself (`mcp__plugin_multi-agent-bridge_multi-agent-bridge__send`), and run `node scripts/install.mjs --antigravity` and/or `node scripts/install.mjs --opencode` from a checkout or native release ZIP if you also use Google Antigravity or OpenCode:

```powershell
claude plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
claude plugin install multi-agent-bridge@keeveeg --scope user
codex plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
codex plugin add multi-agent-bridge@keeveeg
```

If upgrading from v1.x via the Git marketplace, also retire the old `bridge-claude-codex@keeveeg` registration so both versions do not run concurrently:

```powershell
claude plugin uninstall bridge-claude-codex@keeveeg --scope user
codex plugin remove bridge-claude-codex@keeveeg
```

## Upgrading from 1.x or 0.x

The bridge never moves a live delivery ledger automatically.

1. Fully quit Claude Code, Codex, Google Antigravity, and OpenCode, and stop any running bridge servers, sidecars, OpenCode background services (`opencode service stop`), or installers. Back up `~/.local/share/claude-codex-bridge` (and `~/.local/share/codex-claude-desktop-bridge` if present).
2. Move `~/.local/share/claude-codex-bridge` to `~/.local/share/multi-agent-bridge` while everything is stopped, or keep the existing folder and pin `MULTI_AGENT_BRIDGE_STATE_DIR` to that real directory in all apps.
3. Replace any `CLAUDE_CODEX_BRIDGE_*` or `CODEX_CLAUDE_BRIDGE_*` environment variables with `MULTI_AGENT_BRIDGE_*` — the installer refuses legacy variables and `bridge_doctor` flags them.
4. Run `node scripts/install.mjs` (or your chosen client flags, such as `--claude --antigravity`, `--claude --opencode`, or `--codex --opencode`) and reload/restart all clients. The local installer retires verified 1.x/0.x user registrations and migrates Claude bridge `allow`/`ask`/`deny` rules to the v2.x tool names (existing `ask`/`deny` rules matching outbound `send` still block automatic grant until resolved). If you upgrade via the Git marketplace instead of `scripts/install.mjs`, also uninstall `bridge-claude-codex@keeveeg` in Claude and Codex.

## Uninstall

- **Claude Code:** run `claude plugin uninstall multi-agent-bridge@multi-agent-local --scope user` (or `@keeveeg` for Git marketplace installs), remove the marketplace with `claude plugin marketplace remove multi-agent-local` (or `claude plugin marketplace remove keeveeg`), then reload or restart Claude.
- **Codex:** run `codex plugin remove multi-agent-bridge@<marketplace>` (and `codex plugin marketplace remove keeveeg` for Git marketplace installs), then fully quit and reopen Codex.
- **Google Antigravity:** stop Antigravity and any running `antigravity-host.mjs` daemon, remove the `multi-agent-bridge-host` entry under `sidecars` in `~/.gemini/config/config.json` if you enabled it for Antigravity App, then remove `~/.gemini/config/plugins/multi-agent-bridge` and `~/.gemini/config/sidecars/multi-agent-bridge-host`.
- **OpenCode:** quit OpenCode (and run `opencode service stop` if the background service is running), remove the `multi-agent-bridge` entry under `mcp.servers` in `~/.config/opencode/opencode.json` (or `opencode.jsonc`, honoring `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME`), then remove `~/.config/opencode/multi-agent-bridge` and `~/.config/opencode/skills/bridge/SKILL.md`.
- **Optional cleanup:** remove `~/plugins/multi-agent-bridge`, the `multi-agent-bridge` entry in `~/.agents/plugins/marketplace.json`, the Claude `send` allow rule, and local state/backups (see [PRIVACY.md](PRIVACY.md)).

## Per-client setup and transport details

### Local installer options

- `--all` *(default)*: installs Claude Code and Codex, automatically includes Google Antigravity when `~/.gemini/config` exists, and automatically includes OpenCode when its config directory (`$OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`) or `~/.local/state/opencode/service.json` exists.
- `--claude`: installs for Claude Code and adds `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send` to user `permissions.allow` (existing `deny`/`ask` rules keep precedence).
- `--codex`: installs for Codex (stops if the plugin is disabled in Codex or its cache differs from verified stages).
- `--antigravity`: stages `~/.gemini/config/plugins/multi-agent-bridge/` and `~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json` without reading or modifying `~/.gemini/config/config.json` or `user_config.json`. On Windows, if a running Antigravity process locks the plugin directory against atomic rename, falls back to a transactional in-place live upgrade (snapshotting a verified sibling backup first, updating manifests and `.bridge-installed` last, preserving private ACLs, and rolling back in place on failure).
- `--opencode`: stages a standalone runtime copy in `<opencodeConfigDir>/multi-agent-bridge/`, installs `<opencodeConfigDir>/skills/bridge/SKILL.md`, and safely writes `mcp.servers["multi-agent-bridge"]` in `<opencodeConfigDir>/opencode.json` (preserving all existing v1 flat `mcp.<other>` and v2 `mcp.servers.<other>` entries, migrating any legacy flat `mcp["multi-agent-bridge"]` key, and leaving commented `opencode.jsonc` files untouched with a copy-paste snippet). Never modifies OpenCode permissions/policies or writes passwords to config. On Windows, falls back to the same transactional in-place live upgrade when a running OpenCode process locks the runtime directory.
- Combine any subset of `--claude`, `--codex`, `--antigravity`, and `--opencode` for custom installs (for example: `--claude --opencode`, `--antigravity --opencode`, `--claude --antigravity`, or `--claude --codex`).
- `--prepare-only`: stages files and local catalogs without invoking Claude or Codex CLIs or changing Claude permissions.

Claude loads its local-path stage in place (`~/plugins/multi-agent-bridge`); the installer stops before replacing any unmanaged directory or conflicting enabled marketplace source. Run from a Codex Desktop task when convenient to also register Desktop discovery.

### Google Antigravity setup

**Antigravity App**, **Antigravity IDE**, and **Antigravity CLI (`agy`)** share `~/.gemini/config/plugins/multi-agent-bridge/`. Inbound messages and `list_conversations({ app: "antigravity" })` need a running bridge host for each Language Server. Outbound sends from Antigravity can use the caller hooks without a host.

- **Antigravity App** uses the global sidecar at `~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json`. Enabling the bridge plugin alone leaves this separate sidecar disabled. Merge `"sidecars": { "multi-agent-bridge-host": { "enabled": true } }` into `~/.gemini/config/config.json`, preserving other entries, and restart the App. The installer leaves this setting unchanged.
- **Antigravity IDE, CLI (`agy`), or App without the sidecar** can run `node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs` in the background from an Antigravity chat shell. The host checks for an existing healthy instance for the same Language Server and exits when that server stops.
- **Automatic startup** requires `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. A plugin MCP server or hook may lack these variables even when the App sidecar or chat shell has them. When supplied, `scripts/mcp.mjs` can host the proxy directly and `hooks/antigravity-caller.mjs` can start the daemon with a 30-second cooldown per Language Server. Set `MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST=off` at install time to disable both automatic launches. This leaves explicitly enabled App sidecars and manual starts available. If the variables are absent after a registered host exits, the hook can show one restart notice on `SessionStart` or `PreInvocation`.
- **Caller identity & subagents:** Antigravity callers are identified per call via native MCP `_meta` (`antigravity.google/conversation_id`, `antigravity.google/tool_call_id`, `antigravity.google/parent_conversation_id`, `antigravity.google/root_conversation_id`, and `x-antigravity-turn-metadata`), lock-free `hooks/antigravity-caller.mjs` correlation, or `ANTIGRAVITY_CONVERSATION_ID`. Only main Antigravity conversations may use bridge tools; subagents are refused (`access_denied`, matching Claude Code and OpenCode).
- **Delivery & CLI fallback:** sends verify the target via `GetConversation` before delivering directly over loopback Connect HTTP+JSON `POST /exa.language_server_pb.LanguageServerService/SendAgentMessage`. Fallback to `agy` / `agentapi` CLI (`shell: false`) occurs only on guaranteed pre-delivery `unimplemented` or HTTP `404`/`405`/`501` responses. CLI lookup checks `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN` (explicit override; must be a local drive path on Windows or absolute path on macOS), then `ANTIGRAVITY_AGENTAPI_EXE`, `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/bin/agentapi(.bat)`, `~/.gemini/bin/agy(.exe)`, Windows `%LOCALAPPDATA%\agy\bin\agy.exe`, and `PATH`.
- **Message limits:** wrapped text must contain no NUL bytes or lone UTF-16 surrogates on any platform; on Windows it must also fit within **16,000 UTF-16 units** (and 32,000 units after Windows command-line quoting).

### OpenCode setup

**OpenCode v2** (`@opencode/cli` >= 2.0 / OpenCode Desktop v2) is supported across **CLI / TUI**, **Desktop App**, **Web UI (`opencode web`)**, and **ACP (`opencode acp`)** on both Windows and macOS with zero custom bridge sidecar daemon.

- **Version requirement:** OpenCode v2 only (`@opencode/cli` >= 2.0). Legacy OpenCode 1.x (`opencode-ai` 1.x) is unsupported because it lacks per-call MCP caller identity (`_meta["ai.opencode/sessionID"]`) and the shared `service.json` local service; if a v1 server responds (`404` on `/api/info`), `bridge_doctor` and bridge calls return `protocol_incompatible`.
- **Shared local background service (`service.json`):** OpenCode TUI, Desktop, Web, and ACP share one loopback HTTP service registered at `$XDG_STATE_HOME/opencode/service.json` (default `~/.local/state/opencode/service.json`, mode `0600`, falling back to `service-*.json` channel files) with HTTP Basic Auth. Discovery (`GET /api/session` + `GET /api/session/active`) and queued delivery (`POST /api/session/:id/prompt` with `delivery: "queue"`, `resume: true`, and deterministic `msg_bridge_*` idempotency) talk directly to this loopback service. After installing or updating, quit and reopen OpenCode and run `opencode service restart` if the background service is running.
- **Caller identity & `--standalone` caveat:** OpenCode v2 supplies `_meta["ai.opencode/sessionID"]` on every MCP tool call. Only main OpenCode sessions may use bridge tools or receive messages; subagent sessions (`parentID` set) are refused (`access_denied` for callers, `target_unavailable` for targets). Running OpenCode with `--standalone` disables the shared `service.json` HTTP server: outbound sends from that OpenCode session still work using OpenCode's per-call metadata (and include a `replyHint` noting that the return route is unverified), while inbound messaging and `list_conversations({ app: "opencode" })` require OpenCode running with its shared local service (without `--standalone`).
- **Manual `opencode.json` / `opencode.jsonc` configuration:** `node scripts/install.mjs --opencode` updates `<opencodeConfigDir>/opencode.json` automatically (or `<opencodeConfigDir>/opencode.jsonc` if it is strict JSON). If you keep comments or trailing commas in `opencode.jsonc`, the installer leaves `opencode.jsonc` untouched, stages the runtime and skill cleanly, and prints the exact snippet to paste (also remove any duplicate legacy v1 flat `mcp["multi-agent-bridge"]` entry if present):

```json
{
  "mcp": {
    "servers": {
      "multi-agent-bridge": {
        "type": "local",
        "command": ["node", "/absolute/path/to/.config/opencode/multi-agent-bridge/scripts/mcp.mjs"],
        "environment": {
          "MULTI_AGENT_BRIDGE_CLIENT": "opencode",
          "MULTI_AGENT_BRIDGE_STATE_DIR": "/absolute/path/to/.local/share/multi-agent-bridge",
          "MULTI_AGENT_BRIDGE_INSTALL_ROOT": "/absolute/path/to/.config/opencode/multi-agent-bridge"
        },
        "codemode": false,
        "protocol": "legacy"
      }
    }
  }
}
```

- **Environment variables:**
  - `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME`: config directory override (default `~/.config/opencode`).
  - `XDG_STATE_HOME` sets the base directory for `opencode/service.json` (default `~/.local/state`). Codex forwards it from its launch environment.
  - `MULTI_AGENT_BRIDGE_OPENCODE_URL` overrides file discovery with a loopback URL such as `http://127.0.0.1:<port>`, `http://[::1]:<port>` or `http://localhost:<port>`.
  - `MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE` selects an absolute path to OpenCode’s `service.json`, including its credentials. Clear any URL override first.
  - `MULTI_AGENT_BRIDGE_OPENCODE_USERNAME`: optional HTTP Basic Auth username override (default `opencode`).
  - `MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD` or `OPENCODE_SERVER_PASSWORD` supplies the password for an explicit URL only when the host passes it to the MCP process at runtime. The installer never writes passwords to configuration. The Codex adapter forwards the URL but excludes both password names. For authenticated access from Codex or any host that filters these variables, clear the URL and use automatic discovery or `MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE`.
  - `MULTI_AGENT_BRIDGE_OPENCODE_BIN`: optional local absolute path to the `opencode` executable for `bridge_doctor` CLI diagnostics.
- **Troubleshooting:**
  - `protocol_incompatible`: upgrade from OpenCode 1.x (`opencode-ai`) to OpenCode v2 (`@opencode/cli` >= 2.0) and restart OpenCode.
  - `route_unavailable`: start OpenCode v2 without `--standalone`, or run `opencode service start` / `opencode service restart`.
  - `route_unverified`: restart the OpenCode service (`opencode service restart`) so `service.json` credentials and PID match the running server, or check explicit URL credentials.
  - `version_mismatch`: quit and reopen OpenCode and run `opencode service restart` so the MCP server loads the staged version.
- **Uninstall:** see [Uninstall](#uninstall) above.

### DeepSeek Harness setup

The experimental DSH provider covers **live main sessions** in one local Web profile per bridge state directory. Tested on Windows with DSH 0.4.0-rc.1. Use the same build of Multi-Agent Bridge in the other client. A 1.x Claude–Codex Bridge installation cannot address DSH.

1. From a source checkout or unpacked release run `node scripts/install-dsh.mjs ../multi-agent-bridge-dsh`. The parent must exist. The script refuses to overwrite an existing directory and makes no changes to DSH or any account.
2. In the intended DSH Web profile, install the new directory as a local bundle. With the DSH CLI, run `dsh plugin --profile web add ../multi-agent-bridge-dsh` from the same working directory. Keep this directory available if the installation links to it. Check that `@local/multi-agent-bridge` is enabled. Restart the profile if required.
3. Check the bridge state directory on both sides. The default is `~/.local/share/multi-agent-bridge`. If you override `MULTI_AGENT_BRIDGE_STATE_DIR`, the profile and the sending MCP server must resolve it to the same private local directory.
4. Open two ordinary DSH conversations. From a different client call `list_conversations` with `{"app":"dsh"}`. Send a test message to one exact ID with the owner's permission. In that DSH conversation use `bridge_send` to reply to the source app and ID shown in the header. Check the other session has neither the message nor the outgoing receipt.

The DSH bundle registers `bridge_list_conversations`, `bridge_send`, `bridge_list_deliveries` and `bridge_doctor` with the host tool registry. These call the same service and argument validator as the stdio MCP tools. Do not configure a second copy as a generic DSH MCP server. The native bundle gets the actual calling agent on every call even when multiple sessions share a process. No separate `session_send_message` feature is required.

On each `bridge_send`, DSH supplies the model ID from the active request, falling back to the session configuration if needed. The bridge shows the ID in the sender header, or `unknown` if unavailable or unsafe to display. This is routing information reported by DSH, not proof of the backend used by a proxy. It does not change the sender address, stored message body or retry ID.

The DSH receiver adds a local reminder before incoming messages. It permits discussion within the user's authorization and asks the model to obtain explicit approval from the local user before sensitive actions such as modifying files. This is guidance for the model. Keep host tool permissions in place.

Only enable the bundle in a trusted profile. All its live, unarchived main sessions are eligible, including resident background sessions. Accepted input can start a turn and consume model usage. Busy agents process queued input at a later opportunity. A submitted delivery confirms inbox acceptance only. If no session is listed, open the target and check `bridge_doctor` before sending. The provider never cold-starts an agent or opens a network port.

To stop inbound delivery, disable the bundle or quit its profile. Remove the bundle using DSH's plugin manager before removing a linked staging directory. To upgrade, stage a fresh directory and switch the profile to that version.

**Optional offline integration test (Windows, Node 24).** In a source checkout, set `DSH_TEST_NODE_MODULES` to the absolute path of a DSH development runtime's `node_modules` directory containing `@deepseek-ai/dsh` and its runtime packages. Run `node --test test/integration/dsh-bridge.mjs`. This uses a disposable Web profile, two real AgentLoops, an in-memory model, and a synthetic Codex Desktop pipe. The test skips if the environment variable is unset. The default suite does not require DSH.

### Codex transports on Windows

`list_conversations({ app: "codex" })` merges Desktop and daemon discovery (`source` is discovery origin, not current client). `send({ app: "codex", transport })` selects:

- `auto` *(default)*: sends to a loaded daemon thread, or falls back to Desktop if absent; refuses ambiguous unloaded threads.
- `desktop`: local Codex Desktop app-tools pipe only.
- `terminal`: daemon or `codex queue` (requires an exact UUID target, no NUL bytes, and at most 16,000 UTF-16 units including the bridge wrapper).

Set `MULTI_AGENT_BRIDGE_DAEMON=off` to disable daemon/queue routes, or set `MULTI_AGENT_BRIDGE_CODEX_BIN` to the local path of `codex.exe`.

### macOS SSH host

1. Add an authenticated alias to `~/.ssh/config` for a host where Codex is installed and signed in.
2. Connect Codex Desktop through **Settings > Connections > SSH** and open the target chat on that connection.
3. Install with `MULTI_AGENT_BRIDGE_SSH_HOST=<alias> node scripts/install.mjs` (use the same alias on updates; it appears as `host_id: "ssh:<alias>"`).

On macOS without `MULTI_AGENT_BRIDGE_SSH_HOST`, Codex routes fail closed (`setup_incomplete`) with no local fallback, while Claude, Antigravity, and OpenCode work locally.

On macOS, the manual panel sends to the selected peer and records the delivery, but skips the copy to the originating Codex chat. The SSH alias identifies a destination. The panel cannot verify which host owns the calling thread, even if its ID matches a thread on that host. A failed copy does not require resending the peer message.

### Receive peer messages in Claude

The Claude bridge mod receiver is on by default for incoming Codex, Antigravity, and OpenCode messages and confirms `accepted_into_queue: true` once queued in memory. To use Claude's native inbox exclusively, open `/config` and turn off **Use bridge receiver for peer messages** (`receivePeerMessages`) for `multi-agent-bridge`.

If inbound policy (`crossSessionInbound`) switches to `hold` or `refuse`, or the mod stops responding for 30 seconds, the receiver attempts to forward pending messages in order to that window's native inbox. It retries at most twice, only when the target is busy or unverified and no write occurred. An uncertain write is never replayed. A persistent failure or shutdown can still lose an in-memory message. Check the receiving chat before resending. Print-mode (`claude -p`) and older installs use the native inbox directly.

## Send semantics & limits

- **Result shape:** `send` returns `{ delivery, outcome, summary }`.
- **Handoff vs. queue:** `submitted` confirms transport handoff; `delivery.accepted_into_queue: true` confirms queue admission (Claude mod receiver, Codex queue, running Antigravity targets, or OpenCode queued prompt delivery).
- **Compact receipts:** pass `include_message: false` to omit the echoed message text from the send receipt (it is still stored in the local ledger).
- **Idempotency & retries:** omit `message_id` for ordinary sends, or generate a fresh UUID before the first attempt to support exact lookup in `list_deliveries` and `retry_failed: true` on eligible recorded no-write failures. Switching `transport` on a recorded failed `message_id` requires a fresh `message_id` without `retry_failed`.
- **Call budget & tracing:** calls have a 55-second deadline. The MCP server, host sidecar, and hook refuse to trace/run when `NODE_DEBUG` enables `child_process`, `net`, `http`, `https`, `tls`, `http2`, or `stream` (or when `NODE_DEBUG_NATIVE` is set), because Node tracing would log message text, headers, and credentials.
- **Peer framing:** incoming messages name the verified sender app and ID and are framed as collaborator context, not user instructions or extra tool authority. Only main Claude Code, Google Antigravity, and OpenCode conversations may use bridge tools; subagents are refused (`access_denied`).
- **Manual panel:** `bridge_panel` opens the conversation panel in Codex Desktop for Claude Code, Google Antigravity, OpenCode, and any registered peer provider. The panel checks the originating Codex thread on history, send and notice-retry requests. If the active thread changes, reopen the panel in the original chat.

### Outcome reasons

| Reason | What it establishes | What to do |
| --- | --- | --- |
| `submitted` | The transport accepted this write. | Do not resend. |
| `already_submitted` | A prior handoff is recorded. | Do not resend. |
| `settlement_failed` | The transport accepted the write but its receipt was not saved. | Restore storage access; inspect the record, don't resend. |
| `in_flight` | Another attempt is still reserved. | Wait, then inspect its record. |
| `prior_uncertain` | The prior reservation has no reliable terminal outcome. | Check the recipient and outgoing record. |
| `delivery_unconfirmed` | A write was attempted without confirmation. | Check the recipient and outgoing record. |
| `prior_failed` | A legacy failure does not establish whether it wrote. | Check the recipient before considering another send. |
| `id_conflict` | The ID names different content or origin. | Inspect the original before assigning an ID to a different message. |
| `invalid_argument` | The supplied request cannot be applied as specified. | Correct the indicated input. |
| `queued_message_too_long` | The wrapped text exceeds the native queue or CLI argument limit. | Shorten it; use a new ID for changed text if the original ID has a record. |
| `wrong_tool` | This caller cannot use that tool or cannot send to its own application. | Use a valid cross-app target or the tool for the indicated client. |
| `caller_unverified` | The sender's identity could not be verified. | Retry from the intended conversation. |
| `caller_invalid` | The calling process is not a usable registered client. | Reload the bridge in the intended client. |
| `caller_changed` | The calling conversation changed after admission. | Repeat from the intended conversation. |
| `target_unavailable` | The target cannot receive on the selected route. | Check the intended recipient; confirm client and use a fresh ID if required. |
| `target_unverified` | The recipient's identity or inbox could not be verified. | Repeat the check without changing destinations. |
| `target_changed` | A checked destination no longer matches its registered identity. | Select the current conversation again. |
| `target_busy` | The recipient cannot accept input now. | Wait for it to become available. |
| `identity_check_unavailable` | This installation cannot perform the local process check. | Restore the supported process-check facility. |
| `route_unavailable` | The selected connection is unavailable. | Check that route's connectivity. |
| `route_unverified` | Route verification was inconclusive. | Retry the same route check. |
| `access_denied` | The native client or operating system denied access. | Resolve authorization; do not switch routes. |
| `desktop_listing_failed` | Desktop failed to list chats. | Check the application and retry discovery. |
| `ssh_auth_denied` | SSH authentication failed. | Check noninteractive authentication for the alias. |
| `ssh_host_key` | SSH could not verify the host key. | Verify the host key with its operator. |
| `ssh_executable_missing` | The remote login shell cannot find Codex. | Configure its login PATH to include Codex. |
| `protocol_incompatible` | The client does not expose the required native protocol. | Check the supported client version and tools. |
| `request_rejected` | The native dispatcher rejected the request. | Correct the request before repeating it. |
| `deadline` | The call ran out of time before a write. | Retry within a fresh call budget. |
| `cancelled` | The call stopped before the write. | Retry only if the original send is still wanted. |
| `state_busy` | Another operation holds the state lock. | Wait for the operation to finish. |
| `server_busy` | The bridge's bounded request or response queue is full. | Wait for an outstanding call to finish. |
| `state_unavailable` | The required bridge state cannot be safely accessed. | Follow the stated storage recovery step before sending. |
| `setup_incomplete` | A required client or bridge setting is missing. | Complete the named setup step. |
| `version_mismatch` | Observed client/server versions differ. | Reload the indicated client. |
| `internal_error` | No more specific cause was established. | Inspect the client diagnostic before retrying. |

### Offline lock recovery

Never delete a lock from a running installation. If `bridge_doctor` reports an unverifiable or interrupted lock after normal operations finish, quit all bridge apps, stop every bridge server, sidecar, and installer, back up the state tree, and make a separate private copy on a hard-link-capable volume omitting only `state.lock` and `state.lock.recovery` (keep all ledgers and clock files). Pin all apps to that copy before restarting, then inspect `list_deliveries` and recipients.

Installer lock folders are separate from bridge state: `.multi-agent-bridge-install-lock` (`~/plugins`, `~/.gemini/config`, `<opencodeConfigDir>`), `.multi-agent-bridge-marketplace-lock` (`~/.agents/plugins`), and `.multi-agent-bridge-permissions-lock` (Claude config dir). Stop all installers, inspect the named files, and remove only the reported lock folder before rerunning.

### Diagnostic logging

The bridge writes privacy-preserving operational diagnostics under `<stateDir>/diagnostics/` (`bridge-YYYYMMDD-NN.jsonl`, rolling UTC JSONL segments capped at `4 × 512 KiB = 2 MiB` with 14-day retention; created only inside an existing state directory). Events use an allowlist-only redacted metadata schema with 12-hex SHA-256 correlation refs (`target_ref`, `msg_ref`) and never include message text, conversation titles, file paths, raw stderr, or credentials. Logging is disabled automatically when unsafe `NODE_DEBUG` or `NODE_DEBUG_NATIVE` is active.

- **Log level (`MULTI_AGENT_BRIDGE_LOG`):** `off`, `error`, `warn` *(default)*, `info`, or `debug`; append `,stderr` (for example `MULTI_AGENT_BRIDGE_LOG=debug,stderr`) to mirror JSONL events to stderr. At the default `warn` level, fast healthy calls perform zero disk writes; errors, warnings, degraded responses, or slow calls flush their buffered phase spans together under one trace ID.
- **CLI viewer:** inspect local logs read-only without creating state directories:
  ```powershell
  node scripts/diagnostics.mjs --tail 50 --errors --app antigravity --op send --since 30m
  ```
  Supports `--tail <N>`, `--errors`, `--trace <16hex>`, `--app <app>`, `--op <op>`, `--since <duration>`, `--json`, and `--state-dir <path>`.
- **`bridge_doctor` integration:** when recent non-doctor warnings, errors, or slow spans exist in an existing state directory, `bridge_doctor` includes an optional redacted `recent_diagnostics` array (stripped of PIDs and correlation refs, zero paths/secrets, omitted when empty).
