import { randomUUID } from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";
import { PurgeService } from "../../apps/api/src/services/purgeService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";

let db: DatabaseHandle;
const activePurgeServices: PurgeService[] = [];

async function seedRoomWithData(opts: {
  title: string;
  status: "OPEN" | "REVOKING" | "ENDED";
  expiresAt: Date;
  openSpeakingSession?: boolean;
}) {
  const roomId = randomUUID();
  const now = new Date();
  await db.prisma.room.create({
    data: {
      id: roomId,
      title: opts.title,
      publicCode: roomId.replace(/-/g, "").slice(0, 6).toUpperCase(),
      invitationHash: roomId,
      livekitRoomName: `mr_${roomId.replace(/-/g, "")}`,
      status: opts.status,
      expiresAt: opts.expiresAt,
      endedAt: opts.status === "ENDED" ? now : null,
    },
  });

  const participant = await db.prisma.participant.create({
    data: {
      roomId,
      displayName: `Attendee ${opts.title}`,
      seatLabel: "Row 1",
      livekitIdentity: `p_${roomId.slice(0, 8)}`,
      connectionState: "DISCONNECTED",
      expiresAt: opts.expiresAt,
    },
  });

  const request = await db.prisma.speakerRequest.create({
    data: {
      roomId,
      participantId: participant.id,
      requestType: "TEXT",
      textBody: "Does expired room data get purged?",
      status: "QUEUED",
      sequenceNo: 1,
      idempotencyKey: randomUUID(),
    },
  });

  const session = await db.prisma.speakingSession.create({
    data: {
      roomId,
      participantId: participant.id,
      requestId: request.id,
      idempotencyKey: randomUUID(),
      armDeadlineAt: new Date(now.getTime() + 30_000),
      endedAt: opts.openSpeakingSession ? null : now,
      endReason: opts.openSpeakingSession ? null : "PARTICIPANT_FINISHED",
    },
  });

  await db.prisma.auditLog.create({
    data: {
      roomId,
      actorType: "HOST",
      actorId: null,
      action: "ROOM_CREATED",
      subjectId: roomId,
      metadata: {},
    },
  });

  return { roomId, participantId: participant.id, requestId: request.id, sessionId: session.id };
}

describe("Expired-room data retention purge job (MR-09 / T4.2)", () => {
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

  afterEach(async () => {
    while (activePurgeServices.length > 0) {
      await activePurgeServices.pop()?.shutdown();
    }
  });

  afterAll(async () => {
    await db.disconnect();
  });

  it("purges expired ENDED and idle OPEN rooms (cascading PII/questions) while preserving unexpired, REVOKING, and active-session rooms", async () => {
    const nowMs = Date.now();
    const past = new Date(nowMs - 60_000);
    const future = new Date(nowMs + 3_600_000);

    const expiredEnded = await seedRoomWithData({
      title: "Expired Ended",
      status: "ENDED",
      expiresAt: past,
    });
    const expiredIdleOpen = await seedRoomWithData({
      title: "Expired Idle Open",
      status: "OPEN",
      expiresAt: past,
    });
    const expiredRevoking = await seedRoomWithData({
      title: "Expired Revoking",
      status: "REVOKING",
      expiresAt: past,
    });
    const expiredOpenSession = await seedRoomWithData({
      title: "Expired With Active Speaker",
      status: "OPEN",
      expiresAt: past,
      openSpeakingSession: true,
    });
    const activeUnexpired = await seedRoomWithData({
      title: "Active Unexpired",
      status: "OPEN",
      expiresAt: future,
    });

    const purgedCallbacks: string[] = [];
    const purgeService = new PurgeService({
      prisma: db.prisma,
      logger: createLogger("silent"),
      nowMs: () => nowMs,
      onRoomPurged: (roomId) => purgedCallbacks.push(roomId),
    });
    activePurgeServices.push(purgeService);

    const deletedCount = await purgeService.purgeExpiredRooms();
    expect(deletedCount).toBe(2);
    expect(new Set(purgedCallbacks)).toEqual(
      new Set([expiredEnded.roomId, expiredIdleOpen.roomId])
    );

    // Expired ENDED and idle OPEN rooms + all cascaded rows are gone
    for (const purged of [expiredEnded, expiredIdleOpen]) {
      expect(await db.prisma.room.findUnique({ where: { id: purged.roomId } })).toBeNull();
      expect(
        await db.prisma.participant.count({ where: { roomId: purged.roomId } })
      ).toBe(0);
      expect(
        await db.prisma.speakerRequest.count({ where: { roomId: purged.roomId } })
      ).toBe(0);
      expect(
        await db.prisma.speakingSession.count({ where: { roomId: purged.roomId } })
      ).toBe(0);
      expect(
        await db.prisma.auditLog.count({ where: { roomId: purged.roomId } })
      ).toBe(0);
    }

    // REVOKING, open-session, and unexpired rooms remain intact
    for (const kept of [expiredRevoking, expiredOpenSession, activeUnexpired]) {
      expect(await db.prisma.room.findUnique({ where: { id: kept.roomId } })).not.toBeNull();
      expect(
        await db.prisma.participant.count({ where: { roomId: kept.roomId } })
      ).toBe(1);
      expect(
        await db.prisma.speakerRequest.count({ where: { roomId: kept.roomId } })
      ).toBe(1);
    }
  });

  it("runs at boot via start(), repeats on interval while awake, and stops cleanly on shutdown()", async () => {
    let clockMs = Date.now();
    const expiredAtBoot = await seedRoomWithData({
      title: "Expired At Boot",
      status: "ENDED",
      expiresAt: new Date(clockMs - 10_000),
    });
    const expiresLater = await seedRoomWithData({
      title: "Expires Later",
      status: "ENDED",
      expiresAt: new Date(clockMs + 30_000),
    });

    const onRoomPurged = vi.fn<(roomId: string) => void>();
    const purgeService = new PurgeService({
      prisma: db.prisma,
      logger: createLogger("silent"),
      nowMs: () => clockMs,
      purgeIntervalMsOverride: 80,
      onRoomPurged,
    });
    activePurgeServices.push(purgeService);

    // Boot pass purges already-expired room immediately, leaves later room intact
    const bootDeleted = await purgeService.start();
    expect(bootDeleted).toBe(1);
    expect(purgeService.isRunning).toBe(true);
    expect(await db.prisma.room.findUnique({ where: { id: expiredAtBoot.roomId } })).toBeNull();
    expect(await db.prisma.room.findUnique({ where: { id: expiresLater.roomId } })).not.toBeNull();

    // Advance virtual clock past second room's expiry and let scheduled interval purge it
    clockMs += 60_000;
    await vi.waitFor(
      async () => {
        expect(await db.prisma.room.findUnique({ where: { id: expiresLater.roomId } })).toBeNull();
      },
      { timeout: 2_000, interval: 40 }
    );
    expect(onRoomPurged).toHaveBeenCalledWith(expiredAtBoot.roomId);
    expect(onRoomPurged).toHaveBeenCalledWith(expiresLater.roomId);

    // Shutdown stops interval cleanly
    await purgeService.shutdown();
    expect(purgeService.isRunning).toBe(false);
  });
});
