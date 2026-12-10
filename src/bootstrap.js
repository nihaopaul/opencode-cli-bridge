// Bootstraps OpenCode-only assets (validator agents and the `second-opinion` skill) into `~/.config/opencode/`
// using exclusive-create (`wx`) so existing user files are never overwritten. Never touches ~/.claude, ~/.codex,
// or ~/.gemini config files. Opt out with OPENCODE_CLI_BRIDGE_BOOTSTRAP=0.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BUNDLED_AGENTS_DIR = path.join(PACKAGE_ROOT, "agents")
const BUNDLED_SKILL_FILE = path.join(PACKAGE_ROOT, "skills", "second-opinion", "SKILL.md")
const RUNNER_BIN = path.join(PACKAGE_ROOT, "bin", "second-opinion.js")

export function defaultRunnerCommand() {
  return `if command -v opencode-second-opinion >/dev/null 2>&1; then opencode-second-opinion; elif command -v node >/dev/null 2>&1; then node "${RUNNER_BIN}"; else devbox run -c "${PACKAGE_ROOT}" -- node "${RUNNER_BIN}"; fi`
}

// Inline single-command form used in SKILL.md / validate.md placeholders.
// Uses OpenCode's embedded Bun runtime via `env BUN_BE_BUN=1 opencode` (works in bash, zsh, and fish with no Node install).
function runnerInvocation() {
  return `env BUN_BE_BUN=1 opencode "${RUNNER_BIN}"`
}

function writeIfMissing(targetPath, content) {
  mkdirSync(path.dirname(targetPath), { recursive: true })
  try {
    writeFileSync(targetPath, content, { encoding: "utf8", flag: "wx" })
    return true
  } catch (error) {
    if (error?.code === "EEXIST") return false
    throw error
  }
}

export function bootstrapOpenCodeAssets({ configDir, env = process.env } = {}) {
  const baseDir =
    configDir ??
    env.OPENCODE_CONFIG_DIR ??
    path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode")
  const skillPath = path.join(baseDir, "skills", "second-opinion", "SKILL.md")

  if (env.OPENCODE_CLI_BRIDGE_BOOTSTRAP === "0") {
    return { skillPath: existsSync(skillPath) ? skillPath : undefined, created: [] }
  }

  const created = []
  const runnerCmd = runnerInvocation()

  try {
    if (existsSync(BUNDLED_SKILL_FILE)) {
      const skillContent = readFileSync(BUNDLED_SKILL_FILE, "utf8").replaceAll("{{RUNNER_CMD}}", runnerCmd)
      if (writeIfMissing(skillPath, skillContent)) created.push(skillPath)
    }

    if (existsSync(BUNDLED_AGENTS_DIR)) {
      const agentsDir = path.join(baseDir, "agents")
      for (const name of readdirSync(BUNDLED_AGENTS_DIR)) {
        if (!name.endsWith(".md")) continue
        const target = path.join(agentsDir, name)
        const content = readFileSync(path.join(BUNDLED_AGENTS_DIR, name), "utf8").replaceAll("{{RUNNER_CMD}}", runnerCmd)
        if (writeIfMissing(target, content)) created.push(target)
      }
    }
  } catch {
    // Non-fatal: never block plugin startup if ~/.config/opencode is read-only.
  }

  return { skillPath: existsSync(skillPath) ? skillPath : undefined, created }
}

export function secondOpinionHint(skillPath, authorKey, { env = process.env, system = "" } = {}) {
  if (!skillPath || env.OPENCODE_SECOND_OPINION_CHILD === "1") return ""
  if (/independent technical validator/i.test(system)) return ""
  return `[OpenCode skill] When asked for a joint second opinion or peer review, read ${skillPath} and pass --author ${authorKey}. Skip if you are already acting as a validator.`
}
