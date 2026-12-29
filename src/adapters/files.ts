import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export class InvocationFiles {
  private directory?: string

  writeJson = (name: "schema" | "mcp", value: unknown): string => {
    this.directory ??= mkdtempSync(join(tmpdir(), "exogent-"))
    const path = join(this.directory, name + ".json")
    writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: "wx" })
    return path
  }

  dispose(): void {
    if (this.directory) rmSync(this.directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
