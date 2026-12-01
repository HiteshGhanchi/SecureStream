import { describe, expect, it } from 'vitest'
import { contentTypeOf, presignedForm } from './upload'

describe('upload helpers', () => {
  it('uses the browser type, else guesses from the extension', () => {
    expect(contentTypeOf(new File(['x'], 'a.mp4', { type: 'video/mp4' }))).toBe('video/mp4')
    expect(contentTypeOf(new File(['x'], 'clip.MKV'))).toBe('video/x-matroska')
    expect(contentTypeOf(new File(['x'], 'noext'))).toBe('application/octet-stream')
  })

  it('puts every policy field before the file (storage ignores fields after it)', () => {
    const file = new File(['bytes'], 'v.mp4', { type: 'video/mp4' })
    const form = presignedForm({ key: 'raw/1/abc', policy: 'p', 'x-amz-signature': 's' }, file)
    const keys = [...form.keys()]
    expect(keys).toEqual(['key', 'policy', 'x-amz-signature', 'file'])
    expect(form.get('file')).toBeInstanceOf(File)
  })
})
