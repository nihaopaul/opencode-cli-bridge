// Runs a joint second opinion across registered CLI providers (`codex-cli`, `claude-cli`, `agy-cli`),
// excluding the provider that authored the work, in parallel with full failure isolation.
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const PEERS = [
  { key: "codex", provider: "codex-cli", agent: "codex-validator", envModel: "OPENCODE_SECOND_OPINION_CODEX_MODEL" },
  { key: "claude", provider: "claude-cli", agent: "claude-validator", envModel: "OPENCODE_SECOND_OPINION_CLAUDE_MODEL" },
  { key: "agy", provider: "agy-cli", agent: "agy-validator", envModel: "OPENCODE_SECOND_OPINION_AGY_MODEL" },
]

const PROVIDER_ALIASES = new Map([
  ["codex", "codex-cli"],
  ["codex-cli", "codex-cli"],
  ["openai", "codex-cli"],
  ["claude", "claude-cli"],
  ["claude-cli", "claude-cli"],
  ["claude-code", "claude-cli"],
  ["claude-agent", "claude-cli"],
  ["anthropic", "claude-cli"],
  ["agy", "agy-cli"],
  ["agy-cli", "agy-cli"],
  ["antigravity", "agy-cli"],
  ["gemini", "agy-cli"],
])

export function normalizeProvider(value) {
  if (!value) return undefined
  const key = String(value).trim().toLowerCase().split("/")[0]
  return PROVIDER_ALIASES.get(key) ?? (PEERS.some((p) => p.provider === key) ? key : undefined)
}

// Parses `opencode models` output into providerID -> string[] of full `provider/model` IDs.
export function parseRegisteredModels(stdout) {
  const byProvider = new Map()
  for (const raw of String(stdout).split("\n")) {
    const line = raw.trim()
    if (!line || !line.includes("/") || line.includes(" ")) continue
    const [provider] = line.split("/")
    if (!byProvider.has(provider)) byProvider.set(provider, [])
    byProvider.get(provider).push(line)
  }
  return byProvider
}

// Picks the strongest available model for a peer provider from the registered list.
export function pickModel(provider, models = [], env = process.env) {
  if (!models.length) return undefined
  const peer = PEERS.find((p) => p.provider === provider)
  const override = peer && env[peer.envModel]
  if (override) return override.includes("/") ? override : `${provider}/${override}`

  if (provider === "claude-cli") {
    for (const preferred of ["claude-cli/opus[1m]", "claude-cli/opus", "claude-cli/sonnet[1m]", "claude-cli/sonnet"]) {
      if (models.includes(preferred)) return `${preferred}#high`
    }
    return models[0]
  }

  if (provider === "codex-cli") {
    // Prefer the highest-versioned `-sol` model (e.g. gpt-6.2-sol > gpt-6.1-sol > gpt-6-sol).
    const sols = models
      .filter((m) => m.endsWith("-sol"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    return `${sols[0] ?? models[0]}#high`
  }

  if (provider === "agy-cli") {
    for (const preferred of [
      "agy-cli/gemini-4-neon-high",
      "agy-cli/gemini-4-neon-medium",
      "agy-cli/gemini-4-carbon-high",
      "agy-cli/gemini-4-argon-high",
    ]) {
      if (models.includes(preferred)) return preferred
    }
    return models.find((m) => m.startsWith("agy-cli/gemini-")) ?? models[0]
  }

  return models[0]
}

// Selects which peer reviewers should run and which are skipped (either because they authored the work
// or because they have no models currently registered in OpenCode).
export function planPeers({ author, registered, env = process.env }) {
  const authorProvider = normalizeProvider(author)
  const run = []
  const skipped = []

  for (const peer of PEERS) {
    if (peer.provider === authorProvider) {
      skipped.push({ ...peer, reason: "author" })
      continue
    }
    const models = registered.get(peer.provider) ?? []
    const model = pickModel(peer.provider, models, env)
    if (!model) {
      skipped.push({ ...peer, reason: "not registered" })
      continue
    }
    run.push({ ...peer, model })
  }
  return { authorProvider, run, skipped }
}

export async function listRegisteredModels({ opencodePath = "opencode", env = process.env, timeoutMs = 15_000 } = {}) {
  const { stdout } = await execFileAsync(opencodePath, ["models"], { encoding: "utf8", env, timeout: timeoutMs })
  return parseRegisteredModels(stdout)
}

export function runPeerReview(peer, prompt, { opencodePath = "opencode", cwd = process.cwd(), env = process.env, timeoutMs = 300_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    const args = ["run", "--archived", "--agent", peer.agent, "-m", peer.model, prompt]
    const child = spawn(opencodePath, args, {
      cwd,
      env: { ...env, OPENCODE_SECOND_OPINION_CHILD: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ...peer, durationMs: Date.now() - started, ...result })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGTERM")
      } catch {}
    }, timeoutMs)
    timer.unref?.()

    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => finish({ status: "failed", exitCode: null, output: stdout.trim(), error: error.message }))
    child.on("close", (code) => {
      if (timedOut) {
        return finish({
          status: "failed",
          exitCode: code,
          output: stdout.trim(),
          error: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
        })
      }
      if (code === 0 && stdout.trim()) {
        return finish({ status: "ok", exitCode: 0, output: stdout.trim(), error: null })
      }
      finish({
        status: "failed",
        exitCode: code,
        output: stdout.trim(),
        error: stderr.trim() || `Exited with code ${code}${stdout.trim() ? "" : " (empty output)"}`,
      })
    })
  })
}

export async function runSecondOpinion({
  author,
  prompt,
  opencodePath = "opencode",
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 300_000,
  registered,
  runner = runPeerReview,
} = {}) {
  const models = registered ?? (await listRegisteredModels({ opencodePath, env }))
  const plan = planPeers({ author, registered: models, env })
  const settled = await Promise.allSettled(
    plan.run.map((peer) => runner(peer, prompt, { opencodePath, cwd, env, timeoutMs })),
  )
  const results = settled.map((entry, idx) =>
    entry.status === "fulfilled"
      ? entry.value
      : { ...plan.run[idx], status: "failed", exitCode: null, output: "", error: entry.reason?.message ?? String(entry.reason) },
  )
  return { ...plan, results }
}

export function formatReport({ authorProvider, skipped, results }) {
  const lines = []
  lines.push("# Joint Second Opinion")
  lines.push(`- **Author excluded:** ${authorProvider ?? "none"}`)
  for (const s of skipped) {
    if (s.reason === "author") continue
    lines.push(`- **${s.provider}:** skipped (${s.reason})`)
  }
  for (const r of results) {
    const secs = typeof r.durationMs === "number" ? ` (${(r.durationMs / 1000).toFixed(1)}s)` : ""
    if (r.status === "ok") lines.push(`- **${r.provider}** (\`${r.model}\`): ok${secs}`)
    else lines.push(`- **${r.provider}** (\`${r.model}\`): failed${secs} — ${r.error}`)
  }

  for (const r of results) {
    lines.push("")
    lines.push(`## ${r.provider} (\`${r.model}\`) — ${r.status.toUpperCase()}`)
    lines.push(r.status === "ok" ? r.output : `Error: ${r.error}${r.output ? `\n\nPartial output:\n${r.output}` : ""}`)
  }

  if (results.length === 0) {
    lines.push("")
    lines.push("No peer providers are currently registered in OpenCode.")
  }
  return lines.join("\n")
}
