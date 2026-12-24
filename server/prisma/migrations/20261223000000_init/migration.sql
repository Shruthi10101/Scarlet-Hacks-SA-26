-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "DataOrigin" AS ENUM ('REAL', 'SYNTHETIC_DEMO');

-- CreateEnum
CREATE TYPE "SubjectRole" AS ENUM ('OWNER', 'CAREGIVER', 'VIEWER');

-- CreateEnum
CREATE TYPE "DeviceAvailability" AS ENUM ('NEVER_CONNECTED', 'ONLINE', 'UNAVAILABLE', 'REVOKED');

-- CreateEnum
CREATE TYPE "TrackingState" AS ENUM ('OBSERVED', 'UNAVAILABLE', 'PAUSED', 'IDLE');

-- CreateEnum
CREATE TYPE "SourceKind" AS ENUM ('CAMERA', 'FILE', 'SYNTHETIC');

-- CreateEnum
CREATE TYPE "SessionStatus" AS ENUM ('ACTIVE', 'ENDED');

-- CreateEnum
CREATE TYPE "SessionEndReason" AS ENUM ('DEVICE_STOPPED', 'USER_STOPPED', 'CONSENT_WITHDRAWN', 'DEVICE_REVOKED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "ConsentBasis" AS ENUM ('SELF', 'AUTHORIZED_REPRESENTATIVE', 'DEMONSTRATION');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "ReviewLabel" AS ENUM ('OBSERVED', 'DISMISSED', 'UNCERTAIN');

-- CreateEnum
CREATE TYPE "ScoreKind" AS ENUM ('CALIBRATED_PROBABILITY', 'UNCALIBRATED_SCORE', 'ROBUST_DEVIATION', 'NONE');

-- CreateEnum
CREATE TYPE "DetectorKind" AS ENUM ('RULE', 'MODEL');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('ACCOUNT', 'DEVICE', 'SYSTEM');

-- CreateTable
CREATE TABLE "accounts" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "password_hash" TEXT NOT NULL,
    "display_name" VARCHAR(80) NOT NULL,
    "password_changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "user_agent" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_reason" VARCHAR(40),

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "realtime_tickets" (
    "id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "account_id" UUID NOT NULL,
    "auth_session_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "realtime_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subjects" (
    "id" UUID NOT NULL,
    "display_name" VARCHAR(80) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'UTC',
    "retention_days" INTEGER NOT NULL DEFAULT 30,
    "origin" "DataOrigin" NOT NULL DEFAULT 'REAL',
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subjects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subject_memberships" (
    "subject_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "role" "SubjectRole" NOT NULL,
    "granted_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subject_memberships_pkey" PRIMARY KEY ("subject_id","account_id")
);

-- CreateTable
CREATE TABLE "caregiver_invitations" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "role" "SubjectRole" NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "invited_by_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_at" TIMESTAMPTZ(3),
    "accepted_by_id" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "caregiver_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consent_records" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "basis" "ConsentBasis" NOT NULL,
    "policy_version" VARCHAR(40) NOT NULL,
    "scopes" TEXT[],
    "granted_by_id" UUID,
    "granted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "withdrawn_at" TIMESTAMPTZ(3),
    "withdrawn_by_id" UUID,

    CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "devices" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "platform" VARCHAR(40) NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "registered_by_id" UUID,
    "software_version" VARCHAR(40),
    "availability" "DeviceAvailability" NOT NULL DEFAULT 'NEVER_CONNECTED',
    "last_heartbeat_at" TIMESTAMPTZ(3),
    "last_tracking_state" "TrackingState",
    "heartbeat_interval_seconds" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_status_changes" (
    "id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "availability" "DeviceAvailability" NOT NULL,
    "reason" VARCHAR(40) NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_status_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "monitoring_sessions" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "consent_id" UUID NOT NULL,
    "client_session_id" VARCHAR(128) NOT NULL,
    "source_kind" "SourceKind" NOT NULL,
    "status" "SessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),
    "end_reason" "SessionEndReason",
    "last_observation_at" TIMESTAMPTZ(3),
    "configuration" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "monitoring_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "observations" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "client_observation_id" VARCHAR(128) NOT NULL,
    "feature_schema_version" VARCHAR(64) NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3) NOT NULL,
    "media_start_ms" DOUBLE PRECISION,
    "media_end_ms" DOUBLE PRECISION,
    "coverage" DOUBLE PRECISION NOT NULL,
    "tracking_quality" DOUBLE PRECISION,
    "features" JSONB NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "observations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "model_predictions" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "client_prediction_id" VARCHAR(128) NOT NULL,
    "model_id" VARCHAR(64) NOT NULL,
    "model_version" VARCHAR(64) NOT NULL,
    "feature_schema_version" VARCHAR(64) NOT NULL,
    "label" VARCHAR(64) NOT NULL,
    "score" DOUBLE PRECISION,
    "score_kind" "ScoreKind" NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3) NOT NULL,
    "coverage" DOUBLE PRECISION,
    "tracking_quality" DOUBLE PRECISION,
    "outputs" JSONB,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "model_predictions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "behavioral_events" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "client_event_id" VARCHAR(128) NOT NULL,
    "event_type" VARCHAR(64) NOT NULL,
    "detector_kind" "DetectorKind" NOT NULL,
    "detector_id" VARCHAR(64) NOT NULL,
    "detector_version" VARCHAR(64) NOT NULL,
    "baseline_version" VARCHAR(96),
    "feature_schema_version" VARCHAR(64),
    "prediction_id" UUID,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3) NOT NULL,
    "observed_value" DOUBLE PRECISION,
    "reference_value" DOUBLE PRECISION,
    "score" DOUBLE PRECISION,
    "score_kind" "ScoreKind" NOT NULL,
    "coverage" DOUBLE PRECISION,
    "tracking_quality" DOUBLE PRECISION,
    "summary" VARCHAR(500),
    "evidence" JSONB,
    "status" "EventStatus" NOT NULL DEFAULT 'OPEN',
    "acknowledged_at" TIMESTAMPTZ(3),
    "acknowledged_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by_id" UUID,
    "resolution_note" VARCHAR(1000),
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "behavioral_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_reviews" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "reviewer_id" UUID,
    "label" "ReviewLabel" NOT NULL,
    "note" VARCHAR(1000),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "baseline_snapshots" (
    "id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "device_id" UUID,
    "session_id" UUID,
    "client_snapshot_id" VARCHAR(128) NOT NULL,
    "baseline_version" VARCHAR(96) NOT NULL,
    "feature_schema_version" VARCHAR(64) NOT NULL,
    "rule_version" VARCHAR(64),
    "bucket_index" INTEGER NOT NULL,
    "bucket_hours" INTEGER NOT NULL,
    "sample_count" INTEGER NOT NULL,
    "required_samples" INTEGER NOT NULL,
    "mature" BOOLEAN NOT NULL,
    "statistics" JSONB NOT NULL,
    "configuration" JSONB,
    "captured_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "baseline_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingest_batches" (
    "id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "batch_id" VARCHAR(128) NOT NULL,
    "contract_version" VARCHAR(16) NOT NULL,
    "payload_hash" CHAR(64) NOT NULL,
    "result" JSONB,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ingest_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "account_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "channels" TEXT[] DEFAULT ARRAY['in_app']::TEXT[],
    "event_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "notify_device_unavailable" BOOLEAN NOT NULL DEFAULT true,
    "quiet_hours_start" INTEGER,
    "quiet_hours_end" INTEGER,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'UTC',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("account_id","subject_id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" UUID,
    "subject_id" UUID,
    "action" VARCHAR(64) NOT NULL,
    "target_type" VARCHAR(40),
    "target_id" VARCHAR(128),
    "request_id" VARCHAR(64),
    "metadata" JSONB,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "accounts_email_key" ON "accounts"("email");

-- CreateIndex
CREATE UNIQUE INDEX "auth_sessions_token_hash_key" ON "auth_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "auth_sessions_account_id_idx" ON "auth_sessions"("account_id");

-- CreateIndex
CREATE INDEX "auth_sessions_expires_at_idx" ON "auth_sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "realtime_tickets_token_hash_key" ON "realtime_tickets"("token_hash");

-- CreateIndex
CREATE INDEX "realtime_tickets_expires_at_idx" ON "realtime_tickets"("expires_at");

-- CreateIndex
CREATE INDEX "subject_memberships_account_id_idx" ON "subject_memberships"("account_id");

-- CreateIndex
CREATE UNIQUE INDEX "caregiver_invitations_token_hash_key" ON "caregiver_invitations"("token_hash");

-- CreateIndex
CREATE INDEX "caregiver_invitations_subject_id_idx" ON "caregiver_invitations"("subject_id");

-- CreateIndex
CREATE INDEX "consent_records_subject_id_granted_at_idx" ON "consent_records"("subject_id", "granted_at");

-- CreateIndex
CREATE UNIQUE INDEX "devices_token_hash_key" ON "devices"("token_hash");

-- CreateIndex
CREATE INDEX "devices_subject_id_idx" ON "devices"("subject_id");

-- CreateIndex
CREATE INDEX "devices_availability_last_heartbeat_at_idx" ON "devices"("availability", "last_heartbeat_at");

-- CreateIndex
CREATE INDEX "device_status_changes_device_id_occurred_at_idx" ON "device_status_changes"("device_id", "occurred_at");

-- CreateIndex
CREATE INDEX "monitoring_sessions_subject_id_started_at_idx" ON "monitoring_sessions"("subject_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "monitoring_sessions_device_id_client_session_id_key" ON "monitoring_sessions"("device_id", "client_session_id");

-- CreateIndex
CREATE INDEX "observations_session_id_ended_at_idx" ON "observations"("session_id", "ended_at");

-- CreateIndex
CREATE INDEX "observations_received_at_idx" ON "observations"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "observations_session_id_client_observation_id_key" ON "observations"("session_id", "client_observation_id");

-- CreateIndex
CREATE INDEX "model_predictions_session_id_ended_at_idx" ON "model_predictions"("session_id", "ended_at");

-- CreateIndex
CREATE INDEX "model_predictions_model_id_model_version_idx" ON "model_predictions"("model_id", "model_version");

-- CreateIndex
CREATE INDEX "model_predictions_received_at_idx" ON "model_predictions"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "model_predictions_session_id_client_prediction_id_key" ON "model_predictions"("session_id", "client_prediction_id");

-- CreateIndex
CREATE INDEX "behavioral_events_session_id_ended_at_idx" ON "behavioral_events"("session_id", "ended_at");

-- CreateIndex
CREATE INDEX "behavioral_events_status_ended_at_idx" ON "behavioral_events"("status", "ended_at");

-- CreateIndex
CREATE INDEX "behavioral_events_received_at_idx" ON "behavioral_events"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "behavioral_events_session_id_client_event_id_key" ON "behavioral_events"("session_id", "client_event_id");

-- CreateIndex
CREATE INDEX "event_reviews_event_id_created_at_idx" ON "event_reviews"("event_id", "created_at");

-- CreateIndex
CREATE INDEX "baseline_snapshots_subject_id_captured_at_idx" ON "baseline_snapshots"("subject_id", "captured_at");

-- CreateIndex
CREATE UNIQUE INDEX "baseline_snapshots_subject_id_client_snapshot_id_key" ON "baseline_snapshots"("subject_id", "client_snapshot_id");

-- CreateIndex
CREATE INDEX "ingest_batches_received_at_idx" ON "ingest_batches"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "ingest_batches_device_id_batch_id_key" ON "ingest_batches"("device_id", "batch_id");

-- CreateIndex
CREATE INDEX "audit_logs_subject_id_occurred_at_idx" ON "audit_logs"("subject_id", "occurred_at");

-- CreateIndex
CREATE INDEX "audit_logs_actor_id_occurred_at_idx" ON "audit_logs"("actor_id", "occurred_at");

-- CreateIndex
CREATE INDEX "audit_logs_occurred_at_idx" ON "audit_logs"("occurred_at");

-- AddForeignKey
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "realtime_tickets" ADD CONSTRAINT "realtime_tickets_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "realtime_tickets" ADD CONSTRAINT "realtime_tickets_auth_session_id_fkey" FOREIGN KEY ("auth_session_id") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subjects" ADD CONSTRAINT "subjects_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_memberships" ADD CONSTRAINT "subject_memberships_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_memberships" ADD CONSTRAINT "subject_memberships_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subject_memberships" ADD CONSTRAINT "subject_memberships_granted_by_id_fkey" FOREIGN KEY ("granted_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "caregiver_invitations" ADD CONSTRAINT "caregiver_invitations_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "caregiver_invitations" ADD CONSTRAINT "caregiver_invitations_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "caregiver_invitations" ADD CONSTRAINT "caregiver_invitations_accepted_by_id_fkey" FOREIGN KEY ("accepted_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_granted_by_id_fkey" FOREIGN KEY ("granted_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_withdrawn_by_id_fkey" FOREIGN KEY ("withdrawn_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_registered_by_id_fkey" FOREIGN KEY ("registered_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_status_changes" ADD CONSTRAINT "device_status_changes_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monitoring_sessions" ADD CONSTRAINT "monitoring_sessions_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monitoring_sessions" ADD CONSTRAINT "monitoring_sessions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monitoring_sessions" ADD CONSTRAINT "monitoring_sessions_consent_id_fkey" FOREIGN KEY ("consent_id") REFERENCES "consent_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "observations" ADD CONSTRAINT "observations_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "monitoring_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_predictions" ADD CONSTRAINT "model_predictions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "monitoring_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "behavioral_events" ADD CONSTRAINT "behavioral_events_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "monitoring_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "behavioral_events" ADD CONSTRAINT "behavioral_events_prediction_id_fkey" FOREIGN KEY ("prediction_id") REFERENCES "model_predictions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "behavioral_events" ADD CONSTRAINT "behavioral_events_acknowledged_by_id_fkey" FOREIGN KEY ("acknowledged_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "behavioral_events" ADD CONSTRAINT "behavioral_events_resolved_by_id_fkey" FOREIGN KEY ("resolved_by_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_reviews" ADD CONSTRAINT "event_reviews_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "behavioral_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_reviews" ADD CONSTRAINT "event_reviews_reviewer_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "baseline_snapshots" ADD CONSTRAINT "baseline_snapshots_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "baseline_snapshots" ADD CONSTRAINT "baseline_snapshots_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "baseline_snapshots" ADD CONSTRAINT "baseline_snapshots_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "monitoring_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingest_batches" ADD CONSTRAINT "ingest_batches_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingest_batches" ADD CONSTRAINT "ingest_batches_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "monitoring_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written constraints that Prisma's schema language cannot express.
-- ---------------------------------------------------------------------------

-- At most one active consent per subject and one active session per device.
CREATE UNIQUE INDEX "consent_records_one_active_per_subject"
  ON "consent_records" ("subject_id") WHERE "withdrawn_at" IS NULL;
CREATE UNIQUE INDEX "monitoring_sessions_one_active_per_device"
  ON "monitoring_sessions" ("device_id") WHERE "status" = 'ACTIVE';

-- Fast lookup of open events for the review queue.
CREATE INDEX "behavioral_events_open_idx"
  ON "behavioral_events" ("session_id", "ended_at") WHERE "status" <> 'RESOLVED';

ALTER TABLE "subjects"
  ADD CONSTRAINT "subjects_retention_days_range" CHECK ("retention_days" BETWEEN 1 AND 365);

ALTER TABLE "devices"
  ADD CONSTRAINT "devices_heartbeat_interval_range" CHECK ("heartbeat_interval_seconds" BETWEEN 5 AND 3600);

ALTER TABLE "consent_records"
  ADD CONSTRAINT "consent_records_scopes_nonempty" CHECK (cardinality("scopes") > 0),
  ADD CONSTRAINT "consent_records_withdrawal_order" CHECK ("withdrawn_at" IS NULL OR "withdrawn_at" >= "granted_at");

ALTER TABLE "monitoring_sessions"
  ADD CONSTRAINT "monitoring_sessions_end_consistent" CHECK (
    ("status" = 'ACTIVE' AND "ended_at" IS NULL AND "end_reason" IS NULL) OR
    ("status" = 'ENDED' AND "ended_at" IS NOT NULL AND "end_reason" IS NOT NULL)),
  ADD CONSTRAINT "monitoring_sessions_end_order" CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at");

ALTER TABLE "observations"
  ADD CONSTRAINT "observations_interval_order" CHECK ("ended_at" >= "started_at"),
  ADD CONSTRAINT "observations_coverage_range" CHECK ("coverage" BETWEEN 0 AND 1),
  ADD CONSTRAINT "observations_quality_range" CHECK ("tracking_quality" IS NULL OR "tracking_quality" BETWEEN 0 AND 1);

ALTER TABLE "model_predictions"
  ADD CONSTRAINT "model_predictions_interval_order" CHECK ("ended_at" >= "started_at"),
  ADD CONSTRAINT "model_predictions_coverage_range" CHECK ("coverage" IS NULL OR "coverage" BETWEEN 0 AND 1),
  ADD CONSTRAINT "model_predictions_quality_range" CHECK ("tracking_quality" IS NULL OR "tracking_quality" BETWEEN 0 AND 1),
  ADD CONSTRAINT "model_predictions_score_kind" CHECK (
    ("score_kind" = 'NONE' AND "score" IS NULL) OR
    ("score_kind" = 'CALIBRATED_PROBABILITY' AND "score" BETWEEN 0 AND 1) OR
    ("score_kind" IN ('UNCALIBRATED_SCORE', 'ROBUST_DEVIATION') AND "score" IS NOT NULL));

ALTER TABLE "behavioral_events"
  ADD CONSTRAINT "behavioral_events_interval_order" CHECK ("ended_at" >= "started_at"),
  ADD CONSTRAINT "behavioral_events_coverage_range" CHECK ("coverage" IS NULL OR "coverage" BETWEEN 0 AND 1),
  ADD CONSTRAINT "behavioral_events_quality_range" CHECK ("tracking_quality" IS NULL OR "tracking_quality" BETWEEN 0 AND 1),
  ADD CONSTRAINT "behavioral_events_score_kind" CHECK (
    ("score_kind" = 'NONE' AND "score" IS NULL) OR
    ("score_kind" = 'CALIBRATED_PROBABILITY' AND "score" BETWEEN 0 AND 1) OR
    ("score_kind" IN ('UNCALIBRATED_SCORE', 'ROBUST_DEVIATION') AND "score" IS NOT NULL)),
  ADD CONSTRAINT "behavioral_events_status_consistent" CHECK (
    ("status" <> 'RESOLVED' OR "resolved_at" IS NOT NULL) AND
    ("status" = 'OPEN' OR "acknowledged_at" IS NOT NULL OR "resolved_at" IS NOT NULL));

ALTER TABLE "baseline_snapshots"
  ADD CONSTRAINT "baseline_snapshots_counts" CHECK (
    "sample_count" >= 0 AND "required_samples" > 0 AND "sample_count" <= "required_samples" AND
    "bucket_hours" BETWEEN 1 AND 24 AND "bucket_index" >= 0 AND "bucket_index" < 24 / "bucket_hours");

ALTER TABLE "notification_preferences"
  ADD CONSTRAINT "notification_preferences_quiet_hours" CHECK (
    ("quiet_hours_start" IS NULL AND "quiet_hours_end" IS NULL) OR
    ("quiet_hours_start" BETWEEN 0 AND 1439 AND "quiet_hours_end" BETWEEN 0 AND 1439));
