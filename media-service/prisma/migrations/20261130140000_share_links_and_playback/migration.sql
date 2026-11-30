-- CreateEnum
CREATE TYPE "ViewerKind" AS ENUM ('user', 'recipient');

-- CreateTable
CREATE TABLE "share_links" (
    "id" UUID NOT NULL,
    "company_id" INTEGER NOT NULL,
    "video_id" UUID NOT NULL,
    "slug" VARCHAR(32) NOT NULL,
    "recipient_email" VARCHAR(320) NOT NULL,
    "created_by" INTEGER NOT NULL,
    "created_by_display" VARCHAR(320) NOT NULL,
    "expires_at" TIMESTAMPTZ(6),
    "max_views" INTEGER,
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "revoked_at" TIMESTAMPTZ(6),
    "last_viewed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "share_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "share_codes" (
    "id" UUID NOT NULL,
    "company_id" INTEGER NOT NULL,
    "link_id" UUID NOT NULL,
    "code_hash" VARCHAR(64) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "consumed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "share_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "playback_sessions" (
    "id" UUID NOT NULL,
    "company_id" INTEGER NOT NULL,
    "video_id" UUID NOT NULL,
    "viewer_kind" "ViewerKind" NOT NULL,
    "user_id" INTEGER,
    "share_link_id" UUID,
    "viewer_email" VARCHAR(320) NOT NULL,
    "counted_as_view" BOOLEAN NOT NULL DEFAULT true,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_heartbeat_at" TIMESTAMPTZ(6),
    "max_position_seconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "watched_seconds" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "playback_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "share_links_slug_key" ON "share_links"("slug");

-- CreateIndex
CREATE INDEX "share_links_company_id_video_id_idx" ON "share_links"("company_id", "video_id");

-- CreateIndex
CREATE INDEX "share_codes_link_id_created_at_idx" ON "share_codes"("link_id", "created_at");

-- CreateIndex
CREATE INDEX "playback_sessions_company_id_video_id_started_at_idx" ON "playback_sessions"("company_id", "video_id", "started_at" DESC);

-- CreateIndex
CREATE INDEX "playback_sessions_share_link_id_started_at_idx" ON "playback_sessions"("share_link_id", "started_at" DESC);

-- CreateIndex
CREATE INDEX "playback_sessions_video_id_user_id_started_at_idx" ON "playback_sessions"("video_id", "user_id", "started_at" DESC);

-- AddForeignKey
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_codes" ADD CONSTRAINT "share_codes_link_id_fkey" FOREIGN KEY ("link_id") REFERENCES "share_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "playback_sessions" ADD CONSTRAINT "playback_sessions_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "playback_sessions" ADD CONSTRAINT "playback_sessions_share_link_id_fkey" FOREIGN KEY ("share_link_id") REFERENCES "share_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;

