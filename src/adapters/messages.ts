import { isObject } from "../core/errors.js"
import { firstString } from "./output.js"
import type { CliEventSink } from "./types.js"

/** Claude-compatible stream records, including Cursor and agy message blocks. */
export function readMessage(record: Record<string, unknown>, sink: CliEventSink): boolean {
  if (record.type === "stream_event" && isObject(record.event)) {
    const { type, delta } = record.event
    if (type === "content_block_delta" && isObject(delta) && typeof delta.text === "string") sink.delta(delta.text)
    return true
  }
  if ((record.type !== "assistant" && record.type !== "user") || !isObject(record.message)) return false
  const { content, id } = record.message
  const assistant = record.type === "assistant"
  if (assistant && typeof content === "string") sink.message(content, firstString(id))
  if (!Array.isArray(content)) return true
  const text: string[] = []
  for (const block of content) {
    if (!isObject(block)) continue
    if (assistant && block.type === "text" && typeof block.text === "string") text.push(block.text)
    if (assistant && block.type === "tool_use") {
      sink.tool(firstString(block.id) ?? "", firstString(block.name) ?? "", "started")
    }
    if (block.type === "tool_result") {
      sink.tool(firstString(block.tool_use_id) ?? "", firstString(block.name) ?? "", block.is_error ? "failed" : "completed")
    }
  }
  if (text.length) sink.message(text.join("\n"), firstString(id))
  return true
}
