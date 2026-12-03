// /api/media/videos: upload, library, edit, delete. Every query is scoped to the caller's
// company; a video of another company is indistinguishable from one that does not exist (404).
import { Router } from 'express'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { canManage, canUpload, identityOf, type Identity } from '../auth.js'
import type { Config } from '../config.js'
import type { Db } from '../db.js'
import { HttpError, notFound } from '../errors.js'
import type { Prisma, Video } from '../generated/prisma/client.js'
import { hlsPrefixFor, rawKeyFor, type Storage } from '../storage.js'
import { lockCompanyQuota, maxUploadBytes, planLimitError, storageUsed, transcodeSecondsThisMonth } from '../usage.js'
import { requestIdOf } from '../log.js'
import { planLimitRefusals, uploadsCompleted, uploadsStarted } from '../metrics.js'

const STATUSES = ['pending_upload', 'uploaded', 'processing', 'ready', 'failed'] as const

const title = z.string().trim().min(1).max(200)
const description = z.string().trim().max(5000)

const createUploadBody = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.string().trim().toLowerCase().max(100),
  sizeBytes: z.number().int().positive(),
  title: title.optional(),
  description: description.optional(),
})

const updateBody = z
  .object({ title: title.optional(), description: description.optional() })
  .strict()
  .refine((body) => body.title !== undefined || body.description !== undefined, {
    message: 'Nothing to update',
  })

const listQuery = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum(STATUSES).optional(),
  uploader: z.literal('me').optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.uuid().optional(),
})

const videoId = z.uuid()

interface RenditionJson {
  name: string
  width: number
  height: number
}

export function serializeVideo(video: Video, images: { thumbnail: string | null; poster: string | null }) {
  const renditions = Array.isArray(video.renditions) ? (video.renditions as unknown as RenditionJson[]) : []
  return {
    id: video.id,
    title: video.title,
    description: video.description,
    status: video.status,
    uploader: { id: video.uploaderId, display: video.uploaderDisplay },
    original_filename: video.originalFilename,
    content_type: video.contentType,
    size_bytes: Number(video.sizeBytes),
    duration_seconds: video.durationSeconds,
    renditions: renditions.map(({ name, width, height }) => ({ name, width, height })),
    // Presigned, short-lived: the bucket is private (ADR 0005).
    thumbnail_url: images.thumbnail,
    poster_url: images.poster,
    view_count: video.viewCount,
    failure_reason: video.failureReason,
    created_at: video.createdAt.toISOString(),
    updated_at: video.updatedAt.toISOString(),
    uploaded_at: video.uploadedAt?.toISOString() ?? null,
  }
}

function defaultTitle(filename: string): string {
  const base = filename.replace(/\.[^./\\]{1,10}$/, '').trim()
  return (base || filename).slice(0, 200)
}

function parseId(raw: string | string[] | undefined): string {
  const parsed = videoId.safeParse(raw)
  if (!parsed.success) throw notFound()
  return parsed.data
}

async function findInCompany(db: Db | Prisma.TransactionClient, id: string, identity: Identity): Promise<Video> {
  const video = await db.video.findFirst({ where: { id, companyId: identity.companyId } })
  if (!video) throw notFound()
  return video
}

export function videoRoutes(db: Db, storage: Storage, config: Config): Router {
  const router = Router()

  const sign = (key: string | null) => (key ? storage.presignGet(key, config.IMAGE_URL_TTL_SECONDS) : Promise.resolve(null))
  const present = async (video: Video) => {
    const [thumbnail, poster] = await Promise.all([sign(video.thumbnailKey), sign(video.posterKey)])
    return serializeVideo(video, { thumbnail, poster })
  }

  // Start an upload: create the row, return a presigned POST to storage. The server picks the key.
  router.post('/uploads', async (req, res) => {
    const identity = identityOf(req)
    if (!canUpload(identity)) throw new HttpError(403, 'forbidden', 'Your role cannot upload videos')
    const body = createUploadBody.parse(req.body)

    if (!config.ALLOWED_CONTENT_TYPES.includes(body.contentType)) {
      throw new HttpError(415, 'unsupported_type', 'This file type is not supported', {
        allowed: config.ALLOWED_CONTENT_TYPES,
      })
    }
    const sizeLimit = maxUploadBytes(identity.entitlements, config)
    if (body.sizeBytes > sizeLimit.max) {
      if (sizeLimit.reason === 'plan') planLimitRefusals.inc({ limit: 'max_upload' })
      throw new HttpError(413, 'too_large', 'The file is larger than the upload limit', {
        max_bytes: sizeLimit.max,
        reason: sizeLimit.reason,
        plan: identity.plan,
      })
    }

    const id = uuidv7()
    const rawKey = rawKeyFor(identity.companyId, id)
    const upload = await storage.presignUpload(rawKey, body.contentType, body.sizeBytes, config.UPLOAD_URL_TTL_SECONDS)
    // Check the plan and create the row under the company's quota lock: concurrent uploads are
    // counted one after another, and the new pending row reserves its declared size.
    const video = await db.$transaction(async (tx) => {
      const ent = identity.entitlements
      if (ent) {
        await lockCompanyQuota(tx, identity.companyId)
        if (ent.storage_bytes !== null) {
          const used = await storageUsed(tx, identity.companyId, config)
          if (used + BigInt(body.sizeBytes) > BigInt(ent.storage_bytes)) {
            throw planLimitError('storage', identity, Number(used), ent.storage_bytes, { requested: body.sizeBytes })
          }
        }
        // A soft cap: the length of a video is only known once it is processed, so new uploads stop
        // once the month's minutes are used up, and uploads already started still finish.
        if (ent.transcode_minutes !== null) {
          const seconds = await transcodeSecondsThisMonth(tx, identity.companyId)
          if (seconds >= ent.transcode_minutes * 60) {
            throw planLimitError('transcode_minutes', identity, Math.ceil(seconds / 60), ent.transcode_minutes)
          }
        }
      }
      return tx.video.create({
        data: {
          id,
          companyId: identity.companyId,
          uploaderId: identity.userId,
          uploaderDisplay: identity.email.slice(0, 320),
          title: body.title ?? defaultTitle(body.filename),
          description: body.description ?? '',
          originalFilename: body.filename,
          contentType: body.contentType,
          sizeBytes: BigInt(body.sizeBytes),
          rawKey,
        },
      })
    })

    uploadsStarted.inc()
    req.log.info({ video_id: id, size_bytes: body.sizeBytes }, 'upload started')
    res.status(201).json({
      video: await present(video),
      upload: { method: 'POST', url: upload.url, fields: upload.fields, expires_at: upload.expiresAt.toISOString() },
    })
  })

  // The browser finished uploading: check the object in storage, then mark the video uploaded
  // and announce it (outbox) in one transaction. Safe to call twice.
  router.post('/:id/upload-complete', async (req, res) => {
    const identity = identityOf(req)
    const id = parseId(req.params['id'])
    const video = await findInCompany(db, id, identity)
    if (video.uploaderId !== identity.userId) throw new HttpError(403, 'forbidden', 'Only the uploader can do this')
    if (video.status !== 'pending_upload') {
      res.json({ video: await present(video) })
      return
    }

    const stored = await storage.headRaw(video.rawKey)
    if (!stored) throw new HttpError(409, 'upload_missing', 'Nothing has been uploaded for this video yet')
    if (stored.sizeBytes <= 0 || stored.sizeBytes > config.MAX_UPLOAD_BYTES || stored.sizeBytes > Number(video.sizeBytes)) {
      throw new HttpError(409, 'upload_invalid', 'The uploaded file does not match what was declared')
    }
    if (stored.contentType?.toLowerCase() !== video.contentType) {
      throw new HttpError(409, 'upload_invalid', 'The uploaded file type does not match what was declared')
    }

    let completed = false
    const updated = await db.$transaction(async (tx) => {
      // Conditional on the status, so two concurrent calls publish one event.
      const { count } = await tx.video.updateMany({
        where: { id, companyId: identity.companyId, status: 'pending_upload' },
        data: { status: 'uploaded', sizeBytes: BigInt(stored.sizeBytes), uploadedAt: new Date() },
      })
      completed = count === 1
      if (count === 1) {
        await tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            companyId: identity.companyId,
            type: 'video.uploaded',
            version: 1,
            key: id,
            requestId: requestIdOf(req),
            data: {
              video_id: id,
              raw_key: video.rawKey,
              hls_prefix: hlsPrefixFor(identity.companyId, id),
              content_type: video.contentType,
              size_bytes: stored.sizeBytes,
              uploader_id: video.uploaderId,
            },
          },
        })
      }
      return findInCompany(tx, id, identity)
    })

    if (completed) {
      uploadsCompleted.inc()
      req.log.info({ video_id: id, size_bytes: stored.sizeBytes }, 'upload completed')
    }
    res.json({ video: await present(updated) })
  })

  // The company's library, newest first, with keyset pagination on the time-ordered id.
  router.get('/', async (req, res) => {
    const identity = identityOf(req)
    const query = listQuery.parse(req.query)

    const filters: Prisma.VideoWhereInput[] = [
      { companyId: identity.companyId },
      // Unfinished uploads are only shown to their uploader.
      { OR: [{ status: { not: 'pending_upload' } }, { uploaderId: identity.userId }] },
    ]
    if (query.status) filters.push({ status: query.status })
    if (query.uploader === 'me') filters.push({ uploaderId: identity.userId })
    if (query.cursor) filters.push({ id: { lt: query.cursor } })
    if (query.q) {
      // Prisma passes `contains` to LIKE unescaped: make % and _ literal characters.
      const text = query.q.replace(/[\\%_]/g, '\\$&')
      filters.push({
        OR: [
          { title: { contains: text, mode: 'insensitive' } },
          { description: { contains: text, mode: 'insensitive' } },
        ],
      })
    }

    const rows = await db.video.findMany({
      where: { AND: filters },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
    })
    const page = rows.slice(0, query.limit)
    res.json({
      items: await Promise.all(page.map(present)),
      next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    })
  })

  router.get('/:id', async (req, res) => {
    const identity = identityOf(req)
    const video = await findInCompany(db, parseId(req.params['id']), identity)
    res.json({ video: await present(video) })
  })

  router.patch('/:id', async (req, res) => {
    const identity = identityOf(req)
    const id = parseId(req.params['id'])
    const body = updateBody.parse(req.body)
    const video = await findInCompany(db, id, identity)
    if (!canManage(identity, video.uploaderId)) throw new HttpError(403, 'forbidden', 'You cannot edit this video')

    const data: Prisma.VideoUpdateManyMutationInput = {}
    if (body.title !== undefined) data.title = body.title
    if (body.description !== undefined) data.description = body.description
    await db.video.updateMany({ where: { id, companyId: identity.companyId }, data })
    res.json({ video: await present(await findInCompany(db, id, identity)) })
  })

  // Storage first, then the row: if storage fails the video is still listed and can be deleted again.
  router.delete('/:id', async (req, res) => {
    const identity = identityOf(req)
    const id = parseId(req.params['id'])
    const video = await findInCompany(db, id, identity)
    if (!canManage(identity, video.uploaderId)) throw new HttpError(403, 'forbidden', 'You cannot delete this video')

    await storage.deleteVideoObjects(video.rawKey, hlsPrefixFor(video.companyId, video.id))
    await db.$transaction(async (tx) => {
      const { count } = await tx.video.deleteMany({ where: { id, companyId: identity.companyId } })
      if (count === 1) {
        // Lets the processor (F5) drop work for a video that no longer exists.
        await tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            companyId: identity.companyId,
            type: 'video.deleted',
            version: 1,
            key: id,
            requestId: requestIdOf(req),
            data: { video_id: id, deleted_by: identity.userId },
          },
        })
      }
    })

    req.log.info({ video_id: id }, 'video deleted')
    res.status(204).end()
  })

  return router
}
