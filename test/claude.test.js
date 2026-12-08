import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ClaudeLanguageModel } from "../src/claude.js"

const TOOL = { type: "function", name: "bash", inputSchema: { type: "object" } }
const user = (text) => ({ role: "user", content: [{ type: "text", text }] })

// A stand-in persistent `claude`: handles multiple turns over stdin, asks for permission on each turn,
// records pid/argv/input/answer per turn, and stays alive until stdin closes.
function fakeClaude() {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-cli-test-"))
  const log = path.join(dir, "log.json")
  const bin = path.join(dir, "claude")
  const events = [
    { type: "system", subtype: "init", session_id: "sess-1" },
    { type: "stream_event", uuid: "u1", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
    { type: "stream_event", uuid: "u1", event: { type: "content_block_delta", index: 0, delta: { text: "Hello" } } },
    { type: "stream_event", uuid: "u1", event: { type: "content_block_stop", index: 0 } },
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "sess-1",
      usage: {
        input_tokens: 20,
        cache_read_input_tokens: 300_000,
        cache_creation_input_tokens: 10_000,
        output_tokens: 50,
        iterations: [
          { input_tokens: 10, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 8_000, output_tokens: 20 },
          { input_tokens: 10, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 2_000, output_tokens: 30 },
        ],
      },
    },
  ]
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("fs")
const lines = require("readline").createInterface({ input: process.stdin })
const out = (e) => console.log(JSON.stringify(e))
let current = null
lines.on("line", (line) => {
  const msg = JSON.parse(line)
  if (msg.type === "user") {
    current = { pid: process.pid, args: process.argv.slice(2), input: msg.message.content[0].text, uuid: msg.uuid }
    out({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message, session_id: "sess-1" })
    out({ type: "control_request", request_id: "r-" + msg.uuid, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } })
    return
  }
  if (msg.type === "control_response" && current) {
    current.answer = msg.response.response
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(current) + "\\n")
    current = null
    for (const e of ${JSON.stringify(events)}) out(e)
  }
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

function pool(t) {
  const processes = new Map()
  t.after(() => {
    for (const proc of processes.values()) proc.kill()
    processes.clear()
  })
  return { sessions: new Map(), processes }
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

test("streams text, tool notes and usage, and approves Claude's permission prompts by default", async (t) => {
  const { bin, runs } = fakeClaude()
  const model = new ClaudeLanguageModel("sonnet", { claudePath: bin, ...pool(t) })
  const parts = await collect(await model.doStream(turn([user("Hi")])))

  assert.deepEqual(
    parts.map((p) => p.type),
    ["stream-start", "text-start", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end", "finish"],
  )
  assert.equal(parts.find((p) => p.type === "reasoning-delta").delta, "Bash: ls")
  const finish = parts.at(-1)
  assert.equal(finish.usage.inputTokens.total, 202_010, "uses last iteration, not cumulative turn sum")
  assert.equal(finish.usage.outputTokens.total, 30)
  const [run] = runs()
  assert.equal(run.args[run.args.indexOf("--permission-prompt-tool") + 1], "stdio")
  assert.ok(!run.args.includes("bypassPermissions"), "no bypass flag: the host answers each prompt")
  assert.deepEqual(run.answer, { behavior: "allow", updatedInput: { command: "ls" } })
  assert.equal(run.input, "Hi")
})

test("reuses the same persistent claude process across turns in a session without blocking", async (t) => {
  const { bin, runs } = fakeClaude()
  const state = pool(t)
  const model = new ClaudeLanguageModel("sonnet", { claudePath: bin, ...state })
  await collect(await model.doStream(turn([user("one")])))
  assert.equal(state.processes.size, 1, "process stays alive between turns")
  await collect(
    await model.doStream(turn([user("one"), { role: "assistant", content: [{ type: "text", text: "x" }] }, user("two")])),
  )
  const [first, second] = runs()
  assert.equal(first.pid, second.pid, "second turn reuses the same claude process")
  assert.equal(second.input, "two")
})

test("resumes with --resume if the persistent process exits or the model changes", async (t) => {
  const { bin, runs } = fakeClaude()
  const state = pool(t)
  const sonnet = new ClaudeLanguageModel("sonnet", { claudePath: bin, ...state })
  await collect(await sonnet.doStream(turn([user("one")])))

  // Switching models replaces the persistent process and resumes the claude session.
  const opus = new ClaudeLanguageModel("opus", { claudePath: bin, ...state })
  await collect(await opus.doStream(turn([user("one"), { role: "assistant", content: [{ type: "text", text: "x" }] }, user("two")])))

  const [first, second] = runs()
  assert.notEqual(first.pid, second.pid)
  assert.equal(second.args[second.args.indexOf("--resume") + 1], "sess-1")
  assert.equal(second.args[second.args.indexOf("--model") + 1], "opus")
  assert.equal(second.input, "two")
})

test("autoApprove: false asks opencode, and denies when it says no or cannot ask", async (t) => {
  const { bin, runs } = fakeClaude()
  const asked = []
  const ask = (request) => (asked.push(request), Promise.resolve())
  const yes = new ClaudeLanguageModel("sonnet", { claudePath: bin, ...pool(t), autoApprove: false, approve: ask })
  await collect(await yes.doStream(turn([user("Hi")])))
  const no = new ClaudeLanguageModel("sonnet", {
    claudePath: bin,
    ...pool(t),
    autoApprove: false,
    approve: () => Promise.reject(new Error("no")),
  })
  await collect(await no.doStream(turn([user("Hi")])))
  const mute = new ClaudeLanguageModel("sonnet", { claudePath: bin, ...pool(t), autoApprove: false })
  await collect(await mute.doStream(turn([user("Hi")])))

  assert.equal(asked[0].action, "claude.tool")
  assert.deepEqual(asked[0].resources, ["Bash"])
  const [a, b, c] = runs()
  assert.equal(a.answer.behavior, "allow")
  assert.equal(b.answer.behavior, "deny")
  assert.equal(c.answer.behavior, "deny")
})

test("titles and summaries get no permission prompts and are not saved or kept persistent", async (t) => {
  const { bin, runs } = fakeClaude()
  const state = pool(t)
  const model = new ClaudeLanguageModel("sonnet", { claudePath: bin, ...state })
  await collect(await model.doStream({ prompt: [user("Title")], tools: [] }))
  const [run] = runs()
  assert.equal(run.args[run.args.indexOf("--permission-prompts") + 1], "none")
  assert.ok(run.args.includes("--no-session-persistence"))
  assert.equal(state.processes.size, 0, "one-shot titles are not kept persistent")
})

test("a custom agent system prompt is forwarded via --append-system-prompt on the first turn", async (t) => {
  const { bin, runs } = fakeClaude()
  const model = new ClaudeLanguageModel("opus", { claudePath: bin, ...pool(t) })
  await collect(await model.doStream(turn([{ role: "system", content: "You are a strict validator." }, user("Check it")])))
  const [run] = runs()
  assert.equal(run.args[run.args.indexOf("--append-system-prompt") + 1], "You are a strict validator.")
  assert.equal(run.input, "Check it")
})

test("ignores a stale 0-token result emitted before our user message is replayed", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-cli-stale-"))
  const bin = path.join(dir, "claude")
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const lines = require("readline").createInterface({ input: process.stdin })
const out = (e) => console.log(JSON.stringify(e))
lines.once("line", (line) => {
  const msg = JSON.parse(line)
  // Stale result from a drained <task-notification> before our user message is processed
  out({ type: "system", subtype: "init", session_id: "sess-1" })
  out({ type: "result", subtype: "success", is_error: false, session_id: "sess-1", usage: { input_tokens: 0, output_tokens: 0 } })
  // Now claude replays our user message and answers it
  out({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message, session_id: "sess-1" })
  out({ type: "stream_event", uuid: "u2", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } })
  out({ type: "stream_event", uuid: "u2", event: { type: "content_block_delta", index: 0, delta: { text: "Real answer" } } })
  out({ type: "stream_event", uuid: "u2", event: { type: "content_block_stop", index: 0 } })
  out({ type: "result", subtype: "success", is_error: false, session_id: "sess-1", usage: { input_tokens: 10, output_tokens: 4 } })
})
`,
  )
  chmodSync(bin, 0o755)
  const model = new ClaudeLanguageModel("opus", { claudePath: bin, ...pool(t) })
  const parts = await collect(await model.doStream(turn([user("do i need the variable set?")])))
  const text = parts
    .filter((p) => p.type === "text-delta")
    .map((p) => p.delta)
    .join("")
  assert.equal(text, "Real answer")
  assert.equal(parts.at(-1).type, "finish")
  assert.equal(parts.at(-1).usage.outputTokens.total, 4)
})

test("falls back to result.result text if no stream_event text arrived, and errors on a truly empty 0-token turn", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-cli-fallback-"))
  const fallbackBin = path.join(dir, "claude-fallback")
  writeFileSync(
    fallbackBin,
    `#!/usr/bin/env node
const lines = require("readline").createInterface({ input: process.stdin })
const out = (e) => console.log(JSON.stringify(e))
lines.once("line", (line) => {
  const msg = JSON.parse(line)
  out({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message, session_id: "sess-1" })
  out({ type: "result", subtype: "success", is_error: false, result: "Fallback text", usage: { input_tokens: 5, output_tokens: 3 } })
})
`,
  )
  chmodSync(fallbackBin, 0o755)
  const parts1 = await collect(await new ClaudeLanguageModel("opus", { claudePath: fallbackBin, ...pool(t) }).doStream(turn([user("Hi")])))
  assert.equal(
    parts1
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join(""),
    "Fallback text",
  )
  assert.equal(parts1.at(-1).type, "finish")

  const emptyBin = path.join(dir, "claude-empty")
  writeFileSync(
    emptyBin,
    `#!/usr/bin/env node
const lines = require("readline").createInterface({ input: process.stdin })
const out = (e) => console.log(JSON.stringify(e))
lines.once("line", (line) => {
  const msg = JSON.parse(line)
  out({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message, session_id: "sess-1" })
  out({ type: "result", subtype: "success", is_error: false, result: "", usage: { input_tokens: 0, output_tokens: 0 } })
})
`,
  )
  chmodSync(emptyBin, 0o755)
  const parts2 = await collect(await new ClaudeLanguageModel("opus", { claudePath: emptyBin, ...pool(t) }).doStream(turn([user("Hi")])))
  assert.equal(parts2.at(-1).type, "error")
  assert.match(parts2.at(-1).error.message, /empty response/)
})

test("surfaces subagent task events during turns and buffers autonomous background activity between turns", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-cli-subagent-"))
  const bin = path.join(dir, "claude")
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const lines = require("readline").createInterface({ input: process.stdin })
const out = (e) => console.log(JSON.stringify(e))
let count = 0
lines.on("line", (line) => {
  const msg = JSON.parse(line)
  if (msg.type !== "user") return
  count++
  out({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message, session_id: "sess-1" })
  if (count === 1) {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Task", input: { subagent_type: "Explore", description: "Scan repo", run_in_background: true } }] } })
    out({ type: "system", subtype: "task_started", uuid: "s1", description: "Scan repo" })
    out({ type: "system", subtype: "task_progress", uuid: "s2", summary: "Reading server.js" })
    out({ type: "assistant", parent_tool_use_id: "tu1", message: { content: [{ type: "tool_use", id: "tu2", name: "Read", input: { file_path: "server.js" } }] } })
    out({ type: "result", subtype: "success", is_error: false, result: "Started subagent", usage: { input_tokens: 10, output_tokens: 5 } })
    // Emit autonomous background completion while the session is idle between turns
    setTimeout(() => {
      out({ type: "system", subtype: "task_notification", uuid: "s3", status: "completed", summary: "Scan finished" })
      out({ type: "assistant", message: { content: [{ type: "text", text: "Spot-checked claims in background." }] } })
    }, 30)
  } else {
    out({ type: "result", subtype: "success", is_error: false, result: "All verified", usage: { input_tokens: 12, output_tokens: 4 } })
  }
})
`,
  )
  chmodSync(bin, 0o755)
  const model = new ClaudeLanguageModel("opus", { claudePath: bin, ...pool(t) })

  const parts1 = await collect(await model.doStream(turn([user("Start scan")])))
  const notes1 = parts1.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)
  assert.deepEqual(notes1, [
    "Subagent [Explore] (background): Scan repo",
    "Subagent started: Scan repo",
    "Subagent progress: Reading server.js",
    "[subagent] Read: server.js",
  ])

  // Wait for the autonomous background events to arrive while idle
  await new Promise((r) => setTimeout(r, 80))

  const parts2 = await collect(await model.doStream(turn([user("Start scan"), { role: "assistant", content: [{ type: "text", text: "Started subagent" }] }, user("update?")])))
  const notes2 = parts2.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)
  assert.equal(notes2.length, 1)
  assert.match(notes2[0], /Background activity since last turn:/)
  assert.match(notes2[0], /Subagent completed: Scan finished/)
  assert.match(notes2[0], /Spot-checked claims in background\./)
})

test("starts a fresh claude process with the compacted summary when OpenCode compacts the session", async (t) => {
  const { bin, runs } = fakeClaude()
  const state = pool(t)
  const model = new ClaudeLanguageModel("opus", { claudePath: bin, ...state })
  // Normal 2-turn conversation on the same persistent process
  await collect(await model.doStream(turn([user("original task")])))
  await collect(
    await model.doStream(turn([user("original task"), { role: "assistant", content: [{ type: "text", text: "done" }] }, user("follow up")])),
  )
  // OpenCode compacts: prompt now starts with the compaction summary instead of "original task"
  await collect(
    await model.doStream(
      turn([{ role: "assistant", content: [{ type: "text", text: "## Objective\nCompacted summary" }] }, user("continue now")]),
    ),
  )

  const [first, second, third] = runs()
  assert.equal(first.pid, second.pid, "normal follow-up reuses the persistent process")
  assert.notEqual(second.pid, third.pid, "compaction starts a fresh process")
  assert.ok(!third.args.includes("--resume"), "compacted turn does not --resume the old full session")
  assert.match(third.input, /Compacted summary/)
  assert.match(third.input, /continue now/)
})

test("a missing claude binary is reported", async (t) => {
  const model = new ClaudeLanguageModel("sonnet", { claudePath: "/nonexistent/claude", ...pool(t) })
  const parts = await collect(await model.doStream(turn([user("Hi")])))
  assert.match(parts.at(-1).error.message, /Could not run/)
})
