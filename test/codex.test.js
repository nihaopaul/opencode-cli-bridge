import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CodexLanguageModel } from "../src/codex.js"

const FAKE = fileURLToPath(new URL("./fake-app-server.js", import.meta.url))
chmodSync(FAKE, 0o755)

const TOOL = { type: "function", name: "bash", inputSchema: { type: "object" } }
const THREAD = "0199aaaa-0000-7000-8000-000000000001"

const notify = (method, params) => ({ notify: { method, params } })
const agentMessage = (id, text) => notify("item/completed", { item: { type: "agentMessage", id, text } })
const usage = notify("thread/tokenUsage/updated", {
  tokenUsage: {
    last: { inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10 },
  },
})
const completed = notify("turn/completed", { turn: { id: "turn_1", status: "completed", error: null } })

const REPLY = [
  notify("item/completed", { item: { type: "reasoning", id: "r1", summary: ["Thinking it over"], content: [] } }),
  notify("item/completed", {
    item: { type: "commandExecution", id: "c1", command: "ls", status: "completed", exitCode: 0 },
  }),
  agentMessage("m1", "All done."),
  usage,
  completed,
]

function setup(steps, { exit } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "codex-cli-test-")))
  const log = path.join(dir, "client.jsonl")
  const scriptFile = path.join(dir, "script.json")
  writeFileSync(log, "")
  const setSteps = (next) => writeFileSync(scriptFile, JSON.stringify({ thread: THREAD, steps: next, exit }))
  setSteps(steps)
  const env = { ...process.env, FAKE_LOG: log, FAKE_SCRIPT: scriptFile }
  const sent = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  const calls = (method) => sent().filter((msg) => msg.method === method)
  const replies = () => sent().filter((msg) => msg.method === undefined && msg.id >= 100)
  return { dir, env, sent, calls, replies, setSteps }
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

const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] })
const turn = (prompt, extra = {}) => ({
  prompt,
  tools: [TOOL],
  headers: { "x-opencode-session-id": "ses_1" },
  ...extra,
})
const inputText = (call) => call.params.input.map((part) => part.text).join("")

function model(t, extra = {}) {
  return new CodexLanguageModel("gpt-6.1-sol", { codexPath: FAKE, cwd: t.dir, env: t.env, threads: new Map(), ...extra })
}

test("a first turn starts a codex thread in the session directory and streams the reply", async () => {
  const t = setup(REPLY)
  const parts = await collect(await model(t).doStream(turn([{ role: "system", content: "opencode prompt" }, user("List files")])))

  const [start] = t.sent()
  assert.deepEqual(start.argv, ["app-server"])
  assert.equal(start.cwd, t.dir)
  assert.equal(t.calls("initialize").length, 1)
  const [thread] = t.calls("thread/start")
  assert.deepEqual(thread.params, {
    model: "gpt-6.1-sol",
    cwd: t.dir,
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    ephemeral: false,
  })
  const [turnStart] = t.calls("turn/start")
  assert.equal(turnStart.params.threadId, THREAD)
  assert.equal(inputText(turnStart), "List files")

  assert.deepEqual(
    parts.filter((p) => p.type === "text-delta").map((p) => p.delta),
    ["All done."],
  )
  const reasoning = parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("\n")
  assert.match(reasoning, /Thinking it over/)
  assert.match(reasoning, /\$ ls/)

  assert.equal(parts[0].type, "stream-start")
  const finish = parts.at(-1)
  assert.equal(finish.type, "finish")
  assert.deepEqual(finish.finishReason, { unified: "stop", raw: "completed" })
  assert.deepEqual(finish.usage, {
    inputTokens: { total: 1000, noCache: 600, cacheRead: 400, cacheWrite: 0 },
    outputTokens: { total: 50, reasoning: 10, text: 40 },
  })
})

test("the next turn in the same session resumes the thread with only the new message", async () => {
  const t = setup(REPLY)
  const m = model(t)
  await collect(await m.doStream(turn([user("List files")])))
  await collect(await m.doStream(turn([user("List files"), assistant("All done."), user("Now count them")])))

  const [resume] = t.calls("thread/resume")
  assert.equal(resume.params.threadId, THREAD)
  assert.equal(resume.params.sandbox, "workspace-write")
  assert.equal(resume.params.approvalPolicy, "on-request")
  assert.equal(inputText(t.calls("turn/start")[1]), "Now count them")
})

test("a session codex has not seen yet gets the earlier conversation as context", async () => {
  const t = setup(REPLY)
  await collect(await model(t).doStream(turn([user("First question"), assistant("First answer"), user("Follow up")])))

  const text = inputText(t.calls("turn/start")[0])
  assert.match(text, /First question/)
  assert.match(text, /First answer/)
  assert.match(text, /Follow up\s*$/)
})

test("requests without tools (titles, summaries) run once, read-only and without saving a thread", async () => {
  const t = setup(REPLY)
  const m = model(t)
  await collect(
    await m.doStream({
      prompt: [{ role: "system", content: "Write a short title" }, user("List files")],
      headers: { "x-opencode-session-id": "ses_1" },
    }),
  )
  await collect(await m.doStream(turn([user("List files")])))

  const [title, primary] = t.calls("thread/start")
  assert.equal(title.params.ephemeral, true)
  assert.equal(title.params.sandbox, "read-only")
  const titleText = inputText(t.calls("turn/start")[0])
  assert.match(titleText, /Write a short title/)
  assert.match(titleText, /List files/)
  assert.ok(primary, "the title call must not become the session's thread")
  assert.equal(t.calls("thread/resume").length, 0)
})

test("a reasoning effort variant is passed to codex", async () => {
  const t = setup(REPLY)
  await collect(await model(t).doStream(turn([user("Hi")], { providerOptions: { "codex-cli": { effort: "high" } } })))

  assert.equal(t.calls("turn/start")[0].params.effort, "high")
})

const commandApproval = {
  request: {
    method: "item/commandExecution/requestApproval",
    params: { threadId: THREAD, turnId: "turn_1", itemId: "c2", command: "rm -rf build", cwd: "/w", reason: "writes" },
  },
}

test("a command approval asks opencode and accepts when the user allows it", async () => {
  const t = setup([commandApproval, agentMessage("m1", "Removed."), completed])
  const asked = []
  const approve = async (request) => void asked.push(request)
  const parts = await collect(await model(t, { approve }).doStream(turn([user("Clean up")])))

  assert.deepEqual(asked, [
    {
      sessionID: "ses_1",
      action: "codex.command",
      resources: ["rm -rf build"],
      save: ["rm -rf build"],
      metadata: { command: "rm -rf build", cwd: "/w", reason: "writes" },
    },
  ])
  assert.deepEqual(t.replies().map((r) => r.result), [{ decision: "accept" }])
  assert.ok(parts.some((p) => p.type === "finish"))
})

test("a command approval is declined when the user rejects it", async () => {
  const t = setup([commandApproval, agentMessage("m1", "Skipped."), completed])
  const approve = async () => {
    throw new Error("rejected")
  }
  await collect(await model(t, { approve }).doStream(turn([user("Clean up")])))

  assert.deepEqual(t.replies().map((r) => r.result), [{ decision: "decline" }])
})

test("a file change approval names the files codex wants to edit", async () => {
  const t = setup([
    notify("item/started", {
      item: {
        type: "fileChange",
        id: "f1",
        status: "inProgress",
        changes: [
          { path: "/w/a.txt", kind: { type: "update" }, diff: "" },
          { path: "/w/b.txt", kind: { type: "add" }, diff: "" },
        ],
      },
    }),
    { request: { method: "item/fileChange/requestApproval", params: { threadId: THREAD, turnId: "turn_1", itemId: "f1" } } },
    completed,
  ])
  const asked = []
  await collect(await model(t, { approve: async (r) => void asked.push(r) }).doStream(turn([user("Edit")])))

  assert.equal(asked[0].action, "codex.edit")
  assert.deepEqual(asked[0].resources, ["/w/a.txt", "/w/b.txt"])
  assert.deepEqual(asked[0].save, ["/w/a.txt", "/w/b.txt"], "'always' remembers these files")
  assert.deepEqual(t.replies().map((r) => r.result), [{ decision: "accept" }])
})

test("a sandbox permission request is granted only for this turn, or not at all", async () => {
  const permissions = { network: { enabled: true }, fileSystem: null }
  const request = {
    request: {
      method: "item/permissions/requestApproval",
      params: { threadId: THREAD, turnId: "turn_1", itemId: "p1", cwd: "/w", reason: "needs network", permissions },
    },
  }
  const allowed = setup([request, completed])
  const asked = []
  await collect(await model(allowed, { approve: async (r) => void asked.push(r) }).doStream(turn([user("Fetch")])))
  assert.equal(asked[0].action, "codex.permissions")
  assert.deepEqual(allowed.replies().map((r) => r.result), [{ permissions: { network: { enabled: true } }, scope: "turn" }])

  const rejected = setup([request, completed])
  const approve = async () => {
    throw new Error("rejected")
  }
  await collect(await model(rejected, { approve }).doStream(turn([user("Fetch")])))
  assert.deepEqual(rejected.replies().map((r) => r.result), [{ permissions: {}, scope: "turn" }])
})

test("without a way to ask, approvals are declined", async () => {
  const t = setup([commandApproval, completed])
  await collect(await model(t).doStream(turn([user("Clean up")])))

  assert.deepEqual(t.replies().map((r) => r.result), [{ decision: "decline" }])
})

test("requests the plugin cannot answer get a JSON-RPC error instead of hanging", async () => {
  const t = setup([
    { request: { method: "item/tool/requestUserInput", params: { threadId: THREAD, turnId: "turn_1", itemId: "q1" } } },
    agentMessage("m1", "Carrying on."),
    completed,
  ])
  const parts = await collect(await model(t).doStream(turn([user("Hi")])))

  const [reply] = t.replies()
  assert.equal(reply.error.code, -32601)
  assert.ok(parts.some((p) => p.type === "finish"))
})

test("a failed turn surfaces codex's error message", async () => {
  const t = setup([
    notify("turn/completed", { turn: { id: "turn_1", status: "failed", error: { message: "usage limit reached" } } }),
  ])
  const parts = await collect(await model(t).doStream(turn([user("Hi")])))

  const error = parts.find((p) => p.type === "error")
  assert.ok(error, "expected an error part")
  assert.match(error.error.message, /usage limit reached/)
  assert.ok(!parts.some((p) => p.type === "finish"))
})

test("codex exiting before the turn completes is an error", async () => {
  const t = setup([agentMessage("m1", "Partial")], { exit: 3 })
  const parts = await collect(await model(t).doStream(turn([user("Hi")])))

  assert.ok(parts.some((p) => p.type === "error"), "expected an error part")
  assert.ok(!parts.some((p) => p.type === "finish"))
})
