-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "VideoStatus" AS ENUM ('pending_upload', 'uploaded', 'processing', 'ready', 'failed');

-- CreateTable
CREATE TABLE "videos" (
    "id" UUID NOT NULL,
    "company_id" INTEGER NOT NULL,
    "uploader_id" INTEGER NOT NULL,
    "uploader_display" VARCHAR(320) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(5000) NOT NULL DEFAULT '',
    "status" "VideoStatus" NOT NULL DEFAULT 'pending_upload',
    "original_filename" VARCHAR(255) NOT NULL,
    "content_type" VARCHAR(100) NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "raw_key" VARCHAR(512) NOT NULL,
    "hls_playlist_key" VARCHAR(512),
    "duration_seconds" INTEGER,
    "failure_reason" VARCHAR(1000),
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "uploaded_at" TIMESTAMPTZ(6),

    CONSTRAINT "videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" UUID NOT NULL,
    "company_id" INTEGER NOT NULL,
    "type" VARCHAR(100) NOT NULL,
    "version" INTEGER NOT NULL,
    "key" VARCHAR(100) NOT NULL,
    "data" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(6),

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "videos_company_id_id_idx" ON "videos"("company_id", "id" DESC);

-- CreateIndex
CREATE INDEX "videos_company_id_status_idx" ON "videos"("company_id", "status");

-- CreateIndex
CREATE INDEX "outbox_published_at_occurred_at_idx" ON "outbox"("published_at", "occurred_at");

