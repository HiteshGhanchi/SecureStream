// Every request is authenticated here, independently of the gateway (ADR 0002): the user's
// access token is verified against auth's JWKS. Identity headers are never trusted.
import type { RequestHandler } from 'express'
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'
import { HttpError } from './errors.js'

/** The plan's limits from the access token's `ent` claim (ADR 0010). null means unlimited. */
const entitlementsClaim = z.object({
  v: z.literal(1),
  storage_bytes: z.number().int().nonnegative().nullable(),
  transcode_minutes: z.number().int().nonnegative().nullable(),
  active_links: z.number().int().nonnegative().nullable(),
  max_upload_bytes: z.number().int().positive(),
  leak_tracing: z.boolean(),
})

export type Entitlements = z.infer<typeof entitlementsClaim>

export interface Identity {
  userId: number
  companyId: number
  email: string
  role: string
  plan: string
  /** null when the token carries no (or no usable) `ent` claim: only global limits apply. */
  entitlements: Entitlements | null
}

export type Verifier = (token: string) => Promise<Identity>

declare module 'express-serve-static-core' {
  interface Request {
    identity?: Identity
  }
}

const REQUIRED_CLAIMS = ['iss', 'aud', 'sub', 'cid', 'exp', 'iat', 'jti']

export function remoteKeySet(jwksUrl: string): JWTVerifyGetKey {
  // Cached; refetched on an unknown kid (auth rotated its key) at most every 30 s.
  return createRemoteJWKSet(new URL(jwksUrl), { cooldownDuration: 30_000, cacheMaxAge: 300_000, timeoutDuration: 3_000 })
}

export function createVerifier(keys: JWTVerifyGetKey, issuer: string, audience: string): Verifier {
  return async (token) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience,
      algorithms: ['RS256'],
      typ: 'at+jwt',
      requiredClaims: REQUIRED_CLAIMS,
      clockTolerance: 30,
    })
    const userId = Number(payload.sub)
    const companyId = payload['cid']
    if (!Number.isSafeInteger(userId) || userId <= 0 || typeof companyId !== 'number' || !Number.isSafeInteger(companyId)) {
      throw new errors.JWTClaimValidationFailed('sub and cid must be integer ids', payload)
    }
    const email = typeof payload['email'] === 'string' ? payload['email'] : `user-${userId}`
    return {
      userId,
      companyId,
      email,
      role: typeof payload['role'] === 'string' ? payload['role'] : 'viewer',
      plan: typeof payload['plan'] === 'string' ? payload['plan'] : 'free',
      entitlements: parseEntitlements(payload['ent']),
    }
  }
}

/**
 * Tokens issued before F10 have no `ent` (they expire within 10 minutes of the deploy); a
 * malformed one is ignored the same way. Either way only the global limits apply. Remove this
 * fallback once every running token carries the claim (F12).
 */
function parseEntitlements(raw: unknown): Entitlements | null {
  if (raw === undefined) return null
  const parsed = entitlementsClaim.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function requireAuth(verify: Verifier): RequestHandler {
  return async (req, res, next) => {
    const [scheme, token] = (req.headers.authorization ?? '').split(' ')
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      next(new HttpError(401, 'unauthenticated', 'Bearer token required'))
      return
    }
    try {
      req.identity = await verify(token)
    } catch (err) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      if (err instanceof errors.JWTExpired) {
        next(new HttpError(401, 'token_expired', 'Access token expired'))
      } else if (err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout)) {
        next(new HttpError(401, 'invalid_token', 'Invalid access token'))
      } else {
        // Key set unreachable (network) rather than a bad token.
        req.log.error({ err }, 'token verification unavailable')
        next(new HttpError(503, 'auth_unavailable', 'Token verification unavailable'))
      }
      return
    }
    next()
  }
}

/** The identity set by requireAuth; only call inside authenticated routes. */
export function identityOf(req: { identity?: Identity }): Identity {
  if (!req.identity) throw new HttpError(401, 'unauthenticated', 'Not authenticated')
  return req.identity
}

// Roles until F8 refines them: owner and admin manage everything in their company, creators
// upload and manage their own videos, viewers only watch.
const UPLOAD_ROLES = new Set(['owner', 'admin', 'creator'])
const MANAGE_ANY_ROLES = new Set(['owner', 'admin'])

export const canUpload = (identity: Identity) => UPLOAD_ROLES.has(identity.role)

export const canManage = (identity: Identity, uploaderId: number) =>
  MANAGE_ANY_ROLES.has(identity.role) || (identity.userId === uploaderId && canUpload(identity))
