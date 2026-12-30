import { writeFileSync } from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'

const metaDir = process.env.CQ_V8_META_DIR
const repoRoot = process.env.CQ_V8_REPO_ROOT

if (metaDir) {
  const scripts = {}
  const origRunInThisContext = vm.runInThisContext

  vm.runInThisContext = function wrappedRunInThisContext(code, options) {
    const filename = typeof options === 'string' ? options : options?.filename
    if (filename && (!repoRoot || filename.startsWith(repoRoot))) {
      const startOffset =
        typeof options === 'object' && options !== null && options.columnOffset < 0
          ? -options.columnOffset
          : 0
      scripts[filename] = { code, startOffset }
    }
    return origRunInThisContext.apply(this, arguments)
  }
  Module.syncBuiltinESMExports()

  let flushed = false
  const flush = () => {
    if (flushed) {
      return
    }
    flushed = true
    try {
      v8.takeCoverage()
      if (Object.keys(scripts).length > 0) {
        writeFileSync(path.join(metaDir, `meta-${process.pid}.json`), JSON.stringify(scripts))
      }
    } catch {
      // Best-effort flush on worker shutdown.
    }
  }

  if (process.send) {
    process.on('SIGTERM', () => {
      flush()
      process.exit(0)
    })
  }
  process.on('exit', flush)
}
