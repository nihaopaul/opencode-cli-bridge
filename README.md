# opencode-cli-bridge

[![npm version](https://img.shields.io/npm/v/opencode-cli-bridge)](https://www.npmjs.com/package/opencode-cli-bridge)

An [OpenCode](https://opencode.ai) plugin that exposes your local AI coding CLIs — **Codex CLI**, **Claude Code**, and **Antigravity CLI (`agy`)** — as OpenCode model providers using each CLI's own login, tools, and sandbox.

## Providers

| Provider ID | CLI | Model Discovery | Session Persistence |
|---|---|---|---|
| `codex-cli` | `codex app-server` | Reads `~/.codex/models_cache.json` on startup | Thread resumed per OpenCode session |
| `claude-cli` | `claude -p` (`stream-json`) | Aliases (`opus`, `sonnet`, `haiku`, `[1m]`) + `~/.claude.json` `modelAccessCache` | Persistent per-session process (reused across turns; `--resume` fallback) |
| `agy-cli` | `agy` (`stream-json`) | Runs `agy models` on startup | Conversation resumed per OpenCode session (`--conversation`) |

### Features
- **Auto-approve by default** across plan and build modes (each provider can opt back into prompting via env vars).
- **Persistent per-session Claude processes** so background tasks/watchers survive across turns while the OpenCode UI unblocks immediately on each turn's `result`.
- **Subagent visibility for Claude Code:** streams `Task`/`Agent` launches, `task_started` / `task_progress` / `task_notification` events, and buffers idle-time autonomous background output for the next turn.
- **Accurate context-window reporting:** reports last-iteration token usage rather than cumulative multi-tool turn sums so OpenCode doesn't compact prematurely.
- **macOS per-turn keep-awake:** spawns `caffeinate -i -w <pid>` during active turns so macOS idle sleep doesn't drop running agents/subagents (the display still dims/locks normally, and the lock releases as soon as the turn finishes).
- **Zero credentials stored:** each CLI uses its own local login.
- **Joint second opinion (`opencode-second-opinion`):** queries all *other* registered CLI providers in parallel (e.g. Codex-authored work is reviewed by Claude + Antigravity; Antigravity-authored work by Codex + Claude), automatically skipping unregistered providers and isolating failures so one provider failing never blocks the others.

## Prerequisites
- OpenCode v2+
- Node.js 22+ (or [Devbox](https://www.jetify.com/devbox) for tests)
- One or more of `codex`, `claude`, or `agy` installed, authenticated, and on OpenCode's `PATH`

## Installation

Install directly from npm via OpenCode:

```sh
opencode plugin add opencode-cli-bridge
opencode service restart
```

Or add it manually to `~/.config/opencode/opencode.json` (use a local path for development):

```json
{
  "plugins": [
    "opencode-cli-bridge"
  ]
}
```

Then restart the OpenCode server:

```sh
opencode service restart
```

> **Note:** Make sure the OpenCode server's `PATH` includes the binaries you want to use (`codex`, `claude`, `agy`). If you install them via `devbox global`, run `opencode service restart` from a shell with `devbox global shellenv` loaded.

## Configuration

All environment variables are optional:

| Variable | Default | Description |
|---|---|---|
| `OPENCODE_CODEX_AUTO_APPROVE` | `1` | Set to `0` to route Codex approval requests through OpenCode's permission prompt |
| `OPENCODE_CLAUDE_AUTO_APPROVE` | `1` | Set to `0` to route Claude Code tool permission prompts through OpenCode |
| `OPENCODE_AGY_AUTO_APPROVE` | `1` | Set to `0` to omit `--dangerously-skip-permissions` on `agy` |
| `OPENCODE_CLAUDE_IDLE_MS` | `1800000` (30m) | Idle timeout before closing an inactive persistent `claude` process (resumes via `--resume` next turn) |
| `OPENCODE_KEEP_AWAKE` | `1` | Set to `0` to disable macOS `caffeinate -i -w` during active turns |
| `OPENCODE_CLI_BRIDGE_BOOTSTRAP` | `1` | Set to `0` to disable auto-creating missing `~/.config/opencode/agents/*.md` and `~/.config/opencode/skills/second-opinion/SKILL.md` on startup |
| `CODEX_HOME` | `~/.codex` | Override Codex config/cache directory |
| `CLAUDE_CONFIG_DIR` | `~` | Override directory containing `.claude.json` |
| `AGY_PATH` | `agy` | Override path to the `agy` binary |

> **Security note:** Auto-approve is enabled by default so unattended and multi-agent workflows don't stall on prompts. Set the `OPENCODE_*_AUTO_APPROVE=0` variables above if you want interactive approval prompts.

## Joint Second Opinion

On startup, the plugin automatically creates (only if missing—existing files are never overwritten):
- `~/.config/opencode/skills/second-opinion/SKILL.md` — OpenCode-only skill (never touches `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or `~/.gemini/GEMINI.md`)
- `~/.config/opencode/agents/{validate,codex-validator,claude-validator,agy-validator}.md`

All three bridged providers receive a lightweight OpenCode-only pointer to the skill on the first turn of a session (suppressed inside validator runs via `OPENCODE_SECOND_OPINION_CHILD=1` so reviews never recurse).

### How peer selection & reconciliation work

1. **Author exclusion & dynamic discovery:** `opencode-second-opinion --author <codex|claude|agy>` inspects `opencode models` to see which of the *other* two providers are currently registered (e.g. Codex-authored work → Claude + Antigravity; Antigravity-authored work → Codex + Claude). Unregistered or logged-out providers are cleanly skipped.
2. **Blind, failure-isolated parallel reviews:** Selected peers run in parallel in isolated `--archived` sessions via `Promise.allSettled` with per-peer timeouts (`--timeout`). Neither peer sees the other's output, and a crash, auth error, or timeout in one peer never blocks the other.
3. **Coordinator-mediated reconciliation:** Raw peer reports are returned to the calling agent (`validate` or your active `build`/`plan` session), which reconciles differences by:
   - Promoting issues **both peers independently flagged** to high-confidence **Confirmed Issues**.
   - Directly inspecting the cited `file:line` or running tests to verify **single-model findings and disagreements**, separating real catches from **Dismissed False Positives**.
   - Surfacing subjective design trade-offs with both perspectives for you to decide.

You can also run the CLI directly:

```sh
opencode-second-opinion --author codex "Review my uncommitted changes for bugs and edge cases"
```

Optional model overrides: `OPENCODE_SECOND_OPINION_CODEX_MODEL`, `OPENCODE_SECOND_OPINION_CLAUDE_MODEL`, `OPENCODE_SECOND_OPINION_AGY_MODEL`.

## Development & Tests

```sh
npm test
# or with devbox:
devbox run -- node --test test/*.test.js
```

## Releasing

Releases publish automatically to npm via GitHub Actions OIDC Trusted Publishing ([`.github/workflows/publish.yml`](.github/workflows/publish.yml)) when a `v*` tag is pushed:

```sh
npm version patch --no-git-tag-version   # or minor / major
git add package.json && git commit -m "0.1.2" && git tag -a v0.1.2 -m "v0.1.2"
git push origin main --follow-tags
```

## License

MIT
