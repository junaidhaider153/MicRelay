import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { parseEnv } from "../../apps/api/src/config/env.js";
import {
  createDatabase,
  getUniqueConstraintName,
  isUniqueConstraintError,
  type DatabaseHandle,
} from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";

let db: DatabaseHandle;

async function truncateAllTables(): Promise<void> {
  await db.pool.query(
    "TRUNCATE TABLE audit_logs, speaking_sessions, speaker_requests, participants, rooms RESTART IDENTITY CASCADE"
  );
}

async function seedRoomAndParticipants(suffix: string) {
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const room = await db.prisma.room.create({
    data: {
      title: `Invariant Room ${suffix}`,
      publicCode: `R${suffix.toUpperCase().slice(0, 5)}`,
      invitationHash: `inv_hash_${suffix}_${crypto.randomUUID()}`,
      livekitRoomName: `lk_room_${suffix}_${crypto.randomUUID()}`,
      expiresAt,
    },
  });

  const participantA = await db.prisma.participant.create({
    data: {
      roomId: room.id,
      displayName: "Attendee A",
      livekitIdentity: `p_a_${suffix}_${crypto.randomUUID()}`,
      expiresAt,
    },
  });

  const participantB = await db.prisma.participant.create({
    data: {
      roomId: room.id,
      displayName: "Attendee B",
      livekitIdentity: `p_b_${suffix}_${crypto.randomUUID()}`,
      expiresAt,
    },
  });

  return { room, participantA, participantB };
}

beforeAll(() => {
  if (!TEST_DB_URL) {
    throw new Error("TEST_DATABASE_URL must be configured for integration tests");
  }
  db = createDatabase(TEST_DB_URL);
});

beforeEach(async () => {
  await truncateAllTables();
});

afterAll(async () => {
  if (db) {
    await db.disconnect();
  }
});

describe("PostgreSQL partial unique invariants (ADR-004 / ADR-018)", () => {
  it("rejects a second active speaking_session in the same room via both raw SQL (23505) and Prisma (P2002)", async () => {
    const { room, participantA, participantB } = await seedRoomAndParticipants("00001");
    const armDeadlineAt = new Date(Date.now() + 30_000);

    await db.prisma.speakingSession.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        idempotencyKey: crypto.randomUUID(),
        armDeadlineAt,
      },
    });

    // 1. Raw pg INSERT -> PostgreSQL 23505 + exact index name
    let rawError: unknown;
    try {
      await db.pool.query(
        `INSERT INTO speaking_sessions (id, room_id, participant_id, idempotency_key, arm_deadline_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), room.id, participantB.id, crypto.randomUUID(), armDeadlineAt]
      );
    } catch (err) {
      rawError = err;
    }

    expect(rawError).toBeDefined();
    expect((rawError as { code?: string }).code).toBe("23505");
    expect(getUniqueConstraintName(rawError)).toBe("one_active_speaker_per_room");
    expect(isUniqueConstraintError(rawError, "one_active_speaker_per_room")).toBe(true);
    expect(isUniqueConstraintError(rawError, "one_open_voice_request_per_participant")).toBe(false);

    // 2. Prisma 7 + @prisma/adapter-pg create -> P2002 + exact index name
    let prismaError: unknown;
    try {
      await db.prisma.speakingSession.create({
        data: {
          roomId: room.id,
          participantId: participantB.id,
          idempotencyKey: crypto.randomUUID(),
          armDeadlineAt,
        },
      });
    } catch (err) {
      prismaError = err;
    }

    expect(prismaError).toBeDefined();
    expect((prismaError as { code?: string }).code).toBe("P2002");
    expect(getUniqueConstraintName(prismaError)).toBe("one_active_speaker_per_room");
    expect(isUniqueConstraintError(prismaError, "one_active_speaker_per_room")).toBe(true);
    expect(isUniqueConstraintError(prismaError, "one_open_voice_request_per_participant")).toBe(
      false
    );
  });

  it("allows exactly one winner under a concurrent dual-insert race without a row lock", async () => {
    const { room, participantA, participantB } = await seedRoomAndParticipants("00002");
    const armDeadlineAt = new Date(Date.now() + 30_000);

    const results = await Promise.allSettled([
      db.prisma.speakingSession.create({
        data: {
          roomId: room.id,
          participantId: participantA.id,
          idempotencyKey: crypto.randomUUID(),
          armDeadlineAt,
        },
      }),
      db.prisma.speakingSession.create({
        data: {
          roomId: room.id,
          participantId: participantB.id,
          idempotencyKey: crypto.randomUUID(),
          armDeadlineAt,
        },
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isUniqueConstraintError(rejected[0]?.reason, "one_active_speaker_per_room")).toBe(true);

    const activeCount = await db.prisma.speakingSession.count({
      where: { roomId: room.id, endedAt: null },
    });
    expect(activeCount).toBe(1);
  });

  it("allows sequential speaking sessions in the same room once the prior session ends", async () => {
    const { room, participantA, participantB } = await seedRoomAndParticipants("00003");
    const armDeadlineAt = new Date(Date.now() + 30_000);

    const first = await db.prisma.speakingSession.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        idempotencyKey: crypto.randomUUID(),
        armDeadlineAt,
      },
    });

    await db.prisma.speakingSession.update({
      where: { id: first.id },
      data: { endedAt: new Date(), endReason: "HOST_CUT" },
    });

    const second = await db.prisma.speakingSession.create({
      data: {
        roomId: room.id,
        participantId: participantB.id,
        idempotencyKey: crypto.randomUUID(),
        armDeadlineAt,
      },
    });

    await db.prisma.speakingSession.update({
      where: { id: second.id },
      data: { endedAt: new Date(), endReason: "PARTICIPANT_FINISHED" },
    });

    // Re-approving the same participant A in a subsequent turn must also succeed
    await db.prisma.speakingSession.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        idempotencyKey: crypto.randomUUID(),
        armDeadlineAt,
      },
    });

    const activeCount = await db.prisma.speakingSession.count({
      where: { roomId: room.id, endedAt: null },
    });
    const totalCount = await db.prisma.speakingSession.count({
      where: { roomId: room.id },
    });
    expect(activeCount).toBe(1);
    expect(totalCount).toBe(3);
  });

  it("allows concurrent active speakers across different rooms", async () => {
    const room1 = await seedRoomAndParticipants("00004");
    const room2 = await seedRoomAndParticipants("00005");
    const armDeadlineAt = new Date(Date.now() + 30_000);

    const [s1, s2] = await Promise.all([
      db.prisma.speakingSession.create({
        data: {
          roomId: room1.room.id,
          participantId: room1.participantA.id,
          idempotencyKey: crypto.randomUUID(),
          armDeadlineAt,
        },
      }),
      db.prisma.speakingSession.create({
        data: {
          roomId: room2.room.id,
          participantId: room2.participantA.id,
          idempotencyKey: crypto.randomUUID(),
          armDeadlineAt,
        },
      }),
    ]);

    expect(s1.roomId).toBe(room1.room.id);
    expect(s2.roomId).toBe(room2.room.id);
    const totalActive = await db.prisma.speakingSession.count({ where: { endedAt: null } });
    expect(totalActive).toBe(2);
  });

  it("enforces one_open_voice_request_per_participant while allowing resolved re-requests and multiple TEXT requests", async () => {
    const { room, participantA } = await seedRoomAndParticipants("00006");

    const firstVoice = await db.prisma.speakerRequest.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        requestType: "VOICE",
        status: "QUEUED",
        sequenceNo: 1,
        idempotencyKey: crypto.randomUUID(),
      },
    });

    // Second open VOICE request for the same participant in the same room -> 23505 / P2002
    let dupVoiceError: unknown;
    try {
      await db.prisma.speakerRequest.create({
        data: {
          roomId: room.id,
          participantId: participantA.id,
          requestType: "VOICE",
          status: "QUEUED",
          sequenceNo: 2,
          idempotencyKey: crypto.randomUUID(),
        },
      });
    } catch (err) {
      dupVoiceError = err;
    }

    expect(dupVoiceError).toBeDefined();
    expect(getUniqueConstraintName(dupVoiceError)).toBe("one_open_voice_request_per_participant");
    expect(isUniqueConstraintError(dupVoiceError, "one_open_voice_request_per_participant")).toBe(
      true
    );
    expect(isUniqueConstraintError(dupVoiceError, "one_active_speaker_per_room")).toBe(false);

    // Multiple open TEXT requests for the same participant are allowed
    await db.prisma.speakerRequest.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        requestType: "TEXT",
        textBody: "First text question?",
        status: "QUEUED",
        sequenceNo: 3,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    await db.prisma.speakerRequest.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        requestType: "TEXT",
        textBody: "Second text question?",
        status: "QUEUED",
        sequenceNo: 4,
        idempotencyKey: crypto.randomUUID(),
      },
    });

    // Once the first VOICE request is COMPLETED, participantA may raise hand again
    await db.prisma.speakerRequest.update({
      where: { id: firstVoice.id },
      data: { status: "COMPLETED", resolvedAt: new Date() },
    });

    const secondVoice = await db.prisma.speakerRequest.create({
      data: {
        roomId: room.id,
        participantId: participantA.id,
        requestType: "VOICE",
        status: "QUEUED",
        sequenceNo: 5,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    expect(secondVoice.status).toBe("QUEUED");
  });

  it("reports live connected database status on GET /api/v1/health without leaking TEST_DATABASE_URL", async () => {
    const env = parseEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      DATABASE_URL: TEST_DB_URL,
    });
    const app = createApp({
      env,
      logger: createLogger("silent"),
      checkDatabaseHealth: () => db.checkHealth(),
    });

    const res = await request(app).get("/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      database: { status: "connected", configured: true },
    });
    expect(JSON.stringify(res.body)).not.toContain(TEST_DB_URL);
    expect(JSON.stringify(res.body)).not.toContain("micrelay_dev");
  });
});
