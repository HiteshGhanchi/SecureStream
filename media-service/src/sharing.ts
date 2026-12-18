// Share links (ADR 0001): a per-recipient short link to one video. The recipient proves they own
// the address with an emailed one-time code, gets a viewer token scoped to that link, and watches
// with their email as the watermark. Senders set expiry and a view limit, revoke, and see who
// watched and how far.
import { randomBytes, randomInt } from 'node:crypto'
import { Router } from 'express'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { canManage, identityOf, type Identity } from './auth.js'
import type { Config } from './config.js'
import type { Db } from './db.js'
import { HttpError, notFound } from './errors.js'
import type { ShareLink, Video } from './generated/prisma/client.js'
import type { Mailer } from './mailer.js'
import { linkStatus, linkStatusError, startPlayback, type PlaybackDeps } from './playback.js'
import { activeLinks, lockCompanyQuota, planLimitError } from './usage.js'
import { TokenError } from './tokens.js'
import { requestIdOf } from './log.js'

export interface SharingDeps extends PlaybackDeps {
  mailer: Mailer
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** 12 base62 characters (about 71 bits), unbiased: short enough to read, too many to guess. */
export function newSlug(length = 12): string {
  let slug = ''
  while (slug.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248 && slug.length < length) slug += BASE62[byte % 62]
    }
  }
  return slug
}

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@')
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(1, Math.min(local.length - 1, 6)))}@${domain}`
}

export const createSharesBody = z
  .object({
    emails: z
      .array(z.email().trim().toLowerCase().max(320))
      .min(1)
      .max(20)
      .transform((emails) => [...new Set(emails)]),
    expires_at: z.iso.datetime({ offset: true }).optional(),
    max_views: z.number().int().min(1).max(1000).optional(),
    message: z.string().trim().max(500).optional(),
  })
  .strict()

export const verifyBody = z.object({ code: z.string().regex(/^\d{6}$/, 'The code is 6 digits') }).strict()

const uuid = z.uuid()
const slugParam = z.string().regex(/^[0-9A-Za-z]{12}$/)

const shareUrl = (config: Config, slug: string) => `${config.PUBLIC_APP_URL.replace(/\/$/, '')}/s/${slug}`

async function findManageableVideo(db: Db, rawId: unknown, identity: Identity): Promise<Video> {
  const id = uuid.safeParse(rawId)
  if (!id.success) throw notFound()
  const video = await db.video.findFirst({ where: { id: id.data, companyId: identity.companyId } })
  if (!video) throw notFound()
  if (!canManage(identity, video.uploaderId)) throw new HttpError(403, 'forbidden', 'You cannot share or see the views of this video')
  return video
}

/** Routes for signed-in employees, mounted under /api/media/videos (behind requireAuth). */
export function sharingRoutes(deps: SharingDeps): Router {
  const { db, config, mailer } = deps
  const router = Router()

  // Employee playback: anyone in the video's company may watch a ready video.
  router.post('/:id/playback', async (req, res) => {
    const identity = identityOf(req)
    const id = uuid.safeParse(req.params['id'])
    if (!id.success) throw notFound()
    const video = await db.video.findFirst({ where: { id: id.data, companyId: identity.companyId } })
    if (!video) throw notFound()
    res.status(201).json(await startPlayback(deps, video, { kind: 'user', userId: identity.userId, email: identity.email }, requestIdOf(req)))
  })

  router.post('/:id/shares', async (req, res) => {
    const identity = identityOf(req)
    const video = await findManageableVideo(db, req.params['id'], identity)
    const body = createSharesBody.parse(req.body)
    if (video.status !== 'ready') throw new HttpError(409, 'video_unavailable', 'Only ready videos can be shared')
    const expiresAt = body.expires_at ? new Date(body.expires_at) : null
    if (expiresAt && (expiresAt.getTime() <= Date.now() || expiresAt.getTime() > Date.now() + 366 * 86_400_000)) {
      throw new HttpError(400, 'invalid_request', 'expires_at must be in the future and within a year')
    }

    // The plan's active-link limit is checked and the links created under the company's quota lock,
    // so concurrent shares cannot together go over it. A batch over the limit is refused whole.
    const links = await db.$transaction(async (tx) => {
      const ent = identity.entitlements
      if (ent.active_links !== null) {
        await lockCompanyQuota(tx, identity.companyId)
        const used = await activeLinks(tx, identity.companyId)
        if (used + body.emails.length > ent.active_links) {
          throw planLimitError('active_links', identity, used, ent.active_links, { requested: body.emails.length })
        }
      }
      const created = []
      for (const email of body.emails) {
        created.push(
          await tx.shareLink.create({
            data: {
              id: uuidv7(),
              companyId: identity.companyId,
              videoId: video.id,
              slug: newSlug(),
              recipientEmail: email,
              createdBy: identity.userId,
              createdByDisplay: identity.email,
              expiresAt,
              maxViews: body.max_views ?? null,
            },
          }),
        )
      }
      return created
    })

    // After the commit: a link exists even if its email fails, and the sender is told.
    const results = await Promise.all(
      links.map(async (link) => {
        const lines = [
          `${identity.email} shared a confidential video with you: "${video.title}".`,
          ...(body.message ? ['', body.message] : []),
          '',
          `Watch it here: ${shareUrl(config, link.slug)}`,
          '',
          `To open it you will get a one-time code at this address (${link.recipientEmail}).`,
          ...(expiresAt ? [`The link works until ${expiresAt.toUTCString()}.`] : []),
          'Your email address will be shown on the video while you watch.',
        ]
        try {
          await mailer.send({ to: link.recipientEmail, subject: `${identity.email} shared "${video.title}" with you`, text: lines.join('\n') })
          return true
        } catch (err) {
          req.log.error({ err, share_id: link.id }, 'share invitation email failed')
          return false
        }
      }),
    )
    req.log.info({ video_id: video.id, shares: links.length }, 'shares created')
    res.status(201).json({
      shares: links.map((link, i) => ({ ...serializeShare(config, link, video, null), email_sent: results[i] })),
    })
  })

  router.get('/:id/shares', async (req, res) => {
    const identity = identityOf(req)
    const video = await findManageableVideo(db, req.params['id'], identity)
    // The newest 500: enough for any real video, and a bound on the response.
    const links = await db.shareLink.findMany({
      where: { videoId: video.id, companyId: identity.companyId },
      orderBy: { id: 'desc' },
      take: 500,
    })
    const progress = await db.playbackSession.groupBy({
      by: ['shareLinkId'],
      where: { videoId: video.id, companyId: identity.companyId, shareLinkId: { not: null } },
      _max: { maxPositionSeconds: true },
      _sum: { watchedSeconds: true },
    })
    const byLink = new Map(progress.map((p) => [p.shareLinkId, p]))
    res.json({
      shares: links.map((link) => {
        const p = byLink.get(link.id)
        return serializeShare(config, link, video, p ? { max: p._max.maxPositionSeconds ?? 0, watched: p._sum.watchedSeconds ?? 0 } : null)
      }),
    })
  })

  router.delete('/:id/shares/:shareId', async (req, res) => {
    const identity = identityOf(req)
    const video = await findManageableVideo(db, req.params['id'], identity)
    const shareId = uuid.safeParse(req.params['shareId'])
    if (!shareId.success) throw notFound('Share')
    const link = await db.shareLink.findFirst({
      where: { id: shareId.data, videoId: video.id, companyId: identity.companyId },
      select: { id: true },
    })
    if (!link) throw notFound('Share')
    // Idempotent: an already-revoked link keeps its first revocation time.
    await db.shareLink.updateMany({ where: { id: link.id, revokedAt: null }, data: { revokedAt: new Date() } })
    req.log.info({ video_id: video.id, share_id: shareId.data }, 'share revoked')
    res.status(204).end()
  })

  // Who watched and how far: every playback session, newest first.
  router.get('/:id/views', async (req, res) => {
    const identity = identityOf(req)
    const video = await findManageableVideo(db, req.params['id'], identity)
    const sessions = await db.playbackSession.findMany({
      where: { videoId: video.id, companyId: identity.companyId },
      orderBy: { startedAt: 'desc' },
      take: 200,
    })
    const duration = video.durationSeconds ?? 0
    res.json({
      views: sessions.map((s) => ({
        session_id: s.id,
        viewer: { kind: s.viewerKind, email: s.viewerEmail, user_id: s.userId, share_id: s.shareLinkId },
        counted_as_view: s.countedAsView,
        started_at: s.startedAt.toISOString(),
        last_seen_at: (s.lastHeartbeatAt ?? s.startedAt).toISOString(),
        max_position_seconds: Math.round(s.maxPositionSeconds),
        watched_seconds: Math.round(s.watchedSeconds),
        completed: duration > 0 && s.maxPositionSeconds >= duration * 0.9,
      })),
    })
  })

  return router
}

function serializeShare(config: Config, link: ShareLink, video: Video, progress: { max: number; watched: number } | null) {
  return {
    id: link.id,
    url: shareUrl(config, link.slug),
    recipient_email: link.recipientEmail,
    status: linkStatus(link, video),
    expires_at: link.expiresAt?.toISOString() ?? null,
    max_views: link.maxViews,
    view_count: link.viewCount,
    last_viewed_at: link.lastViewedAt?.toISOString() ?? null,
    revoked_at: link.revokedAt?.toISOString() ?? null,
    created_at: link.createdAt.toISOString(),
    created_by: { id: link.createdBy, display: link.createdByDisplay },
    max_position_seconds: Math.round(progress?.max ?? 0),
    watched_seconds: Math.round(progress?.watched ?? 0),
  }
}

/** Public routes for recipients, mounted under /api/media/share (no access token). */
export function recipientRoutes(deps: SharingDeps): Router {
  const { db, config, tokens, mailer } = deps
  const router = Router()

  async function findLink(rawSlug: unknown) {
    const slug = slugParam.safeParse(rawSlug)
    if (!slug.success) throw notFound('Link')
    const link = await db.shareLink.findUnique({ where: { slug: slug.data }, include: { video: true } })
    if (!link) throw notFound('Link')
    return link
  }

  // What the landing page shows before the recipient has proved who they are: no title, no poster.
  router.get('/:slug', async (req, res) => {
    const link = await findLink(req.params['slug'])
    res.set('Cache-Control', 'no-store').json({
      status: linkStatus(link, link.video),
      shared_by: link.createdByDisplay,
      recipient: maskEmail(link.recipientEmail),
      expires_at: link.expiresAt?.toISOString() ?? null,
    })
  })

  router.post('/:slug/code', async (req, res) => {
    const link = await findLink(req.params['slug'])
    const status = linkStatus(link, link.video)
    if (status !== 'active') throw linkStatusError(status)

    const recent = await db.shareCode.findMany({
      where: { linkId: link.id, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    const last = recent[0]
    if (last && Date.now() - last.createdAt.getTime() < config.SHARE_CODE_RESEND_SECONDS * 1000) {
      const wait = Math.ceil(config.SHARE_CODE_RESEND_SECONDS - (Date.now() - last.createdAt.getTime()) / 1000)
      res.set('Retry-After', String(wait))
      throw new HttpError(429, 'code_recently_sent', 'A code was just sent; wait before asking again', { retry_after: wait })
    }
    if (recent.length >= config.SHARE_CODES_PER_HOUR) {
      throw new HttpError(429, 'too_many_codes', 'Too many codes requested; try again later')
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const id = uuidv7()
    await db.$transaction([
      // Only the newest code works.
      db.shareCode.updateMany({ where: { linkId: link.id, consumedAt: null }, data: { consumedAt: new Date() } }),
      db.shareCode.create({
        data: {
          id,
          companyId: link.companyId,
          linkId: link.id,
          codeHash: tokens.hashCode(link.id, code),
          expiresAt: new Date(Date.now() + config.SHARE_CODE_TTL_SECONDS * 1000),
        },
      }),
    ])
    try {
      await mailer.send({
        to: link.recipientEmail,
        subject: `Your SecureStream code: ${code}`,
        text: [
          `Your code to watch the video ${link.createdByDisplay} shared with you is: ${code}`,
          '',
          `It expires in ${Math.round(config.SHARE_CODE_TTL_SECONDS / 60)} minutes. If you did not ask for it, ignore this email.`,
        ].join('\n'),
      })
    } catch (err) {
      await db.shareCode.delete({ where: { id } })
      req.log.error({ err, share_id: link.id }, 'share code email failed')
      throw new HttpError(502, 'email_failed', 'The code could not be sent; try again')
    }
    res.status(202).json({ sent_to: maskEmail(link.recipientEmail), expires_in_seconds: config.SHARE_CODE_TTL_SECONDS })
  })

  router.post('/:slug/verify', async (req, res) => {
    const link = await findLink(req.params['slug'])
    const status = linkStatus(link, link.video)
    if (status !== 'active') throw linkStatusError(status)
    const { code } = verifyBody.parse(req.body)

    const current = await db.shareCode.findFirst({
      where: { linkId: link.id, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    })
    if (!current) throw new HttpError(400, 'code_expired', 'The code has expired; ask for a new one')
    // Reserve an attempt before comparing, in one statement: parallel guesses cannot all pass a
    // check made before any of them is counted.
    const reserved = await db.$queryRaw<{ attempts: number }[]>`
      UPDATE share_codes SET attempts = attempts + 1
      WHERE id = ${current.id}::uuid AND consumed_at IS NULL AND expires_at > now()
        AND attempts < ${config.SHARE_CODE_MAX_ATTEMPTS}
      RETURNING attempts`
    const attempts = reserved[0]?.attempts
    if (attempts === undefined) {
      // Used or expired since it was read (a parallel request with the right code), or out of tries.
      const now = await db.shareCode.findUnique({ where: { id: current.id }, select: { consumedAt: true, expiresAt: true } })
      if (!now || now.consumedAt || now.expiresAt <= new Date()) {
        throw new HttpError(400, 'code_expired', 'The code has already been used or has expired; ask for a new one')
      }
      throw new HttpError(429, 'too_many_attempts', 'Too many wrong codes; ask for a new one')
    }
    if (!tokens.codeMatches(link.id, code, current.codeHash)) {
      throw new HttpError(400, 'invalid_code', 'That code is not right', {
        attempts_left: Math.max(0, config.SHARE_CODE_MAX_ATTEMPTS - attempts),
      })
    }
    // Single use, even if two requests race with the right code.
    const { count } = await db.shareCode.updateMany({ where: { id: current.id, consumedAt: null }, data: { consumedAt: new Date() } })
    if (count === 0) throw new HttpError(400, 'code_expired', 'The code has already been used; ask for a new one')

    const ttl = Math.min(
      config.VIEWER_TOKEN_TTL_SECONDS,
      link.expiresAt ? Math.max(1, Math.floor((link.expiresAt.getTime() - Date.now()) / 1000)) : Number.MAX_SAFE_INTEGER,
    )
    const { token, expiresAt } = await tokens.signViewer(
      { lid: link.id, vid: link.videoId, cid: link.companyId, email: link.recipientEmail },
      ttl,
    )
    const poster = link.video.posterKey ? await deps.storage.presignGet(link.video.posterKey, config.IMAGE_URL_TTL_SECONDS) : null
    res.json({
      viewer_token: token,
      expires_at: expiresAt.toISOString(),
      video: { title: link.video.title, duration_seconds: link.video.durationSeconds, poster_url: poster },
    })
  })

  router.post('/:slug/playback', async (req, res) => {
    const link = await findLink(req.params['slug'])
    const [scheme, token] = (req.headers.authorization ?? '').split(' ')
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new HttpError(401, 'unauthenticated', 'Verify your email first')
    let viewer
    try {
      viewer = await tokens.verifyViewer(token)
    } catch (err) {
      throw new HttpError(401, err instanceof TokenError && err.expired ? 'viewer_expired' : 'invalid_viewer_token', 'Verify your email again')
    }
    // The token is only good for the link it was issued for.
    if (viewer.lid !== link.id || viewer.cid !== link.companyId || viewer.vid !== link.videoId) {
      throw new HttpError(401, 'invalid_viewer_token', 'Verify your email again')
    }
    // An exhausted link may still resume within the reload window; startPlayback enforces the view
    // limit itself, atomically, for every playback that counts as a view.
    const status = linkStatus(link, link.video)
    if (status !== 'active' && status !== 'exhausted') throw linkStatusError(status)
    res.status(201).json(await startPlayback(deps, link.video, { kind: 'recipient', email: link.recipientEmail, link }, requestIdOf(req)))
  })

  return router
}
