#!/usr/bin/env node
// Stands in for the codex CLI: records how it was called, then replays canned JSONL.
import { appendFileSync, readFileSync } from "node:fs"

let stdin = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => (stdin += chunk))
process.stdin.on("end", () => {
  appendFileSync(
    process.env.FAKE_CODEX_LOG,
    JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin }) + "\n",
  )
  process.stdout.write(readFileSync(process.env.FAKE_CODEX_OUT, "utf8"))
  process.exitCode = Number(process.env.FAKE_CODEX_EXIT ?? 0)
})
