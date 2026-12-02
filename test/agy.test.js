import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AgyLanguageModel } from "../src/agy.js"

const TOOL = { type: "function", name: "bash", inputSchema: { type: "object" } }
const user = (text) => ({ role: "user", content: [{ type: "text", text }] })

// A stand-in `agy`: records argv and stdin, then prints canned stream-json events.
function fakeAgy() {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-cli-test-"))
  const log = path.join(dir, "log.json")
  const bin = path.join(dir, "agy")
  const events = [
    { event: "init", conversation_id: "conv-1", init: { cwd: "/tmp", permission_mode: "always-proceed" } },
    {
      event: "step_update",
      step_update: {
        conversation_id: "conv-1",
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "ls" } },
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: "conv-1",
        step_index: 2,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Hello",
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: "conv-1",
        step_index: 2,
        state: "DONE",
        step_type: "agent_response",
        text_delta: " world",
        usage: { input_tokens: 20, cache_read_tokens: 80, output_tokens: 12, thinking_tokens: 2 },
      },
    },
    {
      event: "result",
      result: {
        conversation_id: "conv-1",
        status: "SUCCESS",
        response: "Hello world",
        usage: { input_tokens: 500, cache_read_tokens: 400, output_tokens: 60, thinking_tokens: 10 },
      },
    },
  ]
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("fs")
let input = ""
process.stdin.on("data", (c) => (input += c)).on("end", () => {
  const msg = JSON.parse(input.trim())
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input: msg.message.content }) + "\\n")
  for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e))
})
`,
  )
  chmodSync(bin, 0o755)
  const runs = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  return { bin, runs }
}

async function collect(result) {
  const parts = []
  const reader = result.stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

const turn = (prompt, session = "ses_1") => ({ prompt, tools: [TOOL], headers: { "x-opencode-session-id": session } })

test("streams tool notes, text deltas and usage, and passes --dangerously-skip-permissions by default", async () => {
  const { bin, runs } = fakeAgy()
  const model = new AgyLanguageModel("gemini-4-neon-medium", { agyPath: bin, sessions: new Map() })
  const parts = await collect(await model.doStream(turn([user("Hi")])))

  assert.deepEqual(
    parts.map((p) => p.type),
    ["stream-start", "reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-delta", "text-end", "finish"],
  )
  assert.equal(parts.find((p) => p.type === "reasoning-delta").delta, "run_command: ls")
  assert.equal(
    parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join(""),
    "Hello world",
  )
  const finish = parts.at(-1)
  assert.equal(finish.usage.inputTokens.total, 100, "uses last agent_response step (noCache + cacheRead), not cumulative result")
  assert.equal(finish.usage.inputTokens.noCache, 20)
  assert.equal(finish.usage.inputTokens.cacheRead, 80)
  assert.equal(finish.usage.outputTokens.total, 12)
  const [run] = runs()
  assert.ok(run.args.includes("--dangerously-skip-permissions"))
  assert.equal(run.args[run.args.indexOf("--model") + 1], "gemini-4-neon-medium")
  assert.equal(run.input, "Hi")
})

test("the next turn in a session resumes the agy conversation with only the new message", async () => {
  const { bin, runs } = fakeAgy()
  const model = new AgyLanguageModel("gemini-4-neon-medium", { agyPath: bin, sessions: new Map() })
  await collect(await model.doStream(turn([user("one")])))
  await collect(
    await model.doStream(turn([user("one"), { role: "assistant", content: [{ type: "text", text: "x" }] }, user("two")])),
  )
  const second = runs()[1]
  assert.equal(second.args[second.args.indexOf("--conversation") + 1], "conv-1")
  assert.equal(second.input, "two")
})

test("autoApprove: false omits skip-permissions, and titles disable slash commands without saving a session", async () => {
  const { bin, runs } = fakeAgy()
  const strict = new AgyLanguageModel("gemini-4-neon-medium", { agyPath: bin, sessions: new Map(), autoApprove: false })
  await collect(await strict.doStream(turn([user("Hi")])))
  const auto = new AgyLanguageModel("gemini-4-neon-medium", { agyPath: bin, sessions: new Map() })
  await collect(await auto.doStream({ prompt: [user("Title")], tools: [] }))
  const [a, b] = runs()
  assert.ok(!a.args.includes("--dangerously-skip-permissions"))
  assert.ok(!b.args.includes("--dangerously-skip-permissions"))
  assert.ok(b.args.includes("--disable-slash-commands"))
})

test("a missing agy binary is reported", async () => {
  const model = new AgyLanguageModel("gemini-4-neon-medium", { agyPath: "/nonexistent/agy" })
  const parts = await collect(await model.doStream(turn([user("Hi")])))
  assert.match(parts.at(-1).error.message, /Could not run/)
})
