/** Shapes returned by auth (`/auth/*`) and media-service (`/api/media/*`). */

export type Role = 'owner' | 'admin' | 'creator' | 'viewer'

export type User = {
  id: number
  email: string
  role: Role
  is_active: boolean
  sso_linked: boolean
  invited_by: number | null
  last_login_at: string | null
  created_at: string | null
}

export type Company = {
  id: number
  name: string
  domain: string
  domain_verified: boolean
  plan: string
  default_role: Role
  sso: {
    enabled: boolean
    issuer_url: string | null
    client_id: string | null
    redirect_uri: string
  }
  domain_verification?: { type: 'TXT'; name: string; value: string }
}

export type Me = { user: User; company: Company }

export type VideoStatus = 'pending_upload' | 'uploaded' | 'processing' | 'ready' | 'failed'

export type Video = {
  id: string
  title: string
  description: string
  status: VideoStatus
  uploader: { id: number; display: string }
  original_filename: string
  content_type: string
  size_bytes: number
  duration_seconds: number | null
  renditions: { name: string; width: number; height: number }[]
  thumbnail_url: string | null
  poster_url: string | null
  view_count: number
  failure_reason: string | null
  created_at: string
  updated_at: string
  uploaded_at: string | null
}

export type VideoPage = { items: Video[]; next_cursor: string | null }

export type UploadStart = {
  video: Video
  upload: { method: 'POST'; url: string; fields: Record<string, string>; expires_at: string }
}

export type Playback = {
  session_id: string
  playlist_url: string
  heartbeat_url: string
  heartbeat_interval_seconds: number
  expires_at: string
  watermark: { text: string }
}

export type ShareStatus = 'active' | 'revoked' | 'expired' | 'exhausted' | 'unavailable'

export type Share = {
  id: string
  url: string
  recipient_email: string
  status: ShareStatus
  expires_at: string | null
  max_views: number | null
  view_count: number
  last_viewed_at: string | null
  revoked_at: string | null
  created_at: string
  created_by: { id: number; display: string }
  max_position_seconds: number
  watched_seconds: number
  email_sent?: boolean
}

export type View = {
  session_id: string
  viewer: { kind: 'user' | 'recipient'; email: string; user_id: number | null; share_id: string | null }
  counted_as_view: boolean
  started_at: string
  last_seen_at: string
  max_position_seconds: number
  watched_seconds: number
  completed: boolean
}

export type ShareLanding = {
  status: ShareStatus
  shared_by: string
  recipient: string
  expires_at: string | null
}

export type ShareVerified = {
  viewer_token: string
  expires_at: string
  video: { title: string; duration_seconds: number | null; poster_url: string | null }
}

export const MANAGERS: readonly Role[] = ['owner', 'admin']
export const UPLOADERS: readonly Role[] = ['owner', 'admin', 'creator']
