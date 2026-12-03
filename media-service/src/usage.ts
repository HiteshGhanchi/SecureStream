// Plan limits and usage (F10, ADR 0010). Storage and active links are measured on the fly from
// the tables media owns; transcode minutes are a monthly counter. Quota checks for one company run
// one at a time under a transaction-scoped advisory lock, so concurrent requests cannot together
// exceed a limit.
import { Router } from 'express'
import { identityOf, type Entitlements, type Identity } from './auth.js'
import type { Config } from './config.js'
import { HttpError } from './errors.js'
import type { Db } from './db.js'
import { planLimitRefusals } from './metrics.js'
import type { Prisma } from './generated/prisma/client.js'

type Tx = Prisma.TransactionClient

// Namespace for this service's advisory locks (any constant; the second key is the company id).
const QUOTA_LOCK_NAMESPACE = 41_001

/** Serialise quota checks for one company until the surrounding transaction ends. */
export async function lockCompanyQuota(tx: Tx, companyId: number): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${QUOTA_LOCK_NAMESPACE}::int, ${companyId}::int)`
}

// How long an unfinished upload keeps its reservation. Storage checks a presigned POST's expiry
// when the upload starts, so a large upload started just before expiry can run for hours after it.
const RESERVATION_HOURS = 24

/**
 * Bytes the company stores: the declared size of every uploaded source file. Unfinished uploads
 * count as reservations (at least a day, and never less than their upload link's lifetime), so two
 * uploads started at once cannot both fit into the same free space. Renditions are not counted.
 */
export async function storageUsed(tx: Tx, companyId: number, config: Config, now = new Date()): Promise<bigint> {
  const reservationSeconds = Math.max(config.UPLOAD_URL_TTL_SECONDS + 300, RESERVATION_HOURS * 3600)
  const staleBefore = new Date(now.getTime() - reservationSeconds * 1000)
  const result = await tx.video.aggregate({
    _sum: { sizeBytes: true },
    where: {
      companyId,
      OR: [{ status: { not: 'pending_upload' } }, { createdAt: { gte: staleBefore } }],
    },
  })
  return result._sum.sizeBytes ?? 0n
}

/** Processing seconds used in the current UTC calendar month. */
export async function transcodeSecondsThisMonth(tx: Tx, companyId: number, now = new Date()): Promise<number> {
  const rows = await tx.$queryRaw<{ seconds: bigint }[]>`
    SELECT transcode_seconds AS seconds FROM usage_months
    WHERE company_id = ${companyId}
      AND month = date_trunc('month', ${now}::timestamptz AT TIME ZONE 'UTC')::date`
  return Number(rows[0]?.seconds ?? 0n)
}

/** Links that still work: not revoked, not expired, view limit not reached. */
export async function activeLinks(tx: Tx, companyId: number, now = new Date()): Promise<number> {
  const rows = await tx.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) AS count FROM share_links
    WHERE company_id = ${companyId}
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ${now})
      AND (max_views IS NULL OR view_count < max_views)`
  return Number(rows[0]?.count ?? 0n)
}

export type LimitName = 'storage' | 'transcode_minutes' | 'active_links'

/** 403 with what was hit, how much is used and the maximum, so the app can explain it. */
export function planLimitError(
  limit: LimitName,
  identity: Identity,
  used: number,
  max: number,
  extra: Record<string, unknown> = {},
): HttpError {
  const messages: Record<LimitName, string> = {
    storage: 'This upload would go over your plan’s storage',
    transcode_minutes: 'Your plan’s processing minutes for this month are used up',
    active_links: 'This would go over your plan’s number of active share links',
  }
  planLimitRefusals.inc({ limit })
  return new HttpError(403, 'plan_limit_reached', messages[limit], { limit, used, max, plan: identity.plan, ...extra })
}

/** The largest upload allowed: the plan's maximum, never above the global ceiling. */
export function maxUploadBytes(entitlements: Entitlements | null, config: Config): { max: number; reason: 'plan' | 'global' } {
  if (entitlements && entitlements.max_upload_bytes < config.MAX_UPLOAD_BYTES) {
    return { max: entitlements.max_upload_bytes, reason: 'plan' }
  }
  return { max: config.MAX_UPLOAD_BYTES, reason: 'global' }
}

/** GET /api/media/usage: the caller's company usage this month, next to its plan's limits. */
export function usageRoutes(db: Db, config: Config): Router {
  const router = Router()
  router.get('/', async (req, res) => {
    const identity = identityOf(req)
    const now = new Date()
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    const [storage, transcodeSeconds, links] = await db.$transaction(async (tx) =>
      Promise.all([
        storageUsed(tx, identity.companyId, config, now),
        transcodeSecondsThisMonth(tx, identity.companyId, now),
        activeLinks(tx, identity.companyId, now),
      ]),
    )
    res.json({
      plan: identity.plan,
      period: { start: start.toISOString(), end: end.toISOString() },
      storage_bytes: Number(storage),
      transcode_seconds: transcodeSeconds,
      active_links: links,
      limits: identity.entitlements,
    })
  })
  return router
}
