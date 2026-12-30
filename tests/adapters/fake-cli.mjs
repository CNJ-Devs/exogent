import { spawn } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { dirname } from "node:path"

const args = process.argv.slice(2)
const emit = row => process.stdout.write(JSON.stringify(row) + "\n")
const { SCENARIO, PROBES, STDOUT, STDERR, EXIT_CODE } = process.env
const file = path => ({
  path,
  content: JSON.parse(readFileSync(path, "utf8")),
  mode: statSync(path).mode & 0o777,
  directoryMode: statSync(dirname(path)).mode & 0o777,
})

if (PROBES) {
  const probe = JSON.parse(PROBES)[args.join(" ")]
  if (!probe) process.exit(72)
  process.stdout.write(probe.stdout ?? "")
  process.stderr.write(probe.stderr ?? "")
  process.exitCode = probe.code ?? 0
} else if (SCENARIO === "echo") {
  let stdin = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) stdin += chunk
  const files = args.filter(arg => /[/\\](schema|mcp)\.json$/.test(arg)).map(file)
  emit({ result: { args, stdin, cwd: process.cwd(), marker: process.env.MARKER, files } })
} else if (SCENARIO === "tree") {
  const script = `
    process.on("SIGTERM", () => {})
    process.stdout.write(JSON.stringify({type:"progress", message:String(process.pid)}) + "\\n")
    setTimeout(() => process.exit(81), 10000)
  `
  spawn(process.execPath, ["-e", script], { stdio: ["ignore", "inherit", "inherit"] })
} else if (SCENARIO === "hang") {
  emit({ type: "thread.started", thread_id: "live-thread" })
  emit({ type: "output_delta", delta: "live" })
  process.on("SIGTERM", () => {
    emit({ type: "turn.completed" })
    process.exit(0)
  })
  setTimeout(() => process.exit(82), 10000)
} else if (SCENARIO === "split") {
  const data = Buffer.from(STDOUT)
  const split = data.indexOf("🌍") + 1
  process.stdout.write(data.subarray(0, split))
  setTimeout(() => process.stdout.write(data.subarray(split)), 5)
} else {
  // Some tests need the CLI to accept the entire prompt before reporting its native ID.
  if (SCENARIO === "identify") for await (const chunk of process.stdin) void chunk
  process.stdout.write(STDOUT ?? "")
  process.stderr.write(STDERR ?? "")
  process.exitCode = Number(EXIT_CODE ?? 0)
}
