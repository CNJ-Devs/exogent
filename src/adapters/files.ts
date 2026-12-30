import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { directoryPath } from "../isolation/directories.js"

export class InvocationFiles {
  private directory?: string

  constructor(private readonly profileDir?: string) {}

  writeJson = (name: "schema" | "mcp", value: unknown): string => {
    const root = this.profileDir ? join(this.profileDir, "tmp") : tmpdir()
    this.directory ??= mkdtempSync(join(root, "exogent-"))
    const path = join(this.directory, name + ".json")
    writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: "wx" })
    return path
  }

  dispose(): void {
    if (!this.directory) return
    // The child may have moved tmp or replaced a parent while the invocation was running.
    if (this.profileDir && !directoryPath(this.directory)) return
    rmSync(this.directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
