import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyFileEnv, FileEnvError } from '../src/file-env.js'

const dir = mkdtempSync(path.join(tmpdir(), 'file-env-'))
const secret = (name: string, content: string) => {
  const file = path.join(dir, name)
  writeFileSync(file, content)
  return file
}

describe('applyFileEnv', () => {
  it('sets NAME from the file named by NAME_FILE, without the trailing newline', () => {
    const env = applyFileEnv({ DATABASE_URL_FILE: secret('db', 'postgresql://u:p@db/x\n') })
    expect(env.DATABASE_URL).toBe('postgresql://u:p@db/x')
  })

  it('leaves the input untouched', () => {
    const input = { S3_SECRET_KEY_FILE: secret('s3', 'abc') }
    applyFileEnv(input)
    expect(input).not.toHaveProperty('S3_SECRET_KEY')
  })

  it('refuses both forms at once', () => {
    expect(() => applyFileEnv({ TOKEN: 'inline', TOKEN_FILE: secret('t', 'x') })).toThrow(/both TOKEN and TOKEN_FILE/)
  })

  it('names the variable when the file cannot be read', () => {
    expect(() => applyFileEnv({ KEY_FILE: path.join(dir, 'missing') })).toThrow(FileEnvError)
    expect(() => applyFileEnv({ KEY_FILE: path.join(dir, 'missing') })).toThrow(/KEY_FILE/)
  })

  it('ignores an empty NAME_FILE', () => {
    expect(applyFileEnv({ X_FILE: '' })).not.toHaveProperty('X')
  })

  it('reads only the named variables', () => {
    const env = { SSL_CERT_FILE: secret('ca', 'not a secret') }
    expect(applyFileEnv(env, ['DATABASE_URL'])).not.toHaveProperty('SSL_CERT')
  })

  it('refuses an empty secret file', () => {
    expect(() => applyFileEnv({ DATABASE_URL_FILE: secret('empty', '\n') })).toThrow(/is empty/)
  })
})
