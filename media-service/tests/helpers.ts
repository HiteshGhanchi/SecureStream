// Shared test fixtures: real RS256 keys and tokens shaped like auth's, a config, and an
// in-memory storage fake.
import { randomUUID } from 'node:crypto'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose'
import { createApp } from '../src/app.js'
import { createVerifier } from '../src/auth.js'
import { loadConfig, type Config } from '../src/config.js'
import type { Db } from '../src/db.js'
import type { Mail, Mailer } from '../src/mailer.js'
import type { PresignedUpload, Storage, StoredObject } from '../src/storage.js'
import { Tokens } from '../src/tokens.js'

export const ISSUER = 'securestream-auth'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' }
export const keySet = createLocalJWKSet({ keys: [jwk] })
export const verify = createVerifier(keySet, ISSUER, 'media-service')

export interface TokenOptions {
  sub?: string
  cid?: number
  email?: string
  role?: string
  plan?: string
  audience?: string | string[]
  issuer?: string
  typ?: string
  expiresIn?: string | number
  key?: CryptoKey
  extra?: JWTPayload
  /** The plan's limits (`ent` claim), over the Free plan's; null leaves the claim out. */
  ent?: Partial<EntitlementsClaim> | null
}

export interface EntitlementsClaim {
  v: 1
  storage_bytes: number | null
  transcode_minutes: number | null
  active_links: number | null
  max_upload_bytes: number
  leak_tracing: boolean
}

const GIB = 1024 ** 3
/** The seeded Free plan (auth migration d8f3a1c6b2e4). */
export const FREE_ENT: EntitlementsClaim = {
  v: 1,
  storage_bytes: 5 * GIB,
  transcode_minutes: 60,
  active_links: 10,
  max_upload_bytes: 1 * GIB,
  leak_tracing: false,
}

export async function makeToken(options: TokenOptions = {}): Promise<string> {
  return new SignJWT({
    cid: options.cid ?? 1,
    email: options.email ?? 'alice@companya.com',
    role: options.role ?? 'creator',
    plan: options.plan ?? 'free',
    ...(options.ent === null ? {} : { ent: { ...FREE_ENT, ...options.ent } }),
    ...options.extra,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: options.typ ?? 'at+jwt' })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? ['api-gateway', 'media-service'])
    .setSubject(options.sub ?? '10')
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '10m')
    .sign(options.key ?? privateKey)
}

export const bearer = async (options: TokenOptions = {}) => ({ Authorization: `Bearer ${await makeToken(options)}` })

export const testConfig: Config = loadConfig({
  DATABASE_URL: 'postgresql://unused',
  AUTH_JWKS_URL: 'http://auth.test/auth/.well-known/jwks.json',
  AWS_REGION: 'us-east-1',
  AWS_ENDPOINT: 'http://storage.internal:8333',
  AWS_PRESIGN_ENDPOINT: 'http://localhost:8333',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  S3_RAW_BUCKET: 'raw',
  S3_HLS_BUCKET: 'hls',
  MAX_UPLOAD_BYTES: String(100 * 1024 * 1024),
  LOG_LEVEL: 'silent',
  PLAYBACK_TOKEN_SECRET: 'test-secret-for-playback-tokens-0123456789',
})

export const tokens = new Tokens(testConfig.PLAYBACK_TOKEN_SECRET)

export class FakeMailer implements Mailer {
  sent: Mail[] = []
  fail = false
  async send(mail: Mail) {
    if (this.fail) throw new Error('smtp down')
    this.sent.push(mail)
  }
  /** The last 6-digit code emailed to an address. */
  codeFor(email: string): string | undefined {
    const mail = [...this.sent].reverse().find((m) => m.to === email && /code/i.test(m.subject))
    return mail?.subject.match(/(\d{6})/)?.[1]
  }
}

export class FakeStorage implements Storage {
  objects = new Map<string, StoredObject>()
  texts = new Map<string, string>()
  presigned: { key: string; contentType: string; maxBytes: number }[] = []
  deleted: { rawKey: string; hlsPrefix: string }[] = []
  failDeletes = false

  async presignUpload(key: string, contentType: string, maxBytes: number, ttlSeconds: number): Promise<PresignedUpload> {
    this.presigned.push({ key, contentType, maxBytes })
    return { url: 'http://localhost:8333/raw', fields: { key }, expiresAt: new Date(Date.now() + ttlSeconds * 1000) }
  }

  async headRaw(key: string): Promise<StoredObject | null> {
    return this.objects.get(key) ?? null
  }

  async getText(key: string): Promise<string | null> {
    return this.texts.get(key) ?? null
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    return `http://localhost:8333/hls/${key}?expires=${ttlSeconds}&signature=test`
  }

  async deleteVideoObjects(rawKey: string, hlsPrefix: string): Promise<void> {
    if (this.failDeletes) throw new Error('storage down')
    this.deleted.push({ rawKey, hlsPrefix })
    this.objects.delete(rawKey)
  }
}

/** A Db that fails the test if a route touches the database. */
export const noDb = new Proxy({} as Db, {
  get(_target, property) {
    throw new Error(`unexpected database access: ${String(property)}`)
  },
})

export function buildApp(
  db: Db = noDb,
  storage: Storage = new FakeStorage(),
  config: Config = testConfig,
  mailer: Mailer = new FakeMailer(),
) {
  return createApp({ config, db, storage, verify, tokens, mailer })
}
