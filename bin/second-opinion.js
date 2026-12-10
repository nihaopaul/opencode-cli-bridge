#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { formatReport, runSecondOpinion } from "../src/second-opinion.js"

const args = process.argv.slice(2)
let author
let cwd = process.cwd()
let timeoutMs = 300_000
let promptFile
const rest = []

for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === "--author" || arg === "-a") author = args[++i]
  else if (arg === "--cwd" || arg === "-C") cwd = args[++i]
  else if (arg === "--timeout" || arg === "-t") timeoutMs = Number(args[++i]) * 1000
  else if (arg === "--prompt-file" || arg === "-f") promptFile = args[++i]
  else if (arg === "--help" || arg === "-h") {
    console.log(
      "Usage: opencode-second-opinion [--author codex|claude|agy] [--cwd <dir>] [--timeout <sec>] [--prompt-file <path>] <prompt>",
    )
    process.exit(0)
  } else {
    rest.push(arg)
  }
}

const prompt = promptFile ? readFileSync(promptFile, "utf8") : rest.join(" ").trim()
if (!prompt) {
  console.error("Error: provide a review prompt as arguments or via --prompt-file <path>.")
  process.exit(2)
}

const report = await runSecondOpinion({ author, cwd, prompt, timeoutMs })
console.log(formatReport(report))

const succeeded = report.results.filter((r) => r.status === "ok").length
if (succeeded === 0) process.exit(1)
