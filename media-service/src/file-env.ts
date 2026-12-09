import { readFileSync } from 'node:fs'

// Secrets as files: `NAME_FILE=/run/secrets/x` sets `NAME` to the file's content (the Docker
// official images' convention). The production stack uses it so no secret value sits in the
// container environment. Errors name the variable and the path, never the value.

const SUFFIX = '_FILE'

export class FileEnvError extends Error {}

export function applyFileEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env }
  for (const key of Object.keys(env).sort()) {
    if (!key.endsWith(SUFFIX) || key.length === SUFFIX.length) continue
    const path = env[key]
    if (!path) continue
    const name = key.slice(0, -SUFFIX.length)
    if (env[name]) throw new FileEnvError(`both ${name} and ${key} are set; use one`)
    let value: string
    try {
      value = readFileSync(path, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'error'
      throw new FileEnvError(`${key}: cannot read ${path} (${code})`)
    }
    out[name] = value.replace(/\r?\n$/, '')
  }
  return out
}
