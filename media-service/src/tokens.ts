// Tokens media-service issues and verifies itself (no other service reads them), so HMAC-signed:
// - playback tokens: 5 minutes, bound to one playback session, video and viewer; they appear in
//   playlist URLs because players cannot add headers;
// - viewer tokens: a share-link recipient who proved their email, scoped to that one link.
// Each purpose has its own key derived from PLAYBACK_TOKEN_SECRET, so one can never pass as another.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { errors, jwtVerify, SignJWT } from 'jose'

const ISSUER = 'media-service'

export interface PlaybackClaims {
  sid: string // playback session id
  vid: string
  cid: number
  kind: 'user' | 'recipient'
  lid?: string // share link id, for recipients
}

export interface ViewerClaims {
  lid: string
  vid: string
  cid: number
  email: string
}

export class TokenError extends Error {
  constructor(readonly expired: boolean) {
    super(expired ? 'Token expired' : 'Invalid token')
  }
}

const derive = (secret: string, purpose: string) => createHmac('sha256', secret).update(`securestream:${purpose}`).digest()

export class Tokens {
  private readonly playbackKey: Uint8Array
  private readonly viewerKey: Uint8Array
  private readonly codeKey: Buffer

  constructor(secret: string) {
    this.playbackKey = derive(secret, 'playback-token')
    this.viewerKey = derive(secret, 'viewer-token')
    this.codeKey = derive(secret, 'share-code')
  }

  private async sign(claims: object, key: Uint8Array, typ: string, ttlSeconds: number) {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000)
    const token = await new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'HS256', typ })
      .setIssuer(ISSUER)
      .setAudience(typ)
      .setIssuedAt()
      .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
      .sign(key)
    return { token, expiresAt }
  }

  private async verify(token: string, key: Uint8Array, typ: string) {
    try {
      const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'], issuer: ISSUER, audience: typ, typ })
      return payload
    } catch (err) {
      throw new TokenError(err instanceof errors.JWTExpired)
    }
  }

  signPlayback(claims: PlaybackClaims, ttlSeconds: number) {
    return this.sign(claims, this.playbackKey, 'playback', ttlSeconds)
  }

  async verifyPlayback(token: string): Promise<PlaybackClaims> {
    const p = await this.verify(token, this.playbackKey, 'playback')
    if (typeof p['sid'] !== 'string' || typeof p['vid'] !== 'string' || typeof p['cid'] !== 'number') throw new TokenError(false)
    if (p['kind'] !== 'user' && p['kind'] !== 'recipient') throw new TokenError(false)
    return {
      sid: p['sid'],
      vid: p['vid'],
      cid: p['cid'],
      kind: p['kind'],
      ...(typeof p['lid'] === 'string' ? { lid: p['lid'] } : {}),
    }
  }

  signViewer(claims: ViewerClaims, ttlSeconds: number) {
    return this.sign(claims, this.viewerKey, 'share-viewer', ttlSeconds)
  }

  async verifyViewer(token: string): Promise<ViewerClaims> {
    const p = await this.verify(token, this.viewerKey, 'share-viewer')
    if (typeof p['lid'] !== 'string' || typeof p['vid'] !== 'string' || typeof p['cid'] !== 'number' || typeof p['email'] !== 'string') {
      throw new TokenError(false)
    }
    return { lid: p['lid'], vid: p['vid'], cid: p['cid'], email: p['email'] }
  }

  /** Keyed hash of a one-time code, bound to its link: a leaked table alone does not reveal codes. */
  hashCode(linkId: string, code: string): string {
    return createHmac('sha256', this.codeKey).update(`${linkId}:${code}`).digest('hex')
  }

  codeMatches(linkId: string, code: string, hash: string): boolean {
    const expected = Buffer.from(this.hashCode(linkId, code), 'hex')
    const actual = Buffer.from(hash, 'hex')
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  }
}
