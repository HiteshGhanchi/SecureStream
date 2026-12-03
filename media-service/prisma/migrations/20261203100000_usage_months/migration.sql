-- CreateTable
CREATE TABLE "usage_months" (
    "company_id" INTEGER NOT NULL,
    "month" DATE NOT NULL,
    "transcode_seconds" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "usage_months_pkey" PRIMARY KEY ("company_id","month")
);

