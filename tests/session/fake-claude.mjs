import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
import gold from "../../fixtures/claude-stream.json" with { type: "json" }

const { TRACE, SCENARIO } = process.env
const invalid = gold.permission.invalid.find(item => item.name === SCENARIO)
const args = process.argv.slice(2)
for (const [index, flag] of gold.requiredArgs.entries()) {
  if (!flag.startsWith("-")) continue
  assert.equal(args.filter(arg => arg === flag).length, 1)
  const value = gold.requiredArgs[index + 1]
  if (value && !value.startsWith("-")) assert.equal(args[args.indexOf(flag) + 1], value)
}

const send = frame => process.stdout.write(JSON.stringify(frame) + "\r\n")
let submitted = false
let interrupted = false
let denied = false
let replacement = false
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(TRACE, line + "\n")
  const frame = JSON.parse(line)
  if (!submitted) {
    submitted = true
    assert.deepEqual(frame, gold.submit)
    if (SCENARIO === "mismatch") {
      send(gold.resume.wrongInit)
      continue
    }
    send(gold.init)
    const failure = gold.postSubmissionFailures.find(item => item.name === SCENARIO)
    if (failure) {
      if (failure.exitCode) process.exit(failure.exitCode)
      if (failure.line) process.stdout.write(failure.line + "\n")
      if (failure.frame) send(failure.frame)
    } else if (invalid) {
      send(invalid.frame)
    } else if (SCENARIO === "steer" || SCENARIO === "interrupt-exit" || SCENARIO === "interrupt-eof") {
      send(gold.steer.before)
    } else if (["permission", "pending", "withdraw", "terminal-race"].includes(SCENARIO)) {
      send(gold.permission.receive)
      if (SCENARIO === "terminal-race") gold.stream.receive.forEach(send)
      if (SCENARIO === "withdraw") {
        send(gold.permission.withdraw)
        send(gold.steer.before)
      }
    } else gold.stream.receive.forEach(send)
  } else if (frame.type === "user") {
    if (SCENARIO === "terminal-race") {
      replacement = true
      send(gold.permission.receive)
    } else if (SCENARIO === "steer" || SCENARIO === "withdraw") gold.steer.after.forEach(send)
    else gold.stream.receive.forEach(send)
  } else if (frame.type === "control_response") {
    if (SCENARIO === "permission" || invalid || replacement) gold.stream.receive.forEach(send)
    if (SCENARIO === "pending") {
      const expected = gold.interrupt.pendingPermission
      denied = frame.response.request_id === expected.requestId && frame.response.response.behavior === expected.expectedBehavior
    }
  } else if (frame.type === "control_request") {
    assert.equal(frame.request.subtype, "interrupt")
    interrupted = true
    send({ ...gold.interrupt.ack, response: { ...gold.interrupt.ack.response, request_id: frame.request_id } })
    if (SCENARIO === "interrupt-eof") send(gold.interrupt.result)
    if (SCENARIO === "interrupt-exit") {
      // A trailing tool can keep both output pipes alive after the leader exits.
      if (process.platform !== "win32") {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: ["ignore", "inherit", "inherit"] })
        appendFileSync(TRACE + ".pid", String(child.pid))
      }
      process.exit(gold.interrupt.exitCode)
    }
  } else assert.fail("Unexpected frame")
  if (interrupted && denied) {
    send(gold.interrupt.result)
    interrupted = denied = false
  }
}
if (SCENARIO === "interrupt-eof" && interrupted) process.exitCode = gold.interrupt.exitCode
