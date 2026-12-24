-- Phase 4b security hardening.
-- Generated with `prisma migrate diff` and extended by hand (marked below).

-- CreateEnum
CREATE TYPE "AccountTokenPurpose" AS ENUM ('VERIFY_EMAIL', 'RESET_PASSWORD');

-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "credential_version" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "email_verified_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "auth_sessions" ADD COLUMN     "credential_version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
-- Existing credentials receive the default 90-day lifetime from the time of migration.
ALTER TABLE "devices" ADD COLUMN     "credential_expires_at" TIMESTAMPTZ(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '90 days'),
ADD COLUMN     "credential_rotated_at" TIMESTAMPTZ(3),
ADD COLUMN     "previous_token_hash" CHAR(64),
ADD COLUMN     "previous_token_valid_until" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "account_tokens" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "purpose" "AccountTokenPurpose" NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "invalidated_at" TIMESTAMPTZ(3),
    "delivery_status" VARCHAR(40) NOT NULL DEFAULT 'pending',
    "delivery_updated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registration_invites" (
    "id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "email" VARCHAR(254),
    "note" VARCHAR(80),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "used_by_id" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registration_invites_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_throttles" (
    "key" CHAR(64) NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "window_started_at" TIMESTAMPTZ(3) NOT NULL,
    "locked_until" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "auth_throttles_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "device_ingest_usage" (
    "device_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "records" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "device_ingest_usage_pkey" PRIMARY KEY ("device_id","day")
);

-- CreateIndex
CREATE UNIQUE INDEX "account_tokens_token_hash_key" ON "account_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "account_tokens_account_id_purpose_idx" ON "account_tokens"("account_id", "purpose");

-- CreateIndex
CREATE INDEX "account_tokens_expires_at_idx" ON "account_tokens"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "registration_invites_token_hash_key" ON "registration_invites"("token_hash");

-- CreateIndex
CREATE INDEX "registration_invites_expires_at_idx" ON "registration_invites"("expires_at");

-- CreateIndex
CREATE INDEX "auth_throttles_updated_at_idx" ON "auth_throttles"("updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "devices_previous_token_hash_key" ON "devices"("previous_token_hash");

-- AddForeignKey
ALTER TABLE "account_tokens" ADD CONSTRAINT "account_tokens_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_invites" ADD CONSTRAINT "registration_invites_used_by_id_fkey" FOREIGN KEY ("used_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_ingest_usage" ADD CONSTRAINT "device_ingest_usage_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written: defaults, constraints and triggers Prisma cannot express.
-- ---------------------------------------------------------------------------

-- The backfill default above is not part of the model; the application sets the expiry.
ALTER TABLE "devices" ALTER COLUMN "credential_expires_at" DROP DEFAULT;

ALTER TABLE "devices" ADD CONSTRAINT "devices_previous_token_consistent"
  CHECK (("previous_token_hash" IS NULL) = ("previous_token_valid_until" IS NULL));
ALTER TABLE "devices" ADD CONSTRAINT "devices_previous_token_distinct"
  CHECK ("previous_token_hash" IS NULL OR "previous_token_hash" <> "token_hash");
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_credential_version_nonnegative" CHECK ("credential_version" >= 0);
ALTER TABLE "auth_throttles" ADD CONSTRAINT "auth_throttles_failures_nonnegative" CHECK ("failures" >= 0);
ALTER TABLE "device_ingest_usage" ADD CONSTRAINT "device_ingest_usage_records_nonnegative" CHECK ("records" >= 0);
ALTER TABLE "account_tokens" ADD CONSTRAINT "account_tokens_single_outcome"
  CHECK ("used_at" IS NULL OR "invalidated_at" IS NULL);

-- At most one live (unused, not invalidated) token per account and purpose.
CREATE UNIQUE INDEX "account_tokens_one_live_per_purpose" ON "account_tokens" ("account_id", "purpose")
  WHERE "used_at" IS NULL AND "invalidated_at" IS NULL;

-- Every existing subject keeps at least one OWNER. The check is deferred to
-- commit so that a transaction may delete the subject itself (cascading its
-- memberships) or replace one owner with another.
CREATE FUNCTION "subject_requires_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "subjects" WHERE "id" = OLD."subject_id")
     AND NOT EXISTS (SELECT 1 FROM "subject_memberships" WHERE "subject_id" = OLD."subject_id" AND "role" = 'OWNER') THEN
    RAISE EXCEPTION 'subject % would have no owner', OLD."subject_id" USING ERRCODE = '23514', CONSTRAINT = 'subject_requires_owner';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER "subject_memberships_keep_owner"
  AFTER UPDATE OF "role" OR DELETE ON "subject_memberships"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD."role" = 'OWNER')
  EXECUTE FUNCTION "subject_requires_owner"();
