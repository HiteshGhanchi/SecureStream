// The media-service OpenAPI document (F13). The service serves no docs routes; openapi.json is the
// published spec (`npm run openapi`), and tests/openapi.test.ts fails when it is out of date or
// when a route exists in only one of the code and the spec. Request bodies come from the zod
// schemas the routes validate with; response shapes are written here next to the route list.
import { z } from 'zod'
import { MOUNTS } from './mounts.js'
import { createUploadBody, listQuery, updateBody } from './videos/routes.js'
import { createSharesBody, verifyBody } from './sharing.js'
import { heartbeatBody } from './playback.js'

type Json = Record<string, unknown>

const input = (schema: z.ZodType): Json => {
  const generated = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' }) as Json
  delete generated['$schema'] // the document is OpenAPI 3.1, whose own dialect applies
  return generated
}

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` })
const str = (extra: Json = {}): Json => ({ type: 'string', ...extra })
const dateTime = (extra: Json = {}): Json => ({ type: 'string', format: 'date-time', ...extra })
const nullable = (schema: Json): Json => ({ oneOf: [schema, { type: 'null' }] })
const object = (properties: Record<string, Json>, required = Object.keys(properties)): Json => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const LINK_STATUSES = ['active', 'revoked', 'expired', 'exhausted', 'unavailable']
const VIDEO_STATUSES = ['pending_upload', 'uploaded', 'processing', 'ready', 'failed']

const shareProperties: Record<string, Json> = {
    id: str({ format: 'uuid' }),
    url: str({ description: 'The recipient link (the app address plus /s/<slug>).' }),
    recipient_email: str({ format: 'email' }),
    status: str({ enum: LINK_STATUSES }),
    expires_at: nullable(dateTime()),
    max_views: nullable({ type: 'integer' }),
    view_count: { type: 'integer' },
    last_viewed_at: nullable(dateTime()),
    revoked_at: nullable(dateTime()),
    created_at: dateTime(),
    created_by: object({ id: { type: 'integer' }, display: nullable(str()) }),
    max_position_seconds: { type: 'integer' },
    watched_seconds: { type: 'integer' },
  }

const schemas: Record<string, Json> = {
  Error: object(
    {
      detail: str(),
      code: str({ description: 'Stable machine-readable code, for example not_found or plan_limit_reached.' }),
      details: { description: 'Extra data for some codes (the plan limit, the allowed types).' },
      request_id: str({ description: 'The X-Request-Id of the request; quote it when reporting a problem.' }),
    },
    ['detail', 'request_id'],
  ),
  Video: object({
    id: str({ format: 'uuid' }),
    title: str(),
    description: nullable(str()),
    status: str({ enum: VIDEO_STATUSES }),
    uploader: object({ id: { type: 'integer' }, display: nullable(str()) }),
    original_filename: str(),
    content_type: str(),
    size_bytes: { type: 'integer' },
    duration_seconds: nullable({ type: 'number' }),
    renditions: { type: 'array', items: object({ name: str(), width: { type: 'integer' }, height: { type: 'integer' } }) },
    thumbnail_url: nullable(str({ description: 'Presigned and short-lived: the bucket is private.' })),
    poster_url: nullable(str({ description: 'Presigned and short-lived.' })),
    view_count: { type: 'integer' },
    failure_reason: nullable(str()),
    created_at: dateTime(),
    updated_at: dateTime(),
    uploaded_at: nullable(dateTime()),
  }),
  VideoEnvelope: object({ video: ref('Video') }),
  UploadStarted: object({
    video: ref('Video'),
    upload: object({
      method: str({ enum: ['POST'] }),
      url: str({ description: 'Presigned storage URL; post the file there, not to this API.' }),
      fields: { type: 'object', additionalProperties: { type: 'string' }, description: 'Form fields to send before the file.' },
      expires_at: dateTime(),
    }),
  }),
  VideoPage: object({ items: { type: 'array', items: ref('Video') }, next_cursor: nullable(str({ format: 'uuid' })) }),
  Share: object(shareProperties),
  SharesCreated: object({
    shares: { type: 'array', items: object({ ...shareProperties, email_sent: { type: 'boolean' } }) },
  }),
  SharesList: object({ shares: { type: 'array', items: ref('Share') } }),
  Views: object({
    views: {
      type: 'array',
      items: object({
        session_id: str({ format: 'uuid' }),
        viewer: object({
          kind: str({ enum: ['user', 'recipient'] }),
          email: str(),
          user_id: nullable({ type: 'integer' }),
          share_id: nullable(str({ format: 'uuid' })),
        }),
        counted_as_view: { type: 'boolean' },
        started_at: dateTime(),
        last_seen_at: dateTime(),
        max_position_seconds: { type: 'integer' },
        watched_seconds: { type: 'integer' },
        completed: { type: 'boolean', description: 'The furthest position reached 90% of the duration.' },
      }),
    },
  }),
  PlaybackStarted: object({
    session_id: str({ format: 'uuid' }),
    playlist_url: str({ description: 'HLS master playlist. The playback token is part of the path.' }),
    heartbeat_url: str(),
    heartbeat_interval_seconds: { type: 'integer' },
    expires_at: dateTime({ description: 'The playback token stops working at this time.' }),
    watermark: object({ text: str({ description: 'The viewer’s email, drawn over the video.' }) }),
  }),
  Usage: object({
    plan: str(),
    period: object({ start: dateTime(), end: dateTime() }),
    storage_bytes: { type: 'integer' },
    transcode_seconds: { type: 'integer' },
    active_links: { type: 'integer' },
    limits: object({
      v: { type: 'integer' },
      storage_bytes: nullable({ type: 'integer' }),
      transcode_minutes: nullable({ type: 'integer' }),
      active_links: nullable({ type: 'integer' }),
      max_upload_bytes: { type: 'integer' },
      leak_tracing: { type: 'boolean' },
    }),
  }),
  ShareLanding: object({
    status: str({ enum: LINK_STATUSES }),
    shared_by: nullable(str()),
    recipient: str({ description: 'The recipient address with most of the name hidden.' }),
    expires_at: nullable(dateTime()),
  }),
  CodeSent: object({ sent_to: str(), expires_in_seconds: { type: 'integer' } }),
  Verified: object({
    viewer_token: str({ description: 'Bearer token for POST /api/media/share/{slug}/playback; good for this link only.' }),
    expires_at: dateTime(),
    video: object({ title: str(), duration_seconds: nullable({ type: 'number' }), poster_url: nullable(str()) }),
  }),
}

const errorResponse = (description: string): Json => ({
  description,
  content: { 'application/json': { schema: ref('Error') } },
})

const ERRORS: Record<string, Json> = {
  '400': errorResponse('Invalid request (code invalid_request or invalid_body).'),
  '401': errorResponse('Missing, invalid or expired credential.'),
  '403': errorResponse('The role cannot do this, or a plan limit was reached (code plan_limit_reached).'),
  '409': errorResponse('Conflict: the upload is missing or does not match what was declared, or the video is not available (codes upload_missing, upload_invalid, video_unavailable).'),
  '410': errorResponse('The link has expired or reached its view limit (codes link_expired, link_exhausted).'),
  '413': errorResponse('The file is larger than the upload limit (code too_large; details say the limit and whether the plan or the server sets it).'),
  '415': errorResponse('This file type is not supported (code unsupported_type; details list the allowed types).'),
  '404': errorResponse('Not found. A resource of another company looks the same as one that does not exist.'),
  '429': errorResponse('Rate limited by the gateway (the gateway answers; see its Retry-After header).'),
}

const json = (schemaName: string, description: string, status = '200'): Record<string, Json> => ({
  [status]: { description, content: { 'application/json': { schema: ref(schemaName) } } },
})
const noContent = (description: string): Record<string, Json> => ({ '204': { description } })

const bodyOf = (schema: z.ZodType): Json => ({
  required: true,
  content: { 'application/json': { schema: input(schema) } },
})

const idParam: Json = { name: 'id', in: 'path', required: true, schema: str({ format: 'uuid' }) }
const shareIdParam: Json = { name: 'shareId', in: 'path', required: true, schema: str({ format: 'uuid' }) }
const slugParam: Json = {
  name: 'slug',
  in: 'path',
  required: true,
  description: '12 letters and digits.',
  schema: str({ pattern: '^[0-9A-Za-z]{12}$' }),
}
const tokenParam: Json = {
  name: 'token',
  in: 'path',
  required: true,
  description: 'The playback token from a playback start. It is the credential.',
  schema: str(),
}

interface Operation {
  method: 'get' | 'post' | 'patch' | 'delete'
  path: string
  tag: string
  summary: string
  description?: string
  security: 'bearer' | 'none'
  parameters?: Json[]
  body?: Json
  responses: Record<string, Json>
  errors: string[]
}

const listParameters: Json[] = [
  { name: 'q', in: 'query', schema: str({ maxLength: 200 }), description: 'Matches the title and description, case-insensitive.' },
  { name: 'status', in: 'query', schema: str({ enum: VIDEO_STATUSES }) },
  { name: 'uploader', in: 'query', schema: str({ enum: ['me'] }), description: 'Only the caller’s own videos.' },
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
  { name: 'cursor', in: 'query', schema: str({ format: 'uuid' }), description: 'The next_cursor of the previous page.' },
]

// listQuery is the validation used by the route; it is referenced so a rename there breaks this file.
void listQuery

const V = MOUNTS.videos
const operations: Operation[] = [
  { method: 'get', path: '/health', tag: 'ops', summary: 'Liveness', security: 'none', responses: { '200': { description: 'The process is up.' } }, errors: [] },
  {
    method: 'get',
    path: '/ready',
    tag: 'ops',
    summary: 'Readiness',
    description: 'Answers 503 when the database does not respond.',
    security: 'none',
    responses: { '200': { description: 'The database answers.' }, '503': { description: 'The database does not answer.' } },
    errors: [],
  },
  {
    method: 'post',
    path: `${V}/uploads`,
    tag: 'videos',
    summary: 'Start an upload',
    description:
      'Creates the video (status pending_upload) and returns a presigned form to post the file to storage. The server chooses the storage key. Refused when the plan’s storage or processing minutes would be exceeded (403 plan_limit_reached), the file is too large (413 too_large) or its type is not allowed (415 unsupported_type).',
    security: 'bearer',
    body: bodyOf(createUploadBody),
    responses: json('UploadStarted', 'The video row and the storage form.', '201'),
    errors: ['400', '401', '403', '413', '415'],
  },
  {
    method: 'post',
    path: `${V}/{id}/upload-complete`,
    tag: 'videos',
    summary: 'Finish an upload',
    description:
      'Checks the object in storage against what was declared, marks the video uploaded and queues transcoding. Safe to call twice. Only the uploader.',
    security: 'bearer',
    parameters: [idParam],
    responses: json('VideoEnvelope', 'The video.'),
    errors: ['401', '403', '404', '409'],
  },
  {
    method: 'get',
    path: `${V}/`,
    tag: 'videos',
    summary: 'List the company’s videos',
    description: 'Newest first, with keyset pagination. Unfinished uploads are shown only to their uploader.',
    security: 'bearer',
    parameters: listParameters,
    responses: json('VideoPage', 'One page.'),
    errors: ['400', '401'],
  },
  {
    method: 'get',
    path: `${V}/{id}`,
    tag: 'videos',
    summary: 'Get one video',
    security: 'bearer',
    parameters: [idParam],
    responses: json('VideoEnvelope', 'The video.'),
    errors: ['401', '404'],
  },
  {
    method: 'patch',
    path: `${V}/{id}`,
    tag: 'videos',
    summary: 'Edit title or description',
    description: 'The uploader, or an owner or admin.',
    security: 'bearer',
    parameters: [idParam],
    body: { required: true, content: { 'application/json': { schema: { ...input(updateBody), minProperties: 1 } } } },
    responses: json('VideoEnvelope', 'The updated video.'),
    errors: ['400', '401', '403', '404'],
  },
  {
    method: 'delete',
    path: `${V}/{id}`,
    tag: 'videos',
    summary: 'Delete a video',
    description: 'Removes the stored files and the row. The uploader, or an owner or admin.',
    security: 'bearer',
    parameters: [idParam],
    responses: noContent('Deleted.'),
    errors: ['401', '403', '404'],
  },
  {
    method: 'post',
    path: `${V}/{id}/playback`,
    tag: 'playback',
    summary: 'Watch a video as a signed-in employee',
    description: 'Starts a playback session and returns a short-lived playback token inside the URLs. Counts as a view.',
    security: 'bearer',
    parameters: [idParam],
    responses: json('PlaybackStarted', 'The session.', '201'),
    errors: ['401', '403', '404'],
  },
  {
    method: 'post',
    path: `${V}/{id}/shares`,
    tag: 'sharing',
    summary: 'Share a video with recipients',
    description:
      'Creates one link per email address (up to 20) and emails each recipient. Counts against the plan’s active links (403 plan_limit_reached).',
    security: 'bearer',
    parameters: [idParam],
    body: bodyOf(createSharesBody),
    responses: json('SharesCreated', 'The new links.', '201'),
    errors: ['400', '401', '403', '404'],
  },
  {
    method: 'get',
    path: `${V}/{id}/shares`,
    tag: 'sharing',
    summary: 'List a video’s share links',
    description: 'The newest 500, with how far each recipient watched.',
    security: 'bearer',
    parameters: [idParam],
    responses: json('SharesList', 'The links.'),
    errors: ['401', '403', '404'],
  },
  {
    method: 'delete',
    path: `${V}/{id}/shares/{shareId}`,
    tag: 'sharing',
    summary: 'Revoke a share link',
    description: 'Idempotent: an already revoked link keeps its first revocation time.',
    security: 'bearer',
    parameters: [idParam, shareIdParam],
    responses: noContent('Revoked.'),
    errors: ['401', '403', '404'],
  },
  {
    method: 'get',
    path: `${V}/{id}/views`,
    tag: 'sharing',
    summary: 'Who watched and how far',
    description: 'The newest 200 playback sessions of the video.',
    security: 'bearer',
    parameters: [idParam],
    responses: json('Views', 'The sessions.'),
    errors: ['401', '403', '404'],
  },
  {
    method: 'get',
    path: `${MOUNTS.usage}/`,
    tag: 'usage',
    summary: 'The company’s usage this month next to its plan limits',
    security: 'bearer',
    responses: json('Usage', 'Usage and limits (null means unlimited).'),
    errors: ['401'],
  },
  {
    method: 'get',
    path: `${MOUNTS.share}/{slug}`,
    tag: 'recipient',
    summary: 'What a recipient sees before proving who they are',
    description: 'No title and no poster, only the status of the link.',
    security: 'none',
    parameters: [slugParam],
    responses: json('ShareLanding', 'The link’s status.'),
    errors: ['404'],
  },
  {
    method: 'post',
    path: `${MOUNTS.share}/{slug}/code`,
    tag: 'recipient',
    summary: 'Email a one-time code to the recipient',
    description:
      'Always sent to the address the link was made for. Refused while the link is not active (403 link_revoked, 410 link_expired or link_exhausted, 409 video_unavailable). Rate limited per link; a Retry-After header says how long to wait.',
    security: 'none',
    parameters: [slugParam],
    responses: json('CodeSent', 'The code was sent.', '202'),
    errors: ['403', '404', '409', '410', '429'],
  },
  {
    method: 'post',
    path: `${MOUNTS.share}/{slug}/verify`,
    tag: 'recipient',
    summary: 'Exchange the emailed code for a viewer token',
    description: 'Wrong codes answer 400 invalid_code; too many answer 429 too_many_attempts and the code must be requested again.',
    security: 'none',
    parameters: [slugParam],
    body: bodyOf(verifyBody),
    responses: json('Verified', 'The viewer token.'),
    errors: ['400', '404', '429'],
  },
  {
    method: 'post',
    path: `${MOUNTS.share}/{slug}/playback`,
    tag: 'recipient',
    summary: 'Watch as a verified recipient',
    description: 'Send the viewer token as a Bearer credential. It is good for this link only. Counts as a view unless it resumes a recent session.',
    security: 'none',
    parameters: [slugParam, { name: 'Authorization', in: 'header', required: true, schema: str(), description: 'Bearer <viewer_token>' }],
    responses: json('PlaybackStarted', 'The session.', '201'),
    errors: ['401', '403', '404', '409', '410'],
  },
  {
    method: 'get',
    path: `${MOUNTS.playback}/{token}/master.m3u8`,
    tag: 'playback',
    summary: 'HLS master playlist',
    description: 'The credential is the playback token in the path. Renditions are rewritten to this API.',
    security: 'none',
    parameters: [tokenParam],
    responses: { '200': { description: 'An HLS playlist.', content: { 'application/vnd.apple.mpegurl': { schema: str() } } } },
    errors: ['401', '404'],
  },
  {
    method: 'get',
    path: `${MOUNTS.playback}/{token}/{rendition}/index.m3u8`,
    tag: 'playback',
    summary: 'HLS playlist of one rendition',
    description: 'Segment URLs in it are presigned storage URLs and expire quickly.',
    security: 'none',
    parameters: [tokenParam, { name: 'rendition', in: 'path', required: true, schema: str({ pattern: '^[0-9]{2,4}p$' }), description: 'For example 720p.' }],
    responses: { '200': { description: 'An HLS playlist.', content: { 'application/vnd.apple.mpegurl': { schema: str() } } } },
    errors: ['401', '404'],
  },
  {
    method: 'post',
    path: `${MOUNTS.playback}/{token}/heartbeat`,
    tag: 'playback',
    summary: 'Report playback progress',
    description: 'Sent every heartbeat_interval_seconds. Heartbeats that arrive much faster than that are ignored.',
    security: 'none',
    parameters: [tokenParam],
    body: bodyOf(heartbeatBody),
    responses: noContent('Accepted (or ignored).'),
    errors: ['400', '401'],
  },
]

const toOpenApiPath = (path: string): string => path.replace(/\/+$/, '') || '/'

export function build(): Json {
  const paths: Record<string, Record<string, Json>> = {}
  for (const op of operations) {
    const entry: Json = {
      tags: [op.tag],
      summary: op.summary,
      ...(op.description ? { description: op.description } : {}),
      operationId: `${op.method}_${toOpenApiPath(op.path).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
      ...(op.parameters ? { parameters: op.parameters } : {}),
      ...(op.body ? { requestBody: op.body } : {}),
      responses: { ...op.responses, ...Object.fromEntries(op.errors.map((code) => [code, ref2(code)])) },
      security: op.security === 'bearer' ? [{ bearerAuth: [] }] : [],
    }
    const key = toOpenApiPath(op.path)
    paths[key] = { ...paths[key], [op.method]: entry }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'SecureStream media service',
      version: '1.0.0',
      description:
        'Videos, uploads, share links, recipient verification, playback and usage. Reached through the API gateway, which verifies the access token. Error bodies are {detail, code, details, request_id}.',
    },
    servers: [{ url: 'http://localhost:8001', description: 'Through the gateway (local stack)' }],
    tags: ['ops', 'videos', 'playback', 'sharing', 'recipient', 'usage'].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'The access token issued by the auth service.' } },
      responses: Object.fromEntries(Object.entries(ERRORS).map(([code, value]) => [`Error${code}`, value])),
      schemas,
    },
  }
}

function ref2(code: string): Json {
  return { $ref: `#/components/responses/Error${code}` }
}

export function render(): string {
  return `${JSON.stringify(build(), null, 2)}\n`
}

/** The "METHOD /path" of every operation in the document, for the drift test. */
export function operationKeys(): string[] {
  return operations.map((op) => `${op.method.toUpperCase()} ${toOpenApiPath(op.path)}`).sort()
}
