import { randomUUID } from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRoomPolicy } from "../../apps/api/src/config/policy.js";
import { createDatabase, type DatabaseHandle } from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";
import { AuthService } from "../../apps/api/src/services/authService.js";
import type { IMediaService } from "../../apps/api/src/services/media/MediaService.js";
import { PurgeService } from "../../apps/api/src/services/purgeService.js";
import { RoomService } from "../../apps/api/src/services/roomService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";

let db: DatabaseHandle;

function createMockMediaService(): IMediaService {
  return {
    ensureRoom: vi.fn<IMediaService["ensureRoom"]>().mockResolvedValue(undefined),
    createHostReceiveToken: vi.fn<IMediaService["createHostReceiveToken"]>().mockResolvedValue({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-host-lk-jwt",
      expiresAt: "2026-12-20T00:00:00.000Z",
    }),
    createSpeakerPublishToken: vi.fn<IMediaService["createSpeakerPublishToken"]>().mockResolvedValue({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-speaker-lk-jwt",
      expiresAt: "2026-12-19T23:30:00.000Z",
    }),
    revokeSpeakerPublish: vi.fn<IMediaService["revokeSpeakerPublish"]>().mockResolvedValue(undefined),
    removeParticipant: vi.fn<IMediaService["removeParticipant"]>().mockResolvedValue(undefined),
    closeRoom: vi.fn<IMediaService["closeRoom"]>().mockResolvedValue(undefined),
  };
}

describe("Active room lifetime & inactivity-only purge (MS-01)", () => {
  beforeAll(() => {
    if (!TEST_DB_URL) {
      throw new Error("TEST_DATABASE_URL must be configured for integration tests");
    }
    db = createDatabase(TEST_DB_URL);
  });

  beforeEach(async () => {
    await db.pool.query(
      "TRUNCATE TABLE audit_logs, speaking_sessions, speaker_requests, participants, rooms RESTART IDENTITY CASCADE"
    );
  });

  afterAll(async () => {
    await db.disconnect();
  });

  it("createRoom sets expiresAt to 720m max lifetime, joinRoom updates lastActivityAt, and an active room 121m after creation survives purge", async () => {
    const policy = loadRoomPolicy();
    const t0 = Date.now() - 121 * 60_000;
    let clockMs = t0;

    const authService = new AuthService({
      sessionJwtSecret: "ms01-test-jwt-secret-at-least-32-characters",
      inviteHmacSecret: "ms01-test-hmac-secret-at-least-32-characters",
      hostSessionTtlHours: policy.auth.host_session_ttl_hours,
      projectorSessionTtlHours: policy.auth.projector_session_ttl_hours,
      participantSessionTtlHours: policy.auth.participant_session_ttl_hours,
    });

    const roomService = new RoomService({
      prisma: db.prisma,
      authService,
      mediaService: createMockMediaService(),
      policy,
      publicAppUrl: "https://micrelay.example",
      nowMs: () => clockMs,
    });

    // 1. Create room at t0 (121 minutes ago) -> expiresAt must be t0 + 720m (not 120m)
    const created = await roomService.createRoom({
      title: "Long Seminar",
      maxSlotSeconds: 60,
    });
    const roomRowBeforeJoin = await db.prisma.room.findUnique({ where: { id: created.roomId } });
    expect(roomRowBeforeJoin).not.toBeNull();
    expect(roomRowBeforeJoin!.expiresAt.getTime() - t0).toBe(720 * 60_000);

    // 2. Advance clock 121 minutes -> attendee joins and queues a voice request
    clockMs = t0 + 121 * 60_000;
    const joined = await roomService.joinRoom(created.roomId, {
      publicCode: created.publicCode,
      displayName: "Ali",
    });

    const roomRowAfterJoin = await db.prisma.room.findUnique({ where: { id: created.roomId } });
    expect(roomRowAfterJoin!.lastActivityAt.getTime()).toBe(clockMs);

    await db.prisma.speakerRequest.create({
      data: {
        roomId: created.roomId,
        participantId: joined.participantId,
        requestType: "VOICE",
        sequenceNo: 1,
        idempotencyKey: randomUUID(),
      },
    });

    // 3. Purge runs at t0 + 121m -> active seminar room MUST survive
    const purge = new PurgeService({
      prisma: db.prisma,
      logger: createLogger("silent"),
      inactivityTtlMinutes: policy.room.default_inactivity_ttl_minutes,
      nowMs: () => clockMs,
    });
    const deleted = await purge.purgeExpiredRooms();
    expect(deleted).toBe(0);
    expect(await db.prisma.room.count({ where: { id: created.roomId } })).toBe(1);
  });

  it("purges idle empty rooms after 120m, keeps idle rooms with a CONNECTED participant, and purges rooms past 720m max lifetime", async () => {
    const nowMs = Date.now();
    const tCreated = nowMs - 180 * 60_000; // 3 hours ago
    const futureMaxExpiry = new Date(tCreated + 720 * 60_000); // 9 hours left
    const idleCutoffPast = new Date(nowMs - 125 * 60_000); // 125 min idle (> 120m)

    // Case A: Idle (> 120m) and empty (only DISCONNECTED participant) -> MUST be purged before 720m
    const idleEmptyRoomId = randomUUID();
    await db.prisma.room.create({
      data: {
        id: idleEmptyRoomId,
        title: "Idle Empty Room",
        publicCode: "IDLE01",
        invitationHash: idleEmptyRoomId,
        livekitRoomName: `mr_${idleEmptyRoomId.replace(/-/g, "")}`,
        createdAt: new Date(tCreated),
        lastActivityAt: idleCutoffPast,
        expiresAt: futureMaxExpiry,
      },
    });
    await db.prisma.participant.create({
      data: {
        roomId: idleEmptyRoomId,
        displayName: "Left Attendee",
        livekitIdentity: `p_${randomUUID().slice(0, 8)}`,
        connectionState: "DISCONNECTED",
        expiresAt: futureMaxExpiry,
      },
    });

    // Case B: Idle (> 120m quiet lecture) WITH a CONNECTED participant -> MUST survive
    const idleConnectedRoomId = randomUUID();
    await db.prisma.room.create({
      data: {
        id: idleConnectedRoomId,
        title: "Quiet Connected Seminar",
        publicCode: "QUIET1",
        invitationHash: idleConnectedRoomId,
        livekitRoomName: `mr_${idleConnectedRoomId.replace(/-/g, "")}`,
        createdAt: new Date(tCreated),
        lastActivityAt: idleCutoffPast,
        expiresAt: futureMaxExpiry,
      },
    });
    await db.prisma.participant.create({
      data: {
        roomId: idleConnectedRoomId,
        displayName: "Listening Attendee",
        livekitIdentity: `p_${randomUUID().slice(0, 8)}`,
        connectionState: "CONNECTED",
        expiresAt: futureMaxExpiry,
      },
    });

    // Case C: Past maximum 720m lifetime (expiresAt <= now) even with CONNECTED participant -> MUST be purged
    const pastMaxRoomId = randomUUID();
    const pastMaxCreated = nowMs - 725 * 60_000;
    const pastMaxExpiry = new Date(pastMaxCreated + 720 * 60_000);
    await db.prisma.room.create({
      data: {
        id: pastMaxRoomId,
        title: "Past Max Lifetime",
        publicCode: "MAX720",
        invitationHash: pastMaxRoomId,
        livekitRoomName: `mr_${pastMaxRoomId.replace(/-/g, "")}`,
        createdAt: new Date(pastMaxCreated),
        lastActivityAt: new Date(nowMs - 5 * 60_000),
        expiresAt: pastMaxExpiry,
      },
    });
    await db.prisma.participant.create({
      data: {
        roomId: pastMaxRoomId,
        displayName: "Stale Connected",
        livekitIdentity: `p_${randomUUID().slice(0, 8)}`,
        connectionState: "CONNECTED",
        expiresAt: pastMaxExpiry,
      },
    });

    const purge = new PurgeService({
      prisma: db.prisma,
      logger: createLogger("silent"),
      inactivityTtlMinutes: 120,
      nowMs: () => nowMs,
    });

    const deleted = await purge.purgeExpiredRooms();
    expect(deleted).toBe(2);

    expect(await db.prisma.room.findUnique({ where: { id: idleEmptyRoomId } })).toBeNull();
    expect(await db.prisma.room.findUnique({ where: { id: idleConnectedRoomId } })).not.toBeNull();
    expect(await db.prisma.room.findUnique({ where: { id: pastMaxRoomId } })).toBeNull();
  });
});
