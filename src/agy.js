// An AI SDK v3 language model that hands each turn to the local Antigravity CLI (`agy`).
// Antigravity runs its own tools; with `autoApprove` (the default) it passes `--dangerously-skip-permissions`
// so nothing is held up waiting for a person.
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { detectReset, keepAwake, lastUserText, oneShot, systemText, withHistory } from "./codex.js"
import { secondOpinionHint } from "./bootstrap.js"

export const AGY_PROVIDER_ID = "agy-cli"
const SESSION_HEADER = "x-opencode-session-id"

// opencode session id -> agy conversation id, shared by every model instance in this process.
const sharedSessions = new Map()

export function defaultAgyPath() {
  return process.env.AGY_PATH ?? "agy"
}

export class AgyLanguageModel {
  specificationVersion = "v3"
  provider = AGY_PROVIDER_ID
  supportedUrls = {}

  constructor(modelId, config = {}) {
    this.modelId = modelId
    this.config = config
  }

  async doGenerate() {
    throw new Error("Antigravity CLI models only support streaming")
  }

  async doStream(options) {
    const { agyPath = defaultAgyPath(), cwd = process.cwd(), env = process.env, sessions = sharedSessions, secondOpinionSkill } = this.config
    const autoApprove = this.config.autoApprove ?? true
    const primary = options.toolChoice?.type !== "none" && (options.tools ?? []).length > 0
    const session = options.headers?.[SESSION_HEADER]
    if (primary && detectReset(sessions, session, options.prompt)) sessions.delete(session)
    const resume = primary && session ? sessions.get(session) : undefined
    const effort = options.providerOptions?.[AGY_PROVIDER_ID]?.effort
    const hint = primary && !resume ? secondOpinionHint(secondOpinionSkill, "agy", { env, system: systemText(options.prompt) }) : ""
    const rawText = resume ? lastUserText(options.prompt) : primary ? withHistory(options.prompt) : oneShot(options.prompt)
    const text = hint ? `${hint}\n\n${rawText}` : rawText

    const args = ["--output-format", "stream-json", "--input-format", "stream-json", "--model", this.modelId]
    if (primary && autoApprove) args.push("--dangerously-skip-permissions")
    if (!primary) args.push("--disable-slash-commands")
    if (resume) args.push("--conversation", resume)
    if (typeof effort === "string") args.push("--effort", effort)

    let child
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        child = spawn(agyPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
        if (primary) keepAwake(child)
        options.abortSignal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true })

        let done = false
        let stderr = ""
        let spawnError
        let lastUsage
        const openText = new Map() // step_index -> id
        const closeText = (index) => {
          const id = openText.get(index)
          if (!id) return
          openText.delete(index)
          controller.enqueue({ type: "text-end", id })
        }
        const closeAllText = () => {
          for (const index of [...openText.keys()]) closeText(index)
        }
        const end = (part) => {
          if (done) return
          done = true
          closeAllText()
          controller.enqueue(part)
          controller.close()
          child.kill("SIGTERM")
        }
        const fail = (message) => end({ type: "error", error: new Error(message) })

        const handle = (message) => {
          const convId = message.conversation_id ?? message.step_update?.conversation_id ?? message.result?.conversation_id
          if (convId && primary && session) sessions.set(session, convId)

          if (message.event === "step_update") {
            const step = message.step_update ?? {}
            if (step.step_type === "agent_response") {
              if (step.usage) lastUsage = step.usage
              if (step.text_delta) {
                let id = openText.get(step.step_index)
                if (!id) {
                  id = `t-${step.step_index}`
                  openText.set(step.step_index, id)
                  controller.enqueue({ type: "text-start", id })
                }
                controller.enqueue({ type: "text-delta", id, delta: step.text_delta })
              }
              if (step.state === "DONE") closeText(step.step_index)
              return
            }
            if (step.step_type === "tool" && step.state === "DONE") {
              const note = describeTool(step)
              if (!note) return
              const id = `tool-${step.step_index}`
              controller.enqueue({ type: "reasoning-start", id })
              controller.enqueue({ type: "reasoning-delta", id, delta: note })
              controller.enqueue({ type: "reasoning-end", id })
            }
            return
          }

          if (message.event === "result") {
            const res = message.result ?? {}
            if (res.status && res.status !== "SUCCESS") {
              fail(res.error || `Antigravity turn ${res.status}`)
            } else {
              end(finishPart(lastUsage ?? res.usage, res.status ?? "SUCCESS"))
            }
          }
        }

        createInterface({ input: child.stdout }).on("line", (line) => {
          if (done) return
          try {
            handle(JSON.parse(line))
          } catch {}
        })
        child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)))
        child.stdin.on("error", () => {})
        child.on("error", (error) => (spawnError = error))
        child.on("close", (code) => {
          if (spawnError) return fail(`Could not run ${agyPath}: ${spawnError.message}`)
          fail(stderr.trim() || `agy exited with code ${code} before the turn finished`)
        })
        child.stdin.end(JSON.stringify({ event: "user", message: { content: text } }) + "\n")
      },
      cancel() {
        child?.kill("SIGTERM")
      },
    })
    return { stream }
  }
}

function describeTool(step) {
  const name = step.tool_name ?? step.tool_info?.name
  if (!name) return undefined
  const params = step.tool_info?.parameters ?? {}
  const detail =
    params.CommandLine ?? params.Path ?? params.TargetFile ?? params.AbsolutePath ?? params.Query ?? params.Url ?? ""
  return `${name}${detail ? `: ${detail}` : ""}`
}

// `result.usage` sums tokens across every step in a turn; `lastUsage` carries the final `agent_response` step so
// opencode sees the actual context size. `input_tokens` and `cache_read_tokens` are reported separately by `agy`.
function finishPart(usage = {}, status) {
  const noCache = usage.input_tokens ?? 0
  const cached = usage.cache_read_tokens ?? 0
  const output = usage.output_tokens ?? 0
  const reasoning = usage.thinking_tokens ?? 0
  return {
    type: "finish",
    finishReason: { unified: "stop", raw: status },
    usage: {
      inputTokens: {
        total: noCache + cached,
        noCache,
        cacheRead: cached,
        cacheWrite: 0,
      },
      outputTokens: { total: output, reasoning, text: Math.max(0, output - reasoning) },
    },
  }
}

export function createAgyCli(options = {}) {
  return { languageModel: (modelId) => new AgyLanguageModel(modelId, { agyPath: options.agyPath }) }
}
