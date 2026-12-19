-- CreateEnum
CREATE TYPE "RoomStatus" AS ENUM ('OPEN', 'REVOKING', 'ENDED');

-- CreateEnum
CREATE TYPE "ParticipantConnectionState" AS ENUM ('CONNECTED', 'DISCONNECTED', 'REMOVED', 'BANNED');

-- CreateEnum
CREATE TYPE "RequestType" AS ENUM ('VOICE', 'TEXT');

-- CreateEnum
CREATE TYPE "RequestStatus" AS ENUM ('QUEUED', 'APPROVED', 'SPEAKING', 'COMPLETED', 'REJECTED', 'CANCELLED', 'REMOVED');

-- CreateEnum
CREATE TYPE "SessionEndReason" AS ENUM ('HOST_CUT', 'PARTICIPANT_FINISHED', 'TIMEOUT', 'DISCONNECT', 'ROOM_ENDED', 'MEDIA_GRANT_FAILED', 'GRACE_EXPIRED', 'PARTICIPANT_REMOVED', 'SERVER_RECOVERY');

-- CreateTable
CREATE TABLE "rooms" (
    "id" UUID NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "public_code" VARCHAR(12) NOT NULL,
    "invitation_hash" VARCHAR(128) NOT NULL,
    "livekit_room_name" VARCHAR(120) NOT NULL,
    "status" "RoomStatus" NOT NULL DEFAULT 'OPEN',
    "locked" BOOLEAN NOT NULL DEFAULT false,
    "active_speaker_id" UUID,
    "spotlight_request_id" UUID,
    "max_slot_seconds" INTEGER NOT NULL DEFAULT 60,
    "ai_captions_enabled" BOOLEAN NOT NULL DEFAULT false,
    "next_queue_seq" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "last_activity_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ(6),

    CONSTRAINT "rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "participants" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "display_name" VARCHAR(40) NOT NULL,
    "seat_label" VARCHAR(32),
    "livekit_identity" VARCHAR(120) NOT NULL,
    "connection_state" "ParticipantConnectionState" NOT NULL DEFAULT 'CONNECTED',
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "speaker_requests" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "participant_id" UUID NOT NULL,
    "request_type" "RequestType" NOT NULL,
    "text_body" VARCHAR(500),
    "status" "RequestStatus" NOT NULL DEFAULT 'QUEUED',
    "sequence_no" INTEGER NOT NULL,
    "idempotency_key" VARCHAR(64) NOT NULL,
    "rejection_reason" VARCHAR(160),
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "speaker_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "speaking_sessions" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "participant_id" UUID NOT NULL,
    "request_id" UUID,
    "idempotency_key" VARCHAR(64) NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "arm_deadline_at" TIMESTAMPTZ(6) NOT NULL,
    "track_live_at" TIMESTAMPTZ(6),
    "slot_deadline_at" TIMESTAMPTZ(6),
    "ended_at" TIMESTAMPTZ(6),
    "end_reason" "SessionEndReason",

    CONSTRAINT "speaking_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "actor_type" VARCHAR(16) NOT NULL,
    "actor_id" UUID,
    "action" VARCHAR(64) NOT NULL,
    "subject_id" UUID,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rooms_public_code_key" ON "rooms"("public_code");

-- CreateIndex
CREATE UNIQUE INDEX "rooms_invitation_hash_key" ON "rooms"("invitation_hash");

-- CreateIndex
CREATE UNIQUE INDEX "rooms_livekit_room_name_key" ON "rooms"("livekit_room_name");

-- CreateIndex
CREATE INDEX "rooms_status_expires_at_idx" ON "rooms"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "participants_livekit_identity_key" ON "participants"("livekit_identity");

-- CreateIndex
CREATE INDEX "participants_room_id_connection_state_idx" ON "participants"("room_id", "connection_state");

-- CreateIndex
CREATE INDEX "speaker_requests_room_id_status_sequence_no_idx" ON "speaker_requests"("room_id", "status", "sequence_no");

-- CreateIndex
CREATE UNIQUE INDEX "speaker_requests_room_id_sequence_no_key" ON "speaker_requests"("room_id", "sequence_no");

-- CreateIndex
CREATE UNIQUE INDEX "speaker_requests_participant_id_idempotency_key_key" ON "speaker_requests"("participant_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "speaking_sessions_room_id_started_at_idx" ON "speaking_sessions"("room_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "speaking_sessions_room_id_idempotency_key_key" ON "speaking_sessions"("room_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "audit_logs_room_id_created_at_idx" ON "audit_logs"("room_id", "created_at");

-- AddForeignKey
ALTER TABLE "participants" ADD CONSTRAINT "participants_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "speaker_requests" ADD CONSTRAINT "speaker_requests_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "speaker_requests" ADD CONSTRAINT "speaker_requests_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "speaking_sessions" ADD CONSTRAINT "speaking_sessions_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "speaking_sessions" ADD CONSTRAINT "speaking_sessions_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "speaking_sessions" ADD CONSTRAINT "speaking_sessions_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "speaker_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
