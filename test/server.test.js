import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import plugin from "../src/server.js"
import { CodexLanguageModel } from "../src/codex.js"

function fakeContext(directory) {
  const added = []
  const hooks = []
  const permissionHooks = []
  const asserted = []
  const agents = [
    { id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
    { id: "plan", permissions: [] },
    { id: "title", permissions: [{ action: "*", resource: "*", effect: "deny" }] },
  ]
  return {
    added,
    agents,
    hooks,
    permissionHooks,
    asserted,
    ctx: {
      location: { directory },
      agent: {
        transform: async (callback) =>
          callback({
            list: () => agents,
            update: (id, fn) => fn(agents.find((agent) => agent.id === id)),
          }),
      },
      provider: {
        transform: async (callback) => callback({ add: (input) => added.push(input) }),
      },
      aisdk: {
        hook: async (name, callback, options) => hooks.push({ name, callback, options }),
      },
      permission: {
        hook: async (name, callback) => permissionHooks.push({ name, callback }),
        assert: async (input) => void asserted.push(input),
      },
    },
  }
}

function modelsCache() {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-home-"))
  writeFileSync(
    path.join(dir, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-6.1-sol",
          display_name: "GPT-6.1-Sol",
          visibility: "list",
          context_window: 500000,
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
        },
        { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide", context_window: 272000 },
      ],
    }),
  )
  return dir
}

function claudeConfig(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-config-"))
  if (config) writeFileSync(path.join(dir, ".claude.json"), JSON.stringify(config))
  return dir
}

function fakeAgyBin() {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-bin-"))
  const bin = path.join(dir, "agy")
  writeFileSync(
    bin,
    `#!/bin/sh
echo "Fetching available models..."
printf "gemini-4-neon-medium\\tGemini 4 Neon (Medium)\\n"
printf "claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n"
`,
  )
  chmodSync(bin, 0o755)
  return bin
}

process.env.AGY_PATH = fakeAgyBin()
process.env.OPENCODE_CLI_BRIDGE_BOOTSTRAP = "0"

test("Claude models come from claude's own cache: entitled models plus extras, after the aliases", async () => {
  process.env.CODEX_HOME = modelsCache()
  process.env.CLAUDE_CONFIG_DIR = claudeConfig({
    modelAccessCache: [
      { apiName: "claude-opus-5-5", entitled: true, maxEffortLevel: "xhigh" },
      { apiName: "claude-opus-4-5-20251101", entitled: true, maxEffortLevel: "high" },
      { apiName: "claude-haiku-5-5", entitled: true },
      { apiName: "claude-fable-5-2", entitled: false },
      { apiName: "claude-3-opus-20240229", entitled: true },
    ],
    additionalModelOptionsCache: [{ value: "claude-fable-5-2[1m]", label: "Fable" }],
  })
  try {
    const { ctx, added } = fakeContext("/work/project")
    await plugin.setup(ctx)
    const models = added[1].models
    assert.deepEqual(models.map((m) => m.id), [
      "opus", "opus[1m]", "sonnet", "sonnet[1m]", "haiku",
      "claude-opus-5-5", "claude-opus-4-5-20251101", "claude-haiku-5-5", "claude-fable-5-2[1m]",
    ])
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    assert.equal(byId["claude-opus-4-5-20251101"].name, "Claude Opus 4.5")
    assert.equal(byId["claude-opus-4-5-20251101"].limit.context, 200_000)
    assert.equal(byId["claude-opus-5-5"].limit.context, 1_000_000)
    assert.equal(byId["opus"].limit.context, 1_000_000)
    assert.equal(byId["claude-haiku-5-5"].limit.context, 200_000)
    assert.deepEqual(byId["claude-opus-4-5-20251101"].variants.map((v) => v.id), ["low", "medium", "high"])
    assert.deepEqual(byId["claude-haiku-5-5"].variants, [])
    assert.equal(byId["claude-fable-5-2[1m]"].limit.context, 1_000_000)
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR
  }
})

test("registers a Codex CLI provider with the listed models from codex's cache", async () => {
  process.env.CODEX_HOME = modelsCache()
  process.env.CLAUDE_CONFIG_DIR = claudeConfig()
  const { ctx, added } = fakeContext("/work/project")
  await plugin.setup(ctx)

  assert.equal(added.length, 3)
  assert.deepEqual(added[1].models.map((m) => m.id), ["opus", "opus[1m]", "sonnet", "sonnet[1m]", "haiku"])
  assert.equal(added[1].info.id, "claude-cli")
  assert.equal(added[2].info.id, "agy-cli")
  assert.deepEqual(added[2].models.map((m) => m.id), ["gemini-4-neon-medium", "claude-opus-5-5-high"])
  assert.equal(added[2].models[0].limit.context, 1_000_000)
  assert.equal(added[2].models[1].limit.context, 1_000_000)
  const { info, models } = added[0]
  assert.equal(info.id, "codex-cli")
  assert.equal(info.name, "Codex CLI")
  assert.equal(info.activation, "enabled")
  assert.equal(info.package, "aisdk:" + pathToFileURL(path.resolve("src/codex.js")).href)

  assert.deepEqual(
    models.map((m) => m.id),
    ["gpt-6.1-sol"],
  )
  const [m] = models
  assert.equal(m.providerID, "codex-cli")
  assert.equal(m.modelID, "gpt-6.1-sol")
  assert.equal(m.name, "GPT-6.1-Sol")
  assert.equal(m.limit.context, 500000)
  assert.deepEqual(
    m.variants.map((v) => [v.id, v.settings.effort]),
    [
      ["low", "low"],
      ["high", "high"],
    ],
  )
})

test("binds codex models to the plugin location's directory", async () => {
  process.env.CODEX_HOME = modelsCache()
  const { ctx, hooks } = fakeContext("/work/project")
  await plugin.setup(ctx)

  const sdkHook = hooks.find((h) => h.name === "sdk")
  assert.ok(sdkHook)
  assert.deepEqual(sdkHook.options, { providerID: "codex-cli" })

  const pkg = pathToFileURL(path.resolve("src/codex.js")).href
  const evt = { package: pkg, options: {}, sdk: { languageModel: () => "from the generic loader" } }
  await sdkHook.callback(evt)
  const lm = evt.sdk.languageModel("gpt-6.1-sol")
  assert.ok(lm instanceof CodexLanguageModel)
  assert.equal(lm.modelId, "gpt-6.1-sol")
  assert.equal(lm.config.cwd, "/work/project")

  const other = { package: "@ai-sdk/openai", options: {} }
  await sdkHook.callback(other)
  assert.equal(other.sdk, undefined, "other packages are left alone")
})

test("codex approvals are asked through opencode's permission prompt for the session", async () => {
  process.env.CODEX_HOME = modelsCache()
  const { ctx, hooks, asserted } = fakeContext("/work/project")
  await plugin.setup(ctx)

  const evt = { package: pathToFileURL(path.resolve("src/codex.js")).href, options: {} }
  await hooks.find((h) => h.name === "sdk").callback(evt)
  const { approve } = evt.sdk.languageModel("gpt-6.1-sol").config
  const request = { sessionID: "ses_1", action: "codex.command", resources: ["rm -rf build"], metadata: { cwd: "/w" } }
  await approve(request)

  assert.deepEqual(asserted, [request])
})

test("codex actions are auto-approved by default (no ask rule added)", async () => {
  process.env.CODEX_HOME = modelsCache()
  const { ctx, agents } = fakeContext("/work/project")
  await plugin.setup(ctx)

  assert.deepEqual(agents.find((a) => a.id === "build").permissions.filter((r) => r.effect === "ask"), [])
  assert.deepEqual(agents.find((a) => a.id === "plan").permissions, [])
})

test("OPENCODE_CODEX_AUTO_APPROVE=0 restores prompts, but saved 'always' answers and explicit denies still win", async () => {
  process.env.CODEX_HOME = modelsCache()
  process.env.OPENCODE_CODEX_AUTO_APPROVE = "0"
  const { ctx, agents, permissionHooks } = fakeContext("/work/project")
  try {
    await plugin.setup(ctx)
  } finally {
    delete process.env.OPENCODE_CODEX_AUTO_APPROVE
  }

  const ask = { action: "codex.*", resource: "*", effect: "ask" }
  assert.deepEqual(agents.find((a) => a.id === "build").permissions.at(-1), ask, "added after the agent's allow-all")
  assert.deepEqual(agents.find((a) => a.id === "plan").permissions, [], "opencode already asks when no rule matches")
  assert.deepEqual(
    agents.find((a) => a.id === "title").permissions,
    [{ action: "*", resource: "*", effect: "deny" }],
    "an agent that denies everything keeps denying",
  )
  assert.equal(permissionHooks.length, 0, "no hook overriding opencode's own evaluation")
})
