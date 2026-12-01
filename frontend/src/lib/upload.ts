import { api } from './api'
import { ApiError } from './errors'
import type { UploadStart, Video } from './types'

const BY_EXTENSION: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
}

/** The browser leaves `type` empty for some files (often .mkv); fall back to the extension. */
export function contentTypeOf(file: File): string {
  if (file.type) return file.type
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return BY_EXTENSION[ext] ?? 'application/octet-stream'
}

/** The multipart body for a presigned POST: every policy field, then the file last. */
export function presignedForm(fields: Record<string, string>, file: File): FormData {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  form.append('file', file)
  return form
}

/**
 * POST straight to object storage. XMLHttpRequest, not fetch: fetch still has no upload
 * progress events, and the person needs to see a large upload moving.
 */
export function postToStorage(
  url: string,
  form: FormData,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total)
    })
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else if (xhr.status === 400 && xhr.responseText.includes('EntityTooLarge')) reject(new ApiError(413, 'The file is larger than allowed.'))
      else reject(new ApiError(xhr.status, `Storage refused the upload (${xhr.status}).`))
    })
    xhr.addEventListener('error', () => reject(new TypeError('Upload failed: storage could not be reached.')))
    xhr.addEventListener('abort', () => reject(new DOMException('Upload cancelled', 'AbortError')))
    signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.send(form)
  })
}

export type UploadInput = { file: File; title?: string; description?: string }

/** Start the upload, send the bytes to storage, confirm. Returns the uploaded video. */
export async function uploadVideo(
  input: UploadInput,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<Video> {
  const started = await api<UploadStart>('/api/media/videos/uploads', {
    method: 'POST',
    body: {
      filename: input.file.name,
      contentType: contentTypeOf(input.file),
      sizeBytes: input.file.size,
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
    },
    signal,
  })
  await postToStorage(started.upload.url, presignedForm(started.upload.fields, input.file), (loaded, total) => onProgress(total ? loaded / total : 0), signal)
  const done = await api<{ video: Video }>(`/api/media/videos/${started.video.id}/upload-complete`, { method: 'POST', signal })
  return done.video
}
