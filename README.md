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
| `CODEX_HOME` | `~/.codex` | Override Codex config/cache directory |
| `CLAUDE_CONFIG_DIR` | `~` | Override directory containing `.claude.json` |
| `AGY_PATH` | `agy` | Override path to the `agy` binary |

> **Security note:** Auto-approve is enabled by default so unattended and multi-agent workflows don't stall on prompts. Set the `OPENCODE_*_AUTO_APPROVE=0` variables above if you want interactive approval prompts.

## Joint Second Opinion

The package ships `opencode-second-opinion` (`bin/second-opinion.js`) and agent templates in `agents/` (`validate.md`, `codex-validator.md`, `claude-validator.md`, `agy-validator.md`):

```sh
# Copy agent definitions into OpenCode
cp agents/*.md ~/.config/opencode/agents/

# Run directly from the CLI (excludes the author's provider, skips unregistered peers, isolates failures)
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
