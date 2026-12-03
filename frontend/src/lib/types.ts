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

// --- Billing (F10) ---

export type PlanId = 'free' | 'pro' | 'business'

export type PlanLimits = {
  storage_bytes: number | null
  transcode_minutes_per_month: number | null
  seats: number | null
  active_links: number | null
  max_upload_bytes: number
  leak_tracing: boolean
}

export type Plan = { id: PlanId; name: string; rank: number; limits: PlanLimits; list_price_usd_cents: number | null }

export type CheckoutConfig = { provider: 'fake' | 'paddle'; environment: 'sandbox'; client_token: string | null }

export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'paused' | 'canceled'

export type BillingState = {
  plan: Plan | null
  subscription: {
    plan: PlanId
    status: SubscriptionStatus
    currency_code: string
    current_period_starts_at: string | null
    current_period_ends_at: string | null
    next_billed_at: string | null
    scheduled_change: { action: string; effective_at: string | null } | null
  } | null
  seats: { used: number; limit: number | null }
  past_due: boolean
  multiple_live: boolean
  has_customer: boolean
  checkout: CheckoutConfig
}

export type Usage = {
  plan: string
  period: { start: string; end: string }
  storage_bytes: number
  transcode_seconds: number
  active_links: number
  limits: {
    storage_bytes: number | null
    transcode_minutes: number | null
    active_links: number | null
    max_upload_bytes: number
    leak_tracing: boolean
  } | null
}

export type Invoice = {
  id: string
  invoice_number: string | null
  status: string
  currency_code: string
  subtotal: number
  tax: number
  total: number
  billed_at: string | null
}
