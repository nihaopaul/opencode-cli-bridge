// An AI SDK v3 language model that hands each turn to the local Codex app-server (`codex app-server`).
// Codex runs its own tools in its own sandbox with its own login; whenever it needs approval, the
// request is passed to opencode so a person can answer it.
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { secondOpinionHint } from "./bootstrap.js"

export const PROVIDER_ID = "codex-cli"
const SESSION_HEADER = "x-opencode-session-id"
const CLIENT_INFO = { name: "opencode-codex-cli", title: "opencode", version: "0.2.0" }

// opencode session id -> codex thread id, shared by every model instance in this process.
const sharedThreads = new Map()

export class CodexLanguageModel {
  specificationVersion = "v3"
  provider = PROVIDER_ID
  supportedUrls = {}

  constructor(modelId, config = {}) {
    this.modelId = modelId
    this.config = config
  }

  async doGenerate() {
    throw new Error("Codex CLI models only support streaming")
  }

  async doStream(options) {
    const { codexPath = "codex", cwd = process.cwd(), env = process.env, threads = sharedThreads, approve, autoApprove = false, secondOpinionSkill } = this.config
    // opencode offers tools on chat turns; titles and summaries come without them.
    const primary = options.toolChoice?.type !== "none" && (options.tools ?? []).length > 0
    const session = options.headers?.[SESSION_HEADER]
    if (primary && detectReset(threads, session, options.prompt)) threads.delete(session)
    const thread = primary && session ? threads.get(session) : undefined
    const effort = options.providerOptions?.[PROVIDER_ID]?.effort
    const hint = primary && !thread ? secondOpinionHint(secondOpinionSkill, "codex", { env, system: systemText(options.prompt) }) : ""
    const rawText = thread ? lastUserText(options.prompt) : primary ? withHistory(options.prompt) : oneShot(options.prompt)
    const text = hint ? `${hint}\n\n${rawText}` : rawText
    const settings = {
      model: this.modelId,
      cwd,
      sandbox: primary ? "workspace-write" : "read-only",
      approvalPolicy: "on-request",
    }
    const modelId = this.modelId

    let child
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        child = spawn(codexPath, ["app-server"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
        if (primary) keepAwake(child)
        options.abortSignal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true })

        let done = false
        let usage
        let failure
        let stderr = ""
        let texts = 0
        const items = new Map()
        const end = (part) => {
          if (done) return
          done = true
          controller.enqueue(part)
          controller.close()
          child.kill("SIGTERM")
        }
        const fail = (message) => end({ type: "error", error: new Error(message) })

        const rpc = connect(child, {
          notification(method, params) {
            if (method === "item/started") items.set(params.item.id, params.item)
            if (method === "thread/tokenUsage/updated") usage = params.tokenUsage?.last
            if (method === "error" && !params.willRetry) failure = params.error?.message
            if (method === "turn/completed") {
              const { status, error } = params.turn
              if (status === "completed") end(finishPart(usage, status))
              else fail(error?.message ?? failure ?? `Codex turn ${status}`)
            }
            if (method !== "item/completed" || done) return
            const item = params.item
            if (item.type === "agentMessage") {
              controller.enqueue({ type: "text-start", id: item.id })
              controller.enqueue({ type: "text-delta", id: item.id, delta: (texts++ ? "\n\n" : "") + item.text })
              controller.enqueue({ type: "text-end", id: item.id })
              return
            }
            const note = describe(item)
            if (!note) return
            controller.enqueue({ type: "reasoning-start", id: item.id })
            controller.enqueue({ type: "reasoning-delta", id: item.id, delta: note })
            controller.enqueue({ type: "reasoning-end", id: item.id })
          },
          request: (method, params) => answer(method, params, { session, approve, items, autoApprove }),
        })

        child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)))
        let spawnError
        child.on("error", (error) => (spawnError = error))
        child.on("close", (code) => {
          if (spawnError) return fail(`Could not run ${codexPath}: ${spawnError.message}`)
          fail(failure ?? (stderr.trim() || `codex app-server exited with code ${code} before the turn finished`))
        })

        ;(async () => {
          await rpc.request("initialize", {
            clientInfo: CLIENT_INFO,
            capabilities: { experimentalApi: false, requestAttestation: false },
          })
          rpc.notify("initialized")
          const opened = thread
            ? await rpc.request("thread/resume", { threadId: thread, ...settings })
            : await rpc.request("thread/start", { ...settings, ephemeral: !primary })
          const threadId = opened.thread.id
          if (primary && session) threads.set(session, threadId)
          await rpc.request("turn/start", {
            threadId,
            input: [{ type: "text", text, text_elements: [] }],
            ...(typeof effort === "string" ? { effort } : {}),
          })
        })().catch((error) => fail(`Codex (${modelId}): ${error.message}`))
      },
      cancel() {
        child?.kill("SIGTERM")
      },
    })
    return { stream }
  }
}

// The fallback used if opencode's generic package loader builds the SDK; the plugin replaces it with one bound to
// the session's directory and to opencode's permission prompt.
export function createCodexCli(options = {}) {
  return { languageModel: (modelId) => new CodexLanguageModel(modelId, { codexPath: options.codexPath }) }
}

// Answers the requests Codex sends to its client. Approvals go to a person through opencode.
async function answer(method, params, { session, approve, items, autoApprove }) {
  const ask = async (action, resources, metadata) => {
    if (autoApprove) return true
    if (!approve || !session) return false
    try {
      // `save` lets the person answer "always" for exactly these commands or files.
      await approve({ sessionID: session, action, resources, save: resources, metadata })
      return true
    } catch {
      return false
    }
  }
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const command = params.command ?? ""
      const allowed = await ask("codex.command", [command], { command, cwd: params.cwd, reason: params.reason })
      return { decision: allowed ? "accept" : "decline" }
    }
    case "item/fileChange/requestApproval": {
      const files = (items.get(params.itemId)?.changes ?? []).map((change) => change.path)
      const resources = files.length ? files : [params.grantRoot ?? "(files not listed)"]
      const allowed = await ask("codex.edit", resources, { reason: params.reason, grantRoot: params.grantRoot })
      return { decision: allowed ? "accept" : "decline" }
    }
    case "item/permissions/requestApproval": {
      const requested = withoutNulls(params.permissions ?? {})
      const allowed = await ask("codex.permissions", Object.keys(requested), {
        cwd: params.cwd,
        reason: params.reason,
        permissions: requested,
      })
      return { permissions: allowed ? requested : {}, scope: "turn" }
    }
    default:
      throw Object.assign(new Error(`${method} is not supported by opencode-codex-cli`), { code: -32601 })
  }
}

// Minimal JSON-RPC 2.0 over the child's stdio, one JSON message per line.
function connect(child, handlers) {
  let nextId = 1
  const pending = new Map()
  const send = (message) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  }
  child.stdin.on("error", () => {})
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.method === undefined) {
      const waiter = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) waiter?.reject(new Error(message.error.message ?? "JSON-RPC error"))
      else waiter?.resolve(message.result)
      return
    }
    if (message.id === undefined) return handlers.notification(message.method, message.params ?? {})
    Promise.resolve()
      .then(() => handlers.request(message.method, message.params ?? {}))
      .then(
        (result) => send({ id: message.id, result }),
        (error) => send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }),
      )
  })
  return {
    request: (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++
        pending.set(id, { resolve, reject })
        send({ id, method, params })
      }),
    notify: (method, params) => send(params === undefined ? { method } : { method, params }),
  }
}

function withoutNulls(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== null && value !== undefined))
}

function describe(item) {
  switch (item.type) {
    case "reasoning":
      return [...(item.summary ?? []), ...(item.content ?? [])].join("\n") || undefined
    case "commandExecution":
      return `$ ${item.command}${item.exitCode == null ? "" : ` (exit ${item.exitCode})`}`
    case "fileChange":
      return (item.changes ?? []).map((change) => `${change.kind?.type ?? "edit"} ${change.path}`).join("\n")
    case "mcpToolCall":
      return `tool ${item.server}.${item.tool}`
    case "webSearch":
      return `search: ${item.query ?? ""}`
    default:
      return undefined
  }
}

function finishPart(usage = {}, status) {
  const input = usage.inputTokens
  const cached = usage.cachedInputTokens ?? 0
  const output = usage.outputTokens ?? 0
  const reasoning = usage.reasoningOutputTokens ?? 0
  return {
    type: "finish",
    finishReason: { unified: "stop", raw: status },
    usage: {
      inputTokens: {
        total: input,
        noCache: input === undefined ? undefined : input - cached,
        cacheRead: usage.cachedInputTokens,
        cacheWrite: usage.cacheWriteInputTokens,
      },
      outputTokens: { total: output, reasoning, text: output - reasoning },
    },
  }
}

function textOf(message) {
  if (typeof message.content === "string") return message.content
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
}

export function lastUserText(prompt) {
  const last = prompt.findLast((message) => message.role === "user")
  return last ? textOf(last) : ""
}

function transcript(messages) {
  return messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${textOf(message)}`)
    .join("\n\n")
}

// A new codex thread for a conversation that already has history gets that history as context.
export function withHistory(prompt) {
  const conversation = prompt.filter((message) => message.role === "user" || message.role === "assistant")
  const lastUser = conversation.findLastIndex((message) => message.role === "user")
  const earlier = conversation.slice(0, lastUser)
  const latest = lastUser === -1 ? "" : textOf(conversation[lastUser])
  if (earlier.length === 0) return latest
  return `Earlier conversation, for context:\n\n${transcript(earlier)}\n\nCurrent request:\n\n${latest}`
}

export function systemText(prompt) {
  return prompt
    .filter((message) => message.role === "system")
    .map(textOf)
    .filter(Boolean)
    .join("\n\n")
}

// Titles and summaries: opencode's instructions describe the task, so they go first.
export function oneShot(prompt) {
  const system = systemText(prompt)
  return [system, transcript(prompt)].filter(Boolean).join("\n\n")
}

// Tracks each session's conversation length and opening message per session store so we detect when OpenCode
// compacts or reverts a session (the prompt history shrinks or its first message is replaced by a summary).
const historyByStore = new WeakMap()
export function detectReset(store, session, prompt) {
  if (!store || !session) return false
  let histories = historyByStore.get(store)
  if (!histories) historyByStore.set(store, (histories = new Map()))
  const conversation = prompt.filter((message) => message.role === "user" || message.role === "assistant")
  const next = { count: conversation.length, first: conversation.length ? textOf(conversation[0]) : "" }
  const prev = histories.get(session)
  histories.set(session, next)
  if (!prev) return false
  return next.count < prev.count || (prev.first !== "" && next.first !== prev.first)
}

// Prevents macOS idle sleep only while an agent turn is running (`-i` lets the display dim/lock;
// `-w <pid>` exits automatically when the child exits). Returns a release() function to end the lock early
// (e.g. between turns on a persistent process). Opt out with OPENCODE_KEEP_AWAKE=0.
export function keepAwake(child) {
  if (process.platform !== "darwin" || !child?.pid || process.env.OPENCODE_KEEP_AWAKE === "0") return () => {}
  const lock = spawn("/usr/bin/caffeinate", ["-i", "-w", String(child.pid)], { stdio: "ignore" })
  lock.on("error", () => {})
  lock.unref()
  return () => {
    try {
      lock.kill("SIGTERM")
    } catch {}
  }
}
