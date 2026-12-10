import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { bootstrapOpenCodeAssets, secondOpinionHint } from "../src/bootstrap.js"

test("bootstrapOpenCodeAssets creates missing skill and agents without overwriting existing files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "opencode-bootstrap-"))
  const customAgent = path.join(dir, "agents", "validate.md")
  mkdirSync(path.dirname(customAgent), { recursive: true })
  writeFileSync(customAgent, "my custom validate agent")

  const first = bootstrapOpenCodeAssets({ configDir: dir, env: {} })
  assert.ok(existsSync(first.skillPath))
  assert.ok(existsSync(path.join(dir, "agents", "codex-validator.md")))
  assert.ok(existsSync(path.join(dir, "agents", "claude-validator.md")))
  assert.ok(existsSync(path.join(dir, "agents", "agy-validator.md")))
  assert.equal(readFileSync(customAgent, "utf8"), "my custom validate agent", "existing user file is never overwritten")
  assert.ok(!readFileSync(first.skillPath, "utf8").includes("{{RUNNER_CMD}}"), "placeholder is resolved")

  // Second run is a no-op
  const second = bootstrapOpenCodeAssets({ configDir: dir, env: {} })
  assert.deepEqual(second.created, [])
})

test("OPENCODE_CLI_BRIDGE_BOOTSTRAP=0 skips creating files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "opencode-bootstrap-off-"))
  const res = bootstrapOpenCodeAssets({ configDir: dir, env: { OPENCODE_CLI_BRIDGE_BOOTSTRAP: "0" } })
  assert.deepEqual(res.created, [])
  assert.equal(res.skillPath, undefined)
})

test("secondOpinionHint is emitted for OpenCode sessions and suppressed for peer validators", () => {
  const hint = secondOpinionHint("/tmp/SKILL.md", "claude", { env: {}, system: "Build agent" })
  assert.match(hint, /\/tmp\/SKILL\.md/)
  assert.match(hint, /--author claude/)

  assert.equal(secondOpinionHint("/tmp/SKILL.md", "claude", { env: { OPENCODE_SECOND_OPINION_CHILD: "1" } }), "")
  assert.equal(
    secondOpinionHint("/tmp/SKILL.md", "codex", { env: {}, system: "You are an independent technical validator" }),
    "",
  )
})
