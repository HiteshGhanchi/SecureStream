import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { describe, expect, it } from 'vitest'
import { PermanentError } from '../src/media'
import { byteLimit } from '../src/storage'

const sink = () =>
  new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })

describe('byteLimit', () => {
  it('passes a body up to the declared size', async () => {
    await expect(pipeline(Readable.from([Buffer.alloc(600), Buffer.alloc(400)]), byteLimit(1000), sink())).resolves.toBeUndefined()
  })

  it('fails permanently once the body goes past it', async () => {
    const err = await pipeline(Readable.from([Buffer.alloc(600), Buffer.alloc(401)]), byteLimit(1000), sink()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PermanentError)
    expect((err as PermanentError).code).toBe('invalid_media')
  })
})
