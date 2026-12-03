// Object storage for the processor: read the raw upload, write renditions under the video's
// HLS prefix. The master playlist is written last and carries a manifest as metadata, so its
// presence means everything is in place (a redelivered event is skipped).
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3'
import fs from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Config } from './config'
import { MASTER_PLAYLIST, PermanentError, POSTER_NAME, THUMBNAIL_NAME } from './media'

export interface RenditionInfo {
  name: string
  width: number
  height: number
  bandwidth: number
}

export interface Manifest {
  durationSeconds: number
  renditions: RenditionInfo[]
}

export interface Rendition extends Manifest {
  playlistKey: string
  posterKey: string
  thumbnailKey: string
}

export interface ProcessorStorage {
  /** Fails (permanently) if the object is larger than maxBytes, the size declared at upload. */
  download(rawKey: string, destination: string, maxBytes: number): Promise<void>
  findRendition(hlsPrefix: string): Promise<Rendition | null>
  uploadRendition(directory: string, hlsPrefix: string, manifest: Manifest): Promise<Rendition>
}

const UPLOAD_CONCURRENCY = 6

/**
 * Passes bytes through until more than maxBytes have gone by, then fails. Storage already enforces
 * the declared size at upload; this keeps a larger object from filling the processor's disk.
 */
export function byteLimit(maxBytes: number): Transform {
  let seen = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length
      if (seen > maxBytes) {
        callback(new PermanentError('invalid_media', 'The stored file is larger than the upload declared'))
        return
      }
      callback(null, chunk)
    },
  })
}

const CONTENT_TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.jpg': 'image/jpeg',
}
const contentTypeFor = (file: string) => CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream'

const isNotFound = (err: unknown) =>
  err instanceof S3ServiceException && (err.$metadata.httpStatusCode === 404 || err.name === 'NoSuchKey')

/** Every file under a directory, as paths relative to it, in a stable order. */
export async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort()
}

export function renditionFromManifest(hlsPrefix: string, manifest: Manifest): Rendition {
  return {
    ...manifest,
    playlistKey: `${hlsPrefix}${MASTER_PLAYLIST}`,
    posterKey: `${hlsPrefix}${POSTER_NAME}`,
    thumbnailKey: `${hlsPrefix}${THUMBNAIL_NAME}`,
  }
}

export function createS3Storage(config: Config): ProcessorStorage {
  const s3 = new S3Client({
    region: config.AWS_REGION,
    credentials: { accessKeyId: config.AWS_ACCESS_KEY_ID, secretAccessKey: config.AWS_SECRET_ACCESS_KEY },
    ...(config.AWS_ENDPOINT
      ? {
          endpoint: config.AWS_ENDPOINT,
          forcePathStyle: true,
          requestChecksumCalculation: 'WHEN_REQUIRED' as const,
          responseChecksumValidation: 'WHEN_REQUIRED' as const,
        }
      : {}),
  })

  const put = (key: string, file: string, metadata?: Record<string, string>) =>
    s3.send(
      new PutObjectCommand({
        Bucket: config.S3_HLS_BUCKET,
        Key: key,
        Body: fs.createReadStream(file),
        ContentLength: fs.statSync(file).size,
        ContentType: contentTypeFor(file),
        ...(metadata ? { Metadata: metadata } : {}),
      }),
    )

  return {
    async download(rawKey, destination, maxBytes) {
      let body
      try {
        ;({ Body: body } = await s3.send(new GetObjectCommand({ Bucket: config.S3_RAW_BUCKET, Key: rawKey })))
      } catch (err) {
        if (isNotFound(err)) throw new PermanentError('source_missing', 'The uploaded file no longer exists')
        throw err
      }
      if (!(body instanceof Readable)) throw new Error('Storage returned no body for the raw video')
      await pipeline(body, byteLimit(maxBytes), fs.createWriteStream(destination))
    },

    async findRendition(hlsPrefix) {
      try {
        const head = await s3.send(
          new HeadObjectCommand({ Bucket: config.S3_HLS_BUCKET, Key: `${hlsPrefix}${MASTER_PLAYLIST}` }),
        )
        const raw = head.Metadata?.['manifest']
        if (!raw) return null
        return renditionFromManifest(hlsPrefix, JSON.parse(raw) as Manifest)
      } catch (err) {
        if (isNotFound(err)) return null
        if (err instanceof SyntaxError) return null // unreadable manifest: redo the work
        throw err
      }
    },

    async uploadRendition(directory, hlsPrefix, manifest) {
      const files = (await listFiles(directory)).filter((f) => f !== MASTER_PLAYLIST)
      for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
        await Promise.all(
          files.slice(i, i + UPLOAD_CONCURRENCY).map((f) => put(`${hlsPrefix}${f}`, path.join(directory, f))),
        )
      }
      // Last: from here on the rendition counts as complete.
      await put(`${hlsPrefix}${MASTER_PLAYLIST}`, path.join(directory, MASTER_PLAYLIST), {
        manifest: JSON.stringify(manifest),
      })
      return renditionFromManifest(hlsPrefix, manifest)
    },
  }
}
