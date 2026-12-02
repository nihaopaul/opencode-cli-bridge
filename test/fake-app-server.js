#!/usr/bin/env node
// Stands in for `codex app-server`: answers the client's JSON-RPC calls, then replays a scripted turn.
// FAKE_LOG receives everything the client sends (plus argv/cwd); FAKE_SCRIPT holds { thread, steps, exit }.
import { appendFileSync, readFileSync } from "node:fs"
import { createInterface } from "node:readline"

const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n")
const script = JSON.parse(readFileSync(process.env.FAKE_SCRIPT, "utf8"))
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
const waiting = new Map()
let serverId = 100

log({ argv: process.argv.slice(2), cwd: process.cwd() })

async function runTurn() {
  for (const step of script.steps) {
    if (step.notify) send(step.notify)
    if (step.request) {
      const id = serverId++
      const reply = new Promise((resolve) => waiting.set(id, resolve))
      send({ id, ...step.request })
      await reply
    }
  }
  if (script.exit !== undefined) process.exit(script.exit)
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line)
  log(msg)
  if (msg.method === undefined) return waiting.get(msg.id)?.(msg)
  if (msg.id === undefined) return
  switch (msg.method) {
    case "initialize":
      return send({ id: msg.id, result: { userAgent: "fake" } })
    case "thread/start":
    case "thread/resume":
      send({ id: msg.id, result: { thread: { id: script.thread } } })
      return send({ method: "thread/started", params: { thread: { id: script.thread } } })
    case "turn/start":
      send({ id: msg.id, result: { turn: { id: "turn_1", status: "inProgress" } } })
      return void runTurn()
    default:
      return send({ id: msg.id, error: { code: -32601, message: `unexpected ${msg.method}` } })
  }
})
