// Object storage behind a small interface, so routes can be tested without S3. Buckets are
// private (ADR 0005); browsers only ever get short-lived presigned URLs.
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3'
import { createPresignedPost } from '@aws-sdk/s3-presigned-post'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { Config } from './config.js'

export interface PresignedUpload {
  /** POST a multipart/form-data body here: every field below, then the file as "file". */
  url: string
  fields: Record<string, string>
  expiresAt: Date
}

export interface StoredObject {
  sizeBytes: number
  contentType: string | undefined
}

export interface Storage {
  presignUpload(key: string, contentType: string, maxBytes: number, ttlSeconds: number): Promise<PresignedUpload>
  /** The uploaded raw object, or null if nothing is stored under the key. */
  headRaw(key: string): Promise<StoredObject | null>
  /** Delete a video's raw object and every rendition object under its HLS prefix. Idempotent. */
  deleteVideoObjects(rawKey: string, hlsPrefix: string): Promise<void>
  /** A short-lived GET URL for an object in the HLS bucket (segments and images). */
  presignGet(key: string, ttlSeconds: number): Promise<string>
  /** A small text object from the HLS bucket (playlists), or null if it does not exist. */
  getText(key: string): Promise<string | null>
}

export const rawKeyFor = (companyId: number, videoId: string) => `raw/${companyId}/${videoId}`
export const hlsPrefixFor = (companyId: number, videoId: string) => `hls/${companyId}/${videoId}/`

function client(config: Config, endpoint: string | undefined): S3Client {
  return new S3Client({
    region: config.AWS_REGION,
    credentials: { accessKeyId: config.AWS_ACCESS_KEY_ID, secretAccessKey: config.AWS_SECRET_ACCESS_KEY },
    ...(endpoint
      ? {
          endpoint,
          forcePathStyle: true,
          // S3-compatible stores do not all support the SDK's default CRC checksums.
          requestChecksumCalculation: 'WHEN_REQUIRED',
          responseChecksumValidation: 'WHEN_REQUIRED',
        }
      : {}),
  })
}

export function createS3Storage(config: Config): Storage {
  const s3 = client(config, config.AWS_ENDPOINT)
  // Signing is local (no network), so the presign client can point at the browser-facing address.
  const presigner = client(config, config.AWS_PRESIGN_ENDPOINT ?? config.AWS_ENDPOINT)

  return {
    async presignUpload(key, contentType, maxBytes, ttlSeconds) {
      // The policy pins the key, the content type and the size range: storage itself refuses
      // anything else, so a client cannot upload a larger file than it declared.
      const { url, fields } = await createPresignedPost(presigner, {
        Bucket: config.S3_RAW_BUCKET,
        Key: key,
        Conditions: [
          ['content-length-range', 1, maxBytes],
          ['eq', '$Content-Type', contentType],
        ],
        Fields: { 'Content-Type': contentType },
        Expires: ttlSeconds,
      })
      return { url, fields, expiresAt: new Date(Date.now() + ttlSeconds * 1000) }
    },

    async presignGet(key, ttlSeconds) {
      return getSignedUrl(presigner, new GetObjectCommand({ Bucket: config.S3_HLS_BUCKET, Key: key }), {
        expiresIn: ttlSeconds,
      })
    },

    async getText(key) {
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: config.S3_HLS_BUCKET, Key: key }))
        return (await object.Body?.transformToString('utf8')) ?? null
      } catch (err) {
        if (err instanceof S3ServiceException && (err.$metadata.httpStatusCode === 404 || err.name === 'NoSuchKey')) return null
        throw err
      }
    },

    async headRaw(key) {
      try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: config.S3_RAW_BUCKET, Key: key }))
        return { sizeBytes: head.ContentLength ?? 0, contentType: head.ContentType }
      } catch (err) {
        if (err instanceof S3ServiceException && err.$metadata.httpStatusCode === 404) return null
        throw err
      }
    },

    async deleteVideoObjects(rawKey, hlsPrefix) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.S3_RAW_BUCKET, Key: rawKey }))
      let token: string | undefined
      do {
        const page = await s3.send(
          new ListObjectsV2Command({ Bucket: config.S3_HLS_BUCKET, Prefix: hlsPrefix, ContinuationToken: token }),
        )
        const keys = (page.Contents ?? []).flatMap((object) => (object.Key ? [{ Key: object.Key }] : []))
        if (keys.length > 0) {
          await s3.send(new DeleteObjectsCommand({ Bucket: config.S3_HLS_BUCKET, Delete: { Objects: keys, Quiet: true } }))
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined
      } while (token)
    },
  }
}
