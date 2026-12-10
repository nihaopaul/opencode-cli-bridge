---
name: second-opinion
description: Run a joint second opinion across the other registered OpenCode CLI providers (Codex, Claude Code, Antigravity) in parallel with failure isolation, then cross-check their findings.
---

# Joint Second Opinion (OpenCode)

Use this skill when the user asks for a **second opinion**, **cross-check**, or **peer review** (or whenever you want an independent check before finalizing a complex change or plan).

> **Skip this skill** if you are already running as a validator/reviewer (`*-validator`) to avoid recursive reviews.

## How to run

1. Write a concise, self-contained review brief (what changed, files/diff to inspect, tests run, and what to check) to a temp file.
2. Run the peer reviewer script, passing `--author` set to **your own provider** (`codex`, `claude`, or `agy`) so it queries only the *other* registered providers in parallel:

```bash
PROMPT_FILE=$(mktemp)
cat <<'EOF' > "$PROMPT_FILE"
<concise review brief + ask for: Verdict (PASS/NEEDS FIXES/FAIL), Blockers & Bugs with file:line, Edge Cases & Risks, Tests & Verification; read-only>
EOF
{{RUNNER_CMD}} --cwd "$PWD" --author "<codex|claude|agy>" --prompt-file "$PROMPT_FILE"
rm -f "$PROMPT_FILE"
```

3. Cross-check the returned reports:
   - Unregistered or failing peers are skipped/reported automatically without blocking the rest.
   - Independently verify any single-model finding or disagreement in the codebase before acting on it.
   - Report the combined verdict, confirmed issues, dismissed false positives, and any fixes applied.
