import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  formatReport,
  normalizeProvider,
  parseRegisteredModels,
  pickModel,
  planPeers,
  runPeerReview,
  runSecondOpinion,
} from "../src/second-opinion.js"

const ALL_REGISTERED = parseRegisteredModels(`
codex-cli/gpt-6-sol
codex-cli/gpt-6.1-sol
codex-cli/gpt-6.2-sol
claude-cli/sonnet
claude-cli/opus
claude-cli/opus[1m]
agy-cli/gemini-4-neon-high
agy-cli/claude-opus-5-5-high
`)

test("normalizeProvider handles provider IDs, shorthand names, and full model IDs", () => {
  assert.equal(normalizeProvider("codex"), "codex-cli")
  assert.equal(normalizeProvider("codex-cli/gpt-6.2-sol"), "codex-cli")
  assert.equal(normalizeProvider("claude-code"), "claude-cli")
  assert.equal(normalizeProvider("agy"), "agy-cli")
  assert.equal(normalizeProvider("antigravity"), "agy-cli")
  assert.equal(normalizeProvider("unknown"), undefined)
})

test("planPeers excludes the author's provider and picks the best model for each remaining peer", () => {
  const fromCodex = planPeers({ author: "codex", registered: ALL_REGISTERED })
  assert.deepEqual(fromCodex.run.map((p) => p.provider), ["claude-cli", "agy-cli"])
  assert.equal(fromCodex.run[0].model, "claude-cli/opus[1m]#high")
  assert.equal(fromCodex.run[1].model, "agy-cli/gemini-4-neon-high")

  const fromAgy = planPeers({ author: "agy-cli", registered: ALL_REGISTERED })
  assert.deepEqual(fromAgy.run.map((p) => p.provider), ["codex-cli", "claude-cli"])
  assert.equal(fromAgy.run[0].model, "codex-cli/gpt-6.2-sol#high")

  const fromClaude = planPeers({ author: "claude", registered: ALL_REGISTERED })
  assert.deepEqual(fromClaude.run.map((p) => p.provider), ["codex-cli", "agy-cli"])
})

test("planPeers skips unregistered providers cleanly", () => {
  const withoutAgy = parseRegisteredModels(`
codex-cli/gpt-6.2-sol
claude-cli/opus[1m]
`)
  const plan = planPeers({ author: "codex", registered: withoutAgy })
  assert.deepEqual(plan.run.map((p) => p.provider), ["claude-cli"])
  assert.deepEqual(
    plan.skipped.map((s) => [s.provider, s.reason]),
    [
      ["codex-cli", "author"],
      ["agy-cli", "not registered"],
    ],
  )
})

test("pickModel respects env var overrides", () => {
  const model = pickModel("codex-cli", ["codex-cli/gpt-6.2-sol"], {
    OPENCODE_SECOND_OPINION_CODEX_MODEL: "gpt-6.1-terra#medium",
  })
  assert.equal(model, "codex-cli/gpt-6.1-terra#medium")
})

test("runSecondOpinion runs peers in parallel and isolates failures so one failure never blocks the other", async () => {
  const started = []
  const runner = async (peer) => {
    started.push(peer.provider)
    if (peer.provider === "agy-cli") {
      throw new Error("agy auth expired")
    }
    await new Promise((r) => setTimeout(r, 20))
    return { ...peer, status: "ok", exitCode: 0, durationMs: 20, output: "Verdict: PASS", error: null }
  }

  const report = await runSecondOpinion({
    author: "codex",
    prompt: "Check diff",
    registered: ALL_REGISTERED,
    runner,
  })

  assert.deepEqual(started, ["claude-cli", "agy-cli"])
  assert.equal(report.results[0].status, "ok")
  assert.equal(report.results[0].output, "Verdict: PASS")
  assert.equal(report.results[1].status, "failed")
  assert.match(report.results[1].error, /agy auth expired/)

  const text = formatReport(report)
  assert.match(text, /Author excluded:.*codex-cli/)
  assert.match(text, /claude-cli.*ok/)
  assert.match(text, /agy-cli.*failed.*agy auth expired/)
  assert.match(text, /Verdict: PASS/)
})

test("runPeerReview enforces per-peer timeout without throwing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "second-opinion-timeout-"))
  const slow = path.join(dir, "opencode")
  writeFileSync(slow, "#!/bin/sh\nsleep 5\n")
  chmodSync(slow, 0o755)

  const res = await runPeerReview(
    { key: "agy", provider: "agy-cli", agent: "agy-validator", model: "agy-cli/gemini-4-neon-high" },
    "Check",
    { opencodePath: slow, timeoutMs: 80 },
  )
  assert.equal(res.status, "failed")
  assert.match(res.error, /Timed out/)
})
