-- ===== MicRelay invariant: 001_partial_unique_active_speaker.sql =====
-- =============================================================================
-- MicRelay Mandatory Database Invariant (ADR-004)
-- Enforces at most ONE active speaking session per room at the PostgreSQL level,
-- preventing simultaneous speaker authorization even under concurrent API races.
-- Apply inside the initial Prisma migration after `speaking_sessions` is created.
-- =============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS one_active_speaker_per_room
ON speaking_sessions (room_id)
WHERE ended_at IS NULL;

-- At most one OPEN (QUEUED/APPROVED/SPEAKING) voice request per participant per room
CREATE UNIQUE INDEX IF NOT EXISTS one_open_voice_request_per_participant
ON speaker_requests (room_id, participant_id)
WHERE request_type = 'VOICE' AND status IN ('QUEUED', 'APPROVED', 'SPEAKING');
