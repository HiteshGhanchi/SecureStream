// Object storage for the processor: read the raw upload, write renditions under the video's
// HLS prefix. The playlist is written last and carries the probe results as metadata, so its
// presence means the rendition is complete (a redelivered event is skipped).
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3'
import fs from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Config } from './config'
import { PermanentError, PLAYLIST_NAME } from './media'

export interface Rendition {
  playlistKey: string
  durationSeconds: number
  width: number
  height: number
}

export interface ProcessorStorage {
  download(rawKey: string, destination: string): Promise<void>
  findRendition(hlsPrefix: string): Promise<Rendition | null>
  uploadRendition(directory: string, hlsPrefix: string, info: Omit<Rendition, 'playlistKey'>): Promise<Rendition>
}

const UPLOAD_CONCURRENCY = 4

const contentTypeFor = (file: string) =>
  file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : file.endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream'

const isNotFound = (err: unknown) => err instanceof S3ServiceException && err.$metadata.httpStatusCode === 404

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
    async download(rawKey, destination) {
      let body
      try {
        ;({ Body: body } = await s3.send(new GetObjectCommand({ Bucket: config.S3_RAW_BUCKET, Key: rawKey })))
      } catch (err) {
        if (isNotFound(err) || (err instanceof S3ServiceException && err.name === 'NoSuchKey')) {
          throw new PermanentError('source_missing', 'The uploaded file no longer exists')
        }
        throw err
      }
      if (!(body instanceof Readable)) throw new Error('Storage returned no body for the raw video')
      await pipeline(body, fs.createWriteStream(destination))
    },

    async findRendition(hlsPrefix) {
      const playlistKey = `${hlsPrefix}${PLAYLIST_NAME}`
      try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: config.S3_HLS_BUCKET, Key: playlistKey }))
        const meta = head.Metadata ?? {}
        const durationSeconds = Number(meta['duration-seconds'])
        if (!Number.isFinite(durationSeconds)) return null
        return { playlistKey, durationSeconds, width: Number(meta['width']), height: Number(meta['height']) }
      } catch (err) {
        if (isNotFound(err)) return null
        throw err
      }
    },

    async uploadRendition(directory, hlsPrefix, info) {
      const files = (await readdir(directory)).filter((f) => f !== PLAYLIST_NAME).sort()
      for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
        await Promise.all(files.slice(i, i + UPLOAD_CONCURRENCY).map((f) => put(`${hlsPrefix}${f}`, path.join(directory, f))))
      }
      const playlistKey = `${hlsPrefix}${PLAYLIST_NAME}`
      await put(playlistKey, path.join(directory, PLAYLIST_NAME), {
        'duration-seconds': String(info.durationSeconds),
        width: String(info.width),
        height: String(info.height),
      })
      return { playlistKey, ...info }
    },
  }
}
