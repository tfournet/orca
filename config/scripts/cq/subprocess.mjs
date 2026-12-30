import { spawnSync } from 'node:child_process'

export function runSubprocess(command, args, options) {
  const { label, timeoutMs, ignoreErrorCodes = [], ...spawnOptions } = options
  const result = spawnSync(command, args, {
    ...spawnOptions,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    windowsHide: true
  })
  if (result.error && !ignoreErrorCodes.includes(result.error.code)) {
    const reason =
      result.error.code === 'ETIMEDOUT'
        ? `timed out after ${timeoutMs} ms`
        : `failed to start: ${result.error.message}`
    throw new Error(`${label} ${reason}.`)
  }
  return result
}
