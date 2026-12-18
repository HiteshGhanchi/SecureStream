// Secure playback (ADR 0005). A viewer who may watch gets a 5-minute playback token in a playlist
// URL. media-service serves the playlists itself, checking access again on every request, and
// rewrites each segment to a short-lived presigned storage URL. Bytes never pass through here.
import { Router, type Request } from 'express'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { Config } from './config.js'
import type { Db } from './db.js'
import { HttpError } from './errors.js'
import type { ShareLink, Video } from './generated/prisma/client.js'
import { hlsPrefixFor, type Storage } from './storage.js'
import { TokenError, type PlaybackClaims, type Tokens } from './tokens.js'
import { requestIdOf } from './log.js'
import { playbackStarts } from './metrics.js'

export type LinkStatus = 'active' | 'revoked' | 'expired' | 'exhausted' | 'unavailable'

export function linkStatus(link: ShareLink, video: Pick<Video, 'status'> | null, now = new Date()): LinkStatus {
  if (link.revokedAt) return 'revoked'
  if (link.expiresAt && link.expiresAt <= now) return 'expired'
  if (!video || video.status !== 'ready') return 'unavailable'
  if (link.maxViews !== null && link.viewCount >= link.maxViews) return 'exhausted'
  return 'active'
}

export const linkStatusError = (status: Exclude<LinkStatus, 'active'>) =>
  ({
    revoked: new HttpError(403, 'link_revoked', 'This link has been revoked'),
    expired: new HttpError(410, 'link_expired', 'This link has expired'),
    exhausted: new HttpError(410, 'link_exhausted', 'This link has reached its view limit'),
    unavailable: new HttpError(409, 'video_unavailable', 'This video is not available'),
  })[status]

export interface Viewer {
  kind: 'user' | 'recipient'
  email: string
  userId?: number
  link?: ShareLink
}

export interface PlaybackDeps {
  db: Db
  storage: Storage
  config: Config
  tokens: Tokens
}

/**
 * Open a playback session and return what the player needs. Counts a view unless the same viewer
 * started one within VIEW_DEDUPE_MINUTES (a reload). For a recipient, the view limit is checked and
 * the count incremented in one statement, so concurrent starts cannot exceed it.
 */
export async function startPlayback(
  { db, config, tokens }: PlaybackDeps,
  video: Video,
  viewer: Viewer,
  requestId: string | null = null,
) {
  if (video.status !== 'ready' || !video.hlsPlaylistKey) {
    throw new HttpError(409, 'video_unavailable', 'This video is not ready to play yet')
  }
  const since = new Date(Date.now() - config.VIEW_DEDUPE_MINUTES * 60_000)
  const sessionId = uuidv7()

  const countedView = await db.$transaction(async (tx) => {
    const recent = await tx.playbackSession.findFirst({
      where: {
        videoId: video.id,
        companyId: video.companyId,
        startedAt: { gte: since },
        ...(viewer.link ? { shareLinkId: viewer.link.id } : { viewerKind: 'user', userId: viewer.userId ?? -1 }),
      },
      select: { id: true },
    })
    const counted = recent === null

    if (counted && viewer.link) {
      const { count } = await tx.shareLink.updateMany({
        where: {
          id: viewer.link.id,
          companyId: video.companyId,
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          AND: [{ OR: [{ maxViews: null }, { viewCount: { lt: viewer.link.maxViews ?? 0 } }] }],
        },
        data: { viewCount: { increment: 1 }, lastViewedAt: new Date() },
      })
      if (count === 0) throw linkStatusError('exhausted')
    } else if (viewer.link) {
      await tx.shareLink.update({ where: { id: viewer.link.id }, data: { lastViewedAt: new Date() } })
    }
    if (counted) {
      await tx.video.update({ where: { id: video.id }, data: { viewCount: { increment: 1 } } })
    }

    await tx.playbackSession.create({
      data: {
        id: sessionId,
        companyId: video.companyId,
        videoId: video.id,
        viewerKind: viewer.kind,
        userId: viewer.userId ?? null,
        shareLinkId: viewer.link?.id ?? null,
        viewerEmail: viewer.email,
        countedAsView: counted,
      },
    })
    await tx.outboxEvent.create({
      data: {
        id: uuidv7(),
        companyId: video.companyId,
        type: 'playback.started',
        version: 1,
        key: video.id,
        requestId,
        data: {
          session_id: sessionId,
          video_id: video.id,
          viewer_kind: viewer.kind,
          user_id: viewer.userId ?? null,
          share_link_id: viewer.link?.id ?? null,
          counted_as_view: counted,
        },
      },
    })
    return counted
  })
  playbackStarts.inc({ viewer: viewer.kind, counted: String(countedView) })

  const claims: PlaybackClaims = {
    sid: sessionId,
    vid: video.id,
    cid: video.companyId,
    kind: viewer.kind,
    ...(viewer.link ? { lid: viewer.link.id } : {}),
  }
  const { token, expiresAt } = await tokens.signPlayback(claims, config.PLAYBACK_TOKEN_TTL_SECONDS)
  const base = `${config.PUBLIC_API_BASE_URL.replace(/\/$/, '')}/api/media/playback/${token}`
  return {
    session_id: sessionId,
    playlist_url: `${base}/master.m3u8`,
    heartbeat_url: `${base}/heartbeat`,
    heartbeat_interval_seconds: config.HEARTBEAT_INTERVAL_SECONDS,
    expires_at: expiresAt.toISOString(),
    // Drawn by the player as a moving overlay with the current time (F9). DRM is out of scope.
    watermark: { text: viewer.email },
  }
}

const RENDITION_NAME = /^[0-9]{2,4}p$/
const SEGMENT_NAME = /^seg_[0-9]{5}\.ts$/
const VARIANT_URI = /^([0-9]{2,4}p)\/index\.m3u8$/

/** Keep only the variants the video really has; any other URI line is dropped. */
export function rewriteMaster(text: string, renditions: Set<string>): string {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      if (!line || line.startsWith('#')) return true
      const match = VARIANT_URI.exec(line.trim())
      return match !== null && renditions.has(match[1]!)
    })
    .join('\n')
}

/** Replace each segment line with a presigned URL; anything that is not one of our segments is dropped. */
export async function rewriteMedia(text: string, sign: (segment: string) => Promise<string>): Promise<string> {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) out.push(line)
    else if (SEGMENT_NAME.test(trimmed)) out.push(await sign(trimmed))
  }
  return out.join('\n')
}

interface PlaybackContext {
  claims: PlaybackClaims
  video: Video
  renditions: Set<string>
}

/** Verify the token and check, again, that this viewer may still watch. */
async function loadContext(db: Db, tokens: Tokens, req: Request): Promise<PlaybackContext> {
  let claims: PlaybackClaims
  try {
    claims = await tokens.verifyPlayback(String(req.params['token'] ?? ''))
  } catch (err) {
    if (err instanceof TokenError && err.expired) throw new HttpError(401, 'playback_expired', 'Playback expired, start again')
    throw new HttpError(401, 'invalid_playback_token', 'Invalid playback token')
  }
  const [video, session] = await Promise.all([
    db.video.findFirst({ where: { id: claims.vid, companyId: claims.cid } }),
    db.playbackSession.findFirst({ where: { id: claims.sid, videoId: claims.vid, companyId: claims.cid } }),
  ])
  if (!video || !session) throw new HttpError(404, 'not_found', 'Video not found')
  if (video.status !== 'ready' || !video.hlsPlaylistKey) throw linkStatusError('unavailable')

  if (claims.kind === 'recipient') {
    const link = claims.lid ? await db.shareLink.findFirst({ where: { id: claims.lid, companyId: claims.cid, videoId: video.id } }) : null
    if (!link) throw new HttpError(404, 'not_found', 'Video not found')
    // Revocation and expiry apply mid-playback; the view limit only applies when starting.
    const status = linkStatus(link, video)
    if (status === 'revoked' || status === 'expired') throw linkStatusError(status)
  }

  const names = Array.isArray(video.renditions)
    ? (video.renditions as { name?: unknown }[]).map((r) => r.name).filter((n): n is string => typeof n === 'string')
    : []
  return { claims, video, renditions: new Set(names) }
}

const PLAYLIST_HEADERS = {
  'Content-Type': 'application/vnd.apple.mpegurl',
  // Playlists embed short-lived signatures: never cache them anywhere.
  'Cache-Control': 'private, no-store',
}

export const heartbeatBody = z.object({
  position_seconds: z.number().min(0).max(24 * 3600),
  playing: z.boolean(),
})

/** Public routes under /api/media/playback/:token (the token is the credential). */
export function playbackRoutes({ db, storage, config, tokens }: PlaybackDeps): Router {
  const router = Router()

  router.get('/:token/master.m3u8', async (req, res) => {
    const { video, renditions } = await loadContext(db, tokens, req)
    const text = await storage.getText(video.hlsPlaylistKey!)
    if (text === null) throw new HttpError(404, 'not_found', 'Playlist not found')
    res.set(PLAYLIST_HEADERS).send(rewriteMaster(text, renditions))
  })

  router.get('/:token/:rendition/index.m3u8', async (req, res) => {
    const { video, renditions } = await loadContext(db, tokens, req)
    const rendition = String(req.params['rendition'])
    if (!RENDITION_NAME.test(rendition) || !renditions.has(rendition)) throw new HttpError(404, 'not_found', 'Rendition not found')
    const prefix = `${hlsPrefixFor(video.companyId, video.id)}${rendition}/`
    const text = await storage.getText(`${prefix}index.m3u8`)
    if (text === null) throw new HttpError(404, 'not_found', 'Playlist not found')
    const body = await rewriteMedia(text, (segment) => storage.presignGet(`${prefix}${segment}`, config.SEGMENT_URL_TTL_SECONDS))
    res.set(PLAYLIST_HEADERS).send(body)
  })

  // Progress for "who watched and how far". Also published to playback.events (outbox).
  router.post('/:token/heartbeat', async (req, res) => {
    const { claims, video } = await loadContext(db, tokens, req)
    const body = heartbeatBody.parse(req.body)
    const now = new Date()
    const session = await db.playbackSession.findUniqueOrThrow({ where: { id: claims.sid } })
    const last = session.lastHeartbeatAt ?? session.startedAt
    const elapsed = (now.getTime() - last.getTime()) / 1000
    // Faster than the expected interval: ignore (a misbehaving or replaying client).
    if (session.lastHeartbeatAt && elapsed < config.HEARTBEAT_INTERVAL_SECONDS / 2) {
      res.status(204).end()
      return
    }
    const duration = video.durationSeconds ?? Number.MAX_SAFE_INTEGER
    const position = Math.min(body.position_seconds, duration)
    const watched = body.playing ? Math.min(elapsed, config.HEARTBEAT_INTERVAL_SECONDS * 3) : 0

    await db.$transaction([
      db.playbackSession.update({
        where: { id: claims.sid },
        data: {
          lastHeartbeatAt: now,
          maxPositionSeconds: Math.max(session.maxPositionSeconds, position),
          watchedSeconds: { increment: watched },
        },
      }),
      db.outboxEvent.create({
        data: {
          id: uuidv7(),
          companyId: claims.cid,
          type: 'playback.heartbeat',
          version: 1,
          key: video.id,
          requestId: requestIdOf(req),
          data: { session_id: claims.sid, video_id: video.id, viewer_kind: claims.kind, position_seconds: position, playing: body.playing },
        },
      }),
    ])
    res.status(204).end()
  })

  return router
}
