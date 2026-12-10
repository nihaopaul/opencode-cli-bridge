// An AI SDK v3 language model that hands each turn to the local Claude Code CLI (`claude -p`).
// Primary sessions keep a single persistent `claude` process alive across turns (via `--input-format stream-json`)
// so background tasks/watchers survive between turns and follow-up turns skip startup overhead, while each turn's
// stream closes as soon as its `result` arrives so OpenCode's UI never blocks.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import { detectReset, keepAwake, lastUserText, oneShot, systemText, withHistory } from "./codex.js"
import { secondOpinionHint } from "./bootstrap.js"

export const CLAUDE_PROVIDER_ID = "claude-cli"
const SESSION_HEADER = "x-opencode-session-id"
const DEFAULT_IDLE_MS = Number(process.env.OPENCODE_CLAUDE_IDLE_MS) || 30 * 60 * 1000

// opencode session id -> claude session id, shared by every model instance in this process.
const sharedSessions = new Map()
// opencode session id -> live persistent ClaudeProcess.
const sharedProcesses = new Map()

process.once("exit", () => {
  for (const proc of sharedProcesses.values()) proc.kill()
  sharedProcesses.clear()
})

export class ClaudeLanguageModel {
  specificationVersion = "v3"
  provider = CLAUDE_PROVIDER_ID
  supportedUrls = {}

  constructor(modelId, config = {}) {
    this.modelId = modelId
    this.config = config
  }

  async doGenerate() {
    throw new Error("Claude CLI models only support streaming")
  }

  async doStream(options) {
    const {
      claudePath = "claude",
      cwd = process.cwd(),
      env = process.env,
      sessions = sharedSessions,
      processes = sharedProcesses,
      approve,
      idleTimeoutMs = DEFAULT_IDLE_MS,
      secondOpinionSkill,
    } = this.config
    const autoApprove = this.config.autoApprove ?? true
    const primary = options.toolChoice?.type !== "none" && (options.tools ?? []).length > 0
    const session = options.headers?.[SESSION_HEADER]
    const persistent = primary && Boolean(session)
    const effort = options.providerOptions?.[CLAUDE_PROVIDER_ID]?.effort

    // If OpenCode compacted or reverted this session, discard the old full CLI process/session and start fresh
    // with the compacted summary in `withHistory(options.prompt)`.
    if (primary && detectReset(sessions, session, options.prompt)) {
      processes.get(session)?.close()
      processes.delete(session)
      sessions.delete(session)
    }

    // Reuse the live persistent process for this session if model/effort/config still match.
    let proc = persistent ? processes.get(session) : undefined
    if (proc && (proc.closed || proc.modelId !== this.modelId || proc.effort !== effort || proc.claudePath !== claudePath || proc.cwd !== cwd || proc.autoApprove !== autoApprove)) {
      proc.close()
      processes.delete(session)
      proc = undefined
    }

    const resume = !proc && primary && session ? sessions.get(session) : undefined
    const text = proc || resume ? lastUserText(options.prompt) : primary ? withHistory(options.prompt) : oneShot(options.prompt)

    if (!proc) {
      const args = [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        "--model",
        this.modelId,
      ]
      args.push("--permission-mode", "default")
      // `stdio` sends each permission prompt to this host as a control_request; titles never prompt anyone.
      args.push(...(primary ? ["--permission-prompt-tool", "stdio"] : ["--permission-prompts", "none"]))
      if (!primary) args.push("--no-session-persistence")
      if (resume) args.push("--resume", resume)
      const system = primary && !resume ? agentSystemPrompt(options.prompt) : ""
      const hint = primary && !resume ? secondOpinionHint(secondOpinionSkill, "claude", { env, system }) : ""
      const combinedSystem = [system, hint].filter(Boolean).join("\n\n")
      if (combinedSystem) args.push("--append-system-prompt", combinedSystem)
      if (typeof effort === "string") args.push("--effort", effort)

      proc = createClaudeProcess({
        claudePath,
        args,
        cwd,
        env,
        modelId: this.modelId,
        effort,
        autoApprove,
        approve,
        session,
        primary,
        sessions,
        processes,
        persistent,
        idleTimeoutMs,
      })
      if (persistent) processes.set(session, proc)
    } else {
      proc.approve = approve
    }

    const currentProc = proc
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        currentProc.startTurn({ text, controller, abortSignal: options.abortSignal })
      },
      cancel() {
        currentProc.abortTurn()
      },
    })
    return { stream }
  }
}

function createClaudeProcess({
  claudePath,
  args,
  cwd,
  env,
  modelId,
  effort,
  autoApprove,
  approve,
  session,
  primary,
  sessions,
  processes,
  persistent,
  idleTimeoutMs,
}) {
  const child = spawn(claudePath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  let spawnError
  let idleTimer = null

  const proc = {
    child,
    claudePath,
    cwd,
    modelId,
    effort,
    autoApprove,
    approve,
    closed: false,
    turn: null,
    idleLog: [],

    send(message) {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n")
    },

    armIdle() {
      clearTimeout(idleTimer)
      if (!persistent || proc.closed || !idleTimeoutMs || idleTimeoutMs <= 0) return
      idleTimer = setTimeout(() => proc.close(), idleTimeoutMs)
      idleTimer.unref()
    },

    close() {
      if (proc.closed) return
      proc.closed = true
      clearTimeout(idleTimer)
      if (persistent && processes.get(session) === proc) processes.delete(session)
      if (child.stdin.writable) child.stdin.end()
      const killer = setTimeout(() => child.kill("SIGTERM"), 2000)
      killer.unref()
      child.once("close", () => clearTimeout(killer))
    },

    kill() {
      proc.closed = true
      clearTimeout(idleTimer)
      if (persistent && processes.get(session) === proc) processes.delete(session)
      try {
        child.kill("SIGTERM")
      } catch {}
    },

    abortTurn() {
      const turn = proc.turn
      if (!turn) return
      proc.turn = null
      turn.releaseAwake()
      // Tear down the process so an aborted turn stops immediately; `sessions` keeps the claude session id for `--resume`.
      proc.kill()
    },

    startTurn({ text, controller, abortSignal }) {
      clearTimeout(idleTimer)
      const messageId = randomUUID()
      const releaseAwake = primary ? keepAwake(child) : () => {}
      const open = new Map() // content block index -> { id, type }
      const turn = {
        messageId,
        acked: false,
        sawText: false,
        sawAnyContent: false,
        done: false,
        open,
        controller,
        releaseAwake,
        finish(part) {
          if (turn.done) return
          turn.done = true
          if (proc.turn === turn) proc.turn = null
          turn.releaseAwake()
          try {
            controller.enqueue(part)
            controller.close()
          } catch {}
          if (persistent && !proc.closed) proc.armIdle()
          else proc.close()
        },
        fail(message) {
          turn.finish({ type: "error", error: new Error(message) })
        },
      }
      proc.turn = turn
      if (proc.idleLog.length > 0) {
        const summary = "Background activity since last turn:\n" + proc.idleLog.join("\n")
        proc.idleLog = []
        const id = `bg-${messageId}`
        controller.enqueue({ type: "reasoning-start", id })
        controller.enqueue({ type: "reasoning-delta", id, delta: summary })
        controller.enqueue({ type: "reasoning-end", id })
      }
      abortSignal?.addEventListener("abort", () => proc.abortTurn(), { once: true })
      proc.send({ type: "user", uuid: messageId, message: { role: "user", content: [{ type: "text", text }] } })
    },
  }

  const handle = (message) => {
    if (message.session_id && primary && session) sessions.set(session, message.session_id)

    if (message.type === "control_request" && message.request?.subtype === "can_use_tool") {
      const { tool_name: tool, input = {} } = message.request
      decide(tool, input, { autoApprove: proc.autoApprove, approve: proc.approve, session }).then((allowed) =>
        proc.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: allowed ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Denied by opencode" },
          },
        }),
      )
      return
    }

    const turn = proc.turn
    const recordIdle = (line) => {
      if (!line) return
      proc.idleLog.push(line)
      if (proc.idleLog.length > 50) proc.idleLog.shift()
      proc.armIdle()
    }

    if (!turn || turn.done) {
      if (message.type === "system") return recordIdle(describeTaskEvent(message))
      if (message.type === "assistant") {
        const prefix = message.parent_tool_use_id ? "[subagent] " : ""
        for (const block of message.message?.content ?? []) {
          if (block.type === "tool_use") recordIdle(prefix + describeTool(block))
          else if (block.type === "text" && block.text?.trim()) recordIdle(prefix + block.text.trim())
        }
      }
      return
    }

    if (message.type === "system") {
      const note = describeTaskEvent(message)
      if (note) {
        const id = `sys-${message.uuid ?? randomUUID()}`
        turn.sawAnyContent = true
        turn.controller.enqueue({ type: "reasoning-start", id })
        turn.controller.enqueue({ type: "reasoning-delta", id, delta: note })
        turn.controller.enqueue({ type: "reasoning-end", id })
      }
      return
    }

    if (message.type === "user" && message.uuid === turn.messageId) {
      turn.acked = true
      return
    }
    if (message.type === "stream_event") {
      const emitted = streamEvent(message.event, message.uuid, turn.open, turn.controller)
      if (emitted === "text") {
        turn.sawText = true
        turn.sawAnyContent = true
      } else if (emitted === "thinking") {
        turn.sawAnyContent = true
      }
      return
    }
    if (message.type === "assistant") {
      // Tool calls are run by claude itself; show them as notes.
      const prefix = message.parent_tool_use_id ? "[subagent] " : ""
      for (const block of message.message?.content ?? []) {
        if (block.type !== "tool_use") continue
        turn.sawAnyContent = true
        turn.controller.enqueue({ type: "reasoning-start", id: block.id })
        turn.controller.enqueue({ type: "reasoning-delta", id: block.id, delta: prefix + describeTool(block) })
        turn.controller.enqueue({ type: "reasoning-end", id: block.id })
      }
    }
    if (message.type === "result") {
      if (message.is_error) return turn.fail(message.result || `Claude turn ${message.subtype ?? "failed"}`)
      // Ignore any drained background `<task-notification>` result that arrives before our user message is replayed.
      if (!turn.acked && !turn.sawAnyContent) return
      if (!turn.sawText && typeof message.result === "string" && message.result.length > 0) {
        const id = `result-${turn.messageId}`
        turn.controller.enqueue({ type: "text-start", id })
        turn.controller.enqueue({ type: "text-delta", id, delta: message.result })
        turn.controller.enqueue({ type: "text-end", id })
        turn.sawText = true
        turn.sawAnyContent = true
      }
      const part = finishPart(message.usage, message.subtype)
      if (!turn.sawAnyContent && (part.usage.inputTokens.total ?? 0) === 0 && (part.usage.outputTokens.total ?? 0) === 0) {
        return turn.fail("Claude returned an empty response with 0 tokens")
      }
      turn.finish(part)
    }
  }

  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      handle(JSON.parse(line))
    } catch {}
  })
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)))
  child.stdin.on("error", () => {})
  child.on("error", (error) => (spawnError = error))
  child.on("close", (code) => {
    proc.closed = true
    clearTimeout(idleTimer)
    if (persistent && processes.get(session) === proc) processes.delete(session)
    if (proc.turn) {
      const message = spawnError
        ? `Could not run ${claudePath}: ${spawnError.message}`
        : stderr.trim() || `claude exited with code ${code} before the turn finished`
      proc.turn.fail(message)
    }
  })

  return proc
}

// Strip OpenCode's own runtime sections (`# Your Model`, `# Code Mode`, etc.) so Claude keeps its own toolset
// while still receiving a custom agent's instructions from ~/.config/opencode/agents/*.md.
function agentSystemPrompt(prompt) {
  const raw = systemText(prompt)
  if (!raw) return ""
  const cut = raw.search(/\n# (?:Your Model|Code Mode)\b/)
  return (cut === -1 ? raw : raw.slice(0, cut)).trim()
}

// Answers one of Claude's permission prompts: everything is approved automatically, otherwise a person is asked
// through opencode, and without a way to ask the request is denied.
async function decide(tool, input, { autoApprove, approve, session }) {
  if (autoApprove) return true
  if (!approve || !session) return false
  try {
    await approve({ sessionID: session, action: "claude.tool", resources: [tool], save: [tool], metadata: { tool, input } })
    return true
  } catch {
    return false
  }
}

function streamEvent(event, uuid, open, controller) {
  if (event.type === "content_block_start") {
    const type = event.content_block?.type
    if (type !== "text" && type !== "thinking") return
    const id = `${uuid}-${event.index}`
    open.set(event.index, { id, type })
    controller.enqueue({ type: type === "text" ? "text-start" : "reasoning-start", id })
  } else if (event.type === "content_block_delta") {
    const block = open.get(event.index)
    if (!block) return
    const delta = block.type === "text" ? event.delta?.text : event.delta?.thinking
    if (delta) {
      controller.enqueue({ type: block.type === "text" ? "text-delta" : "reasoning-delta", id: block.id, delta })
      return block.type
    }
  } else if (event.type === "content_block_stop") {
    const block = open.get(event.index)
    if (!block) return
    open.delete(event.index)
    controller.enqueue({ type: block.type === "text" ? "text-end" : "reasoning-end", id: block.id })
  }
}

function describeTool(block) {
  const input = block.input ?? {}
  if (block.name === "Task" || block.name === "Agent") {
    const who = input.subagent_type || input.name || "subagent"
    const what = input.description || ""
    const bg = input.run_in_background ? " (background)" : ""
    return `Subagent [${who}]${bg}${what ? `: ${what}` : ""}`
  }
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? ""
  return `${block.name}${detail ? `: ${detail}` : ""}`
}

function describeTaskEvent(message) {
  switch (message.subtype) {
    case "task_started": {
      const what = message.description ?? message.task_type ?? message.task_id ?? ""
      return `Subagent started${what ? `: ${what}` : ""}`
    }
    case "task_progress": {
      const what = message.summary ?? message.description ?? message.last_tool_name ?? ""
      return `Subagent progress${what ? `: ${what}` : ""}`
    }
    case "task_notification": {
      const status = message.status ?? "finished"
      const what = message.summary ?? message.description ?? message.task_id ?? ""
      return `Subagent ${status}${what ? `: ${what}` : ""}`
    }
    default:
      return undefined
  }
}

// Claude's top-level `result.usage` sums tokens across every tool-call iteration in a turn, which makes opencode
// think the context window is full and trigger premature compaction. Use the last iteration's counts instead.
function finishPart(usage = {}, status) {
  const last = Array.isArray(usage.iterations) && usage.iterations.length ? usage.iterations.at(-1) : usage
  const cached = last.cache_read_input_tokens ?? 0
  const written = last.cache_creation_input_tokens ?? 0
  const noCache = last.input_tokens ?? 0
  const output = last.output_tokens ?? usage.output_tokens ?? 0
  const reasoning = last.output_tokens_details?.thinking_tokens ?? usage.output_tokens_details?.thinking_tokens ?? 0
  return {
    type: "finish",
    finishReason: { unified: "stop", raw: status },
    usage: {
      inputTokens: { total: noCache + cached + written, noCache, cacheRead: cached, cacheWrite: written },
      outputTokens: { total: output, reasoning, text: Math.max(0, output - reasoning) },
    },
  }
}

// The fallback used if opencode's generic package loader builds the SDK; the plugin replaces it with a bound one.
export function createClaudeCli(options = {}) {
  return { languageModel: (modelId) => new ClaudeLanguageModel(modelId, { claudePath: options.claudePath }) }
}
