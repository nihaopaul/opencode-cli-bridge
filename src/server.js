// opencode plugin: a "Codex CLI" provider whose models run the local `codex` CLI in the session's directory.
import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { CodexLanguageModel, PROVIDER_ID } from "./codex.js"
import { ClaudeLanguageModel, CLAUDE_PROVIDER_ID } from "./claude.js"
import { AgyLanguageModel, AGY_PROVIDER_ID, defaultAgyPath } from "./agy.js"
import { bootstrapOpenCodeAssets } from "./bootstrap.js"

const execFileAsync = promisify(execFile)
const MODEL_MODULE = new URL("./codex.js", import.meta.url).href
const CLAUDE_MODULE = new URL("./claude.js", import.meta.url).href
const AGY_MODULE = new URL("./agy.js", import.meta.url).href
// Claude Code's aliases always resolve to the latest model, so they are always listed.
const CLAUDE_ALIASES = [
  ["opus", "Claude Opus", 1_000_000],
  ["opus[1m]", "Claude Opus (1M)", 1_000_000],
  ["sonnet", "Claude Sonnet", 1_000_000],
  ["sonnet[1m]", "Claude Sonnet (1M)", 1_000_000],
  ["haiku", "Claude Haiku", 200_000],
]
const EFFORTS = ["low", "medium", "high", "xhigh", "max"]

// Claude Code caches the models this account can use in its config file (like Codex's models_cache.json), so
// new or pinned models appear on the next restart without a code change.
function claudeModels() {
  const models = CLAUDE_ALIASES.map(([id, name, context]) => ({ id, name, context, efforts: EFFORTS }))
  const seen = new Set(models.map((model) => model.id))
  const add = (model) => seen.has(model.id) || (seen.add(model.id), models.push(model))
  let config
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR
    config = JSON.parse(readFileSync(dir ? path.join(dir, ".claude.json") : path.join(homedir(), ".claude.json"), "utf8"))
  } catch {
    return models
  }
  for (const entry of config.modelAccessCache ?? []) {
    if (!entry.entitled) continue
    const name = claudeName(entry.apiName)
    if (!name) continue
    const max = EFFORTS.indexOf(entry.maxEffortLevel)
    add({ id: entry.apiName, name, context: claudeContext(entry.apiName), efforts: max < 0 ? [] : EFFORTS.slice(0, max + 1) })
  }
  // Extra models offered to this account (value may carry a [1m] context suffix).
  for (const option of config.additionalModelOptionsCache ?? []) {
    if (typeof option.value !== "string") continue
    add({
      id: option.value,
      name: option.label ?? option.value,
      context: option.value.endsWith("[1m]") ? 1_000_000 : 200_000,
      efforts: EFFORTS,
    })
  }
  return models
}

// "claude-opus-4-5-20251101" -> "Claude Opus 4.5"; anything else (old naming) is skipped.
function claudeName(apiName = "") {
  const match = apiName.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:-claude-ai)?$/)
  if (!match) return undefined
  const [, family, major, minor] = match
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`
}

// Opus/Sonnet 4.6+ and 5+ (plus Fable and explicit [1m] suffixes) have 1M context windows in Claude Code.
function claudeContext(apiName = "") {
  if (apiName.endsWith("[1m]")) return 1_000_000
  const match = apiName.match(/^claude-(opus|sonnet|fable)-(\d+)(?:-(\d{1,2}))?/)
  if (!match) return 200_000
  const [, family, majorStr, minorStr] = match
  const major = Number(majorStr)
  const minor = Number(minorStr ?? 0)
  if (family === "fable" || major >= 5 || (major === 4 && minor >= 6)) return 1_000_000
  return 200_000
}

function toClaudeModel({ id, name, context, efforts }) {
  return {
    id,
    modelID: id,
    providerID: CLAUDE_PROVIDER_ID,
    name,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: efforts.map((effort) => ({ id: effort, settings: { effort } })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context, output: 0 },
  }
}

export default {
  id: "opencode-cli-bridge",
  async setup(ctx) {
    const { skillPath: secondOpinionSkill } = bootstrapOpenCodeAssets()

    await ctx.provider.transform((editor) => {
      editor.add({
        info: { id: PROVIDER_ID, name: "Codex CLI", activation: "enabled", package: `aisdk:${MODEL_MODULE}` },
        models: codexModels().map(toModel),
      })
    })

    // Everything Codex asks for is approved automatically (plan and build alike) unless the provider option
    // OPENCODE_CODEX_AUTO_APPROVE=0 is set, which restores opencode's permission prompts.
    const autoApprove = process.env.OPENCODE_CODEX_AUTO_APPROVE !== "0"
    await ctx.aisdk.hook(
      "sdk",
      (evt) => {
        if (evt.package !== MODEL_MODULE) return
        evt.sdk = {
          languageModel: (modelId) =>
            new CodexLanguageModel(modelId, {
              cwd: ctx.location.directory,
              codexPath: evt.options?.codexPath,
              autoApprove,
              secondOpinionSkill,
              // Shows opencode's permission prompt; rejects when the person (or a deny rule) says no.
              approve: (request) => ctx.permission.assert(request),
            }),
        }
      },
      { providerID: PROVIDER_ID },
    )

    // Claude Code CLI provider. Its permission prompts are answered by this plugin: all approved unless
    // OPENCODE_CLAUDE_AUTO_APPROVE=0 (then opencode's permission prompt decides).
    const claudeAuto = process.env.OPENCODE_CLAUDE_AUTO_APPROVE !== "0"
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { id: CLAUDE_PROVIDER_ID, name: "Claude CLI", activation: "enabled", package: `aisdk:${CLAUDE_MODULE}` },
        models: claudeModels().map(toClaudeModel),
      })
    })
    await ctx.aisdk.hook(
      "sdk",
      (evt) => {
        if (evt.package !== CLAUDE_MODULE) return
        evt.sdk = {
          languageModel: (modelId) =>
            new ClaudeLanguageModel(modelId, {
              cwd: ctx.location.directory,
              claudePath: evt.options?.claudePath,
              autoApprove: claudeAuto,
              secondOpinionSkill,
              approve: (request) => ctx.permission.assert(request),
            }),
        }
      },
      { providerID: CLAUDE_PROVIDER_ID },
    )

    // Antigravity CLI (`agy`) provider. Auto-approves everything via `--dangerously-skip-permissions` unless
    // OPENCODE_AGY_AUTO_APPROVE=0 is set. Models are fetched live from `agy models` on startup.
    const agyAuto = process.env.OPENCODE_AGY_AUTO_APPROVE !== "0"
    const discoveredAgy = await agyModels()
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { id: AGY_PROVIDER_ID, name: "Antigravity CLI", activation: "enabled", package: `aisdk:${AGY_MODULE}` },
        models: discoveredAgy.map(toAgyModel),
      })
    })
    await ctx.aisdk.hook(
      "sdk",
      (evt) => {
        if (evt.package !== AGY_MODULE) return
        evt.sdk = {
          languageModel: (modelId) =>
            new AgyLanguageModel(modelId, {
              cwd: ctx.location.directory,
              agyPath: evt.options?.agyPath,
              autoApprove: agyAuto,
              secondOpinionSkill,
            }),
        }
      },
      { providerID: AGY_PROVIDER_ID },
    )

    // Codex's own policy wants a person to approve these, so they ask even under an agent's allow-all rule. opencode
    // checks saved "always" answers after agent rules, so a person's "always" still stops the prompt, and an explicit
    // deny is checked first, so it still wins.
    await ctx.agent.transform((editor) => {
      if (autoApprove) return
      for (const agent of editor.list()) {
        // Only where a codex request would otherwise be allowed; agents that deny (or already ask) stay as they are.
        const last = agent.permissions.findLast((rule) => rule.action === "*" || rule.action.startsWith("codex."))
        if (last?.effect !== "allow") continue
        editor.update(agent.id, (item) => item.permissions.push({ action: "codex.*", resource: "*", effect: "ask" }))
      }
    })
  },
}

// Codex keeps the models this account can use in its own cache.
function codexModels() {
  const home = process.env.CODEX_HOME ?? path.join(homedir(), ".codex")
  try {
    const cache = JSON.parse(readFileSync(path.join(home, "models_cache.json"), "utf8"))
    return (cache.models ?? []).filter((model) => model.visibility === "list")
  } catch {
    return []
  }
}

function toModel(model) {
  const efforts = (model.supported_reasoning_levels ?? []).map((level) => level.effort)
  return {
    id: model.slug,
    modelID: model.slug,
    providerID: PROVIDER_ID,
    name: model.display_name ?? model.slug,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: efforts.map((effort) => ({ id: effort, settings: { effort } })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    // 0 means unknown output limit in opencode.
    limit: { context: model.context_window ?? 272_000, output: 0 },
  }
}

// `agy models` prints one `id\tDisplay Name` pair per line.
async function agyModels() {
  try {
    const { stdout } = await execFileAsync(defaultAgyPath(), ["models"], { encoding: "utf8", timeout: 10_000 })
    const models = []
    for (const line of stdout.split("\n")) {
      const tab = line.indexOf("\t")
      if (tab === -1) continue
      const id = line.slice(0, tab).trim()
      const name = line.slice(tab + 1).trim()
      if (id) models.push({ id, name: name || id })
    }
    return models
  } catch {
    return []
  }
}

function toAgyModel({ id, name }) {
  return {
    id,
    modelID: id,
    providerID: AGY_PROVIDER_ID,
    name,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: id.startsWith("gemini-") ? 1_000_000 : claudeContext(id), output: 0 },
  }
}
