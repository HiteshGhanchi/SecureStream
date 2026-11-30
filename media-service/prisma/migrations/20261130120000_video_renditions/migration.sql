-- AlterTable
ALTER TABLE "videos" ADD COLUMN     "poster_key" VARCHAR(512),
ADD COLUMN     "renditions" JSONB,
ADD COLUMN     "thumbnail_key" VARCHAR(512);

