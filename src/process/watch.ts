import { readFileSync, watch, type FSWatcher } from "node:fs"
import { basename, dirname, resolve } from "node:path"

export interface WatchStateOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/** Resolve true on a matching snapshot, false at the deadline. A missing file is passed as undefined. */
export async function watchStateFile(
  path: string,
  matches: (contents: string | undefined) => boolean,
  { timeoutMs = 30_000, signal }: WatchStateOptions = {},
): Promise<boolean> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fffffff) throw new RangeError("Invalid timeoutMs")
  signal?.throwIfAborted()
  const file = resolve(path)
  const name = basename(file)

  return new Promise((fulfill, reject) => {
    let watcher: FSWatcher | undefined
    let fileWatcher: FSWatcher | undefined
    let directoryMode = false
    let settled = false
    // A single final read also covers unavailable watchers and dropped notifications.
    const deadline = setTimeout(() => refresh(true), timeoutMs)

    function closeWatcher() {
      watcher?.close()
      watcher = undefined
      directoryMode = false
    }

    function closeFileWatcher() {
      fileWatcher?.close()
      fileWatcher = undefined
    }

    function cleanup() {
      settled = true
      clearTimeout(deadline)
      closeWatcher()
      closeFileWatcher()
      signal?.removeEventListener("abort", abort)
    }

    function abort() {
      cleanup()
      reject(signal?.reason)
    }

    // On macOS, fs.watch(dir) uses async FSEvents which can lag or coalesce under load,
    // whereas fs.watch(file) uses synchronous kqueue EVFILT_VNODE and reports atomic renames promptly.
    function armDarwinFileWatcher() {
      if (process.platform !== "darwin" || settled || !directoryMode || fileWatcher) return
      try {
        const current = watch(file, (event) => {
          if (current !== fileWatcher) return
          if (event === "rename") closeFileWatcher()
          refresh()
        })
        fileWatcher = current
        current.on("error", () => {
          if (current !== fileWatcher) return
          closeFileWatcher()
          refresh()
        })
      } catch {
        // File vanished or cannot be watched directly; keep the directory watcher active.
      }
    }

    function refresh(final = false) {
      if (settled) return
      try {
        let contents: string | undefined
        try {
          contents = readFileSync(file, "utf8")
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
        const ready = matches(contents)
        if (ready || final) {
          cleanup()
          fulfill(ready)
          return
        }
        if (contents !== undefined) armDarwinFileWatcher()
      } catch (error) {
        cleanup()
        reject(error)
      }
    }

    function arm(directory: boolean) {
      if (settled) return
      closeWatcher()
      if (!directory) closeFileWatcher()
      try {
        const current = watch(directory ? dirname(file) : file, (event, changed) => {
          if (current !== watcher) return
          if (!directory && event === "rename") arm(false)
          if (!directory || changed === null || changed === name) refresh()
        })
        watcher = current
        directoryMode = directory
        current.on("error", () => {
          if (current !== watcher) return
          // Some hosts deny directory events but still support native file notifications.
          if (directory) arm(false)
          else closeWatcher()
          refresh()
        })
      } catch {
        if (directory) arm(false)
      }
    }

    signal?.addEventListener("abort", abort, { once: true })
    // Arm the directory before reading so a concurrent atomic rename cannot strand the waiter.
    arm(true)
    refresh()
  })
}
