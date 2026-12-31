# Multi-Agent Bridge

[![CI](https://github.com/KeeVeeG/multi-agent-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/KeeVeeG/multi-agent-bridge/actions/workflows/test.yml) ![Node 20+](https://img.shields.io/badge/node-20%2B-339933?style=flat) ![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat) [![MIT License](https://img.shields.io/badge/license-MIT-lightgrey?style=flat)](LICENSE)

Two-way asynchronous MCP bridge connecting live **Claude Code**, **Codex**, **Google Antigravity**, **OpenCode**, and **DeepSeek Harness** conversations across desktop apps, IDEs, and CLIs.
Formerly **Claude–Codex Bridge** (`claude-codex-bridge`); pure Node.js 20+ with zero npm dependencies.

| Client | Surfaces | Platforms |
| --- | --- | --- |
| **Claude Code** | Desktop, CLI, VS Code | Windows, macOS (local inbox & bridge receiver) |
| **Codex** | Desktop, CLI, remote SSH host | Windows (local Desktop/CLI), macOS (configured SSH host) |
| **Google Antigravity** | App, IDE, CLI (`agy`) | Windows, macOS (local host daemon/sidecar & `agy` CLI) |
| **OpenCode** | CLI / TUI, Desktop App, Web, ACP (v2+) | Windows, macOS (shared local `service.json`) |
| **DeepSeek Harness** (DSH) | Live main sessions in the Web profile | Windows (opt-in local bundle, experimental) |

Out of scope: WSL, Linux, remote Claude sessions, and Claude Chat.

## Install

Clone this repository (or unpack the native release ZIP) and run the installer:

```powershell
git clone https://github.com/KeeVeeG/multi-agent-bridge.git
cd multi-agent-bridge
node scripts/install.mjs
```

Default installs Claude Code + Codex (automatically including Antigravity when `~/.gemini/config` exists, and OpenCode when `~/.config/opencode` or `~/.local/state/opencode/service.json` exists). For targeted or custom installs, combine client flags (`--opencode`, `--claude --opencode`, `--codex --opencode`, `--antigravity --opencode`, `--claude --antigravity`, `--claude --codex`, or add `--prepare-only`).
See [docs/REFERENCE.md](docs/REFERENCE.md) for [Git marketplace install](docs/REFERENCE.md#git-marketplace-install), [OpenCode setup](docs/REFERENCE.md#opencode-setup), [macOS SSH setup](docs/REFERENCE.md#macos-ssh-host), [upgrading from 1.x/0.x](docs/REFERENCE.md#upgrading-from-1x-or-0x), and [uninstall](docs/REFERENCE.md#uninstall).

## After install

- **Claude Code:** run `/reload-plugins` (or fully quit and reopen Claude Desktop, including background instances).
- **Codex:** fully quit and reopen Codex Desktop (not just its window), and restart Codex CLI sessions.
- **Google Antigravity:** restart the App, IDE, or `agy`. For incoming messages and discovery, enable the separate global `multi-agent-bridge-host` sidecar in the App or start the host from an Antigravity chat shell. See [Antigravity setup](docs/REFERENCE.md#google-antigravity-setup).
- **OpenCode:** quit and reopen OpenCode (TUI, Desktop, Web, or ACP), and run `opencode service restart` if the background service is running. Requires OpenCode v2 (`@opencode/cli` >= 2.0) running with its shared local service (not `--standalone`) for inbound messaging and discovery.
- **DeepSeek Harness:** stage and enable the optional [DSH bundle](docs/REFERENCE.md#deepseek-harness-setup) separately. Enabling it allows other local bridge clients to send messages to live main sessions, including idle ones.

## Tools

| Tool | Purpose |
| --- | --- |
| `list_conversations` | List live or discoverable conversations for `app`: `"claude"`, `"codex"`, `"antigravity"`, `"opencode"`, or `"dsh"`. |
| `send` | Send a message to `{ app, target_id }` in another app (`transport` applies to `"codex"` only). |
| `list_deliveries` | Read-only view of your outgoing transport records (optional `message_id` and `limit`). |
| `bridge_doctor` | Diagnose setup, caller identity, transports, and shared state without sending. |
| `bridge_panel` | Open the unified manual conversation panel in Codex Desktop for Claude Code, Google Antigravity, OpenCode, and any registered peer provider. |

```json
{ "name": "list_conversations", "arguments": { "app": "antigravity", "limit": 20 } }
{ "name": "send", "arguments": { "app": "antigravity", "target_id": "<conversation-id>", "message": "Tests passed.", "include_message": false } }
```

## Troubleshooting

- **Start with `bridge_doctor`:** run it once in the affected conversation for setup, caller, or transport failures (never sends messages).
- **Codex Desktop unreachable:** open a Codex Desktop task with the bridge enabled and run `bridge_doctor` there to refresh registration.
- **Antigravity unreachable or CLI missing:** in Antigravity App enable `multi-agent-bridge-host` under `"sidecars"` in `~/.gemini/config/config.json` and restart, or start `node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs` as a background daemon from an Antigravity chat shell; set `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN` if `agy`/`agentapi` is not on `PATH`.
- **OpenCode unreachable or incompatible:** requires OpenCode v2 (`@opencode/cli` >= 2.0) running with its shared local service (`~/.local/state/opencode/service.json`). Start OpenCode without `--standalone` (or run `opencode service restart`); if `bridge_doctor` reports `protocol_incompatible`, upgrade from OpenCode 1.x to v2.
- **Claude blocks `send`:** allow `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send` in `permissions.allow` and verify `/mcp` and `Peer address` in `/status`.

See [docs/REFERENCE.md](docs/REFERENCE.md) for [outcome codes](docs/REFERENCE.md#outcome-reasons), [offline lock recovery](docs/REFERENCE.md#offline-lock-recovery), and [per-client transport details](docs/REFERENCE.md#per-client-setup-and-transport-details).

## Docs & license

- [Operator Reference](docs/REFERENCE.md) — Git marketplace, upgrading, uninstall, transports, outcome codes, lock recovery
- [Security](SECURITY.md) & [Privacy](docs/PRIVACY.md) — trust model, local storage, credentials, redaction
- [Agent Skill](skills/bridge/SKILL.md) — workflow rules for Claude, Codex, Antigravity, and OpenCode agents
- [Publishing & Development](docs/PUBLISHING.md) — manifest sync, tests, release packaging

[MIT License](LICENSE) — Copyright © 2026 KeeVeeG. Not affiliated with or endorsed by OpenAI, Anthropic, Google, or Anomaly (OpenCode).
