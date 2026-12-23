import { randomUUID } from "node:crypto";
import path from "node:path";
import type { RoomSnapshot } from "@micrelay/contracts";
import dotenv from "dotenv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadRoomPolicy } from "../../apps/api/src/config/policy.js";
import { createDatabase, type DatabaseHandle } from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";
import type { IMediaService } from "../../apps/api/src/services/media/MediaService.js";
import { ModerationService } from "../../apps/api/src/services/moderationService.js";
import { ReaperService } from "../../apps/api/src/services/reaperService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";

let db: DatabaseHandle;
const seededRoomIds: string[] = [];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function seedRoomWithTwoQueuedSpeakers() {
  const roomId = randomUUID();
  seededRoomIds.push(roomId);
  const expiresAt = new Date(Date.now() + 3_600_000);

  await db.prisma.room.create({
    data: {
      id: roomId,
      title: "probe",
      publicCode: roomId.slice(0, 6).toUpperCase(),
      invitationHash: roomId,
      livekitRoomName: `r-${roomId}`,
      expiresAt,
    },
  });

  const ids: string[] = [];
  const participantIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const participant = await db.prisma.participant.create({
      data: {
        roomId,
        displayName: `p${i}`,
        livekitIdentity: `u-${randomUUID()}`,
        connectionState: "CONNECTED",
        expiresAt,
      },
    });
    const request = await db.prisma.speakerRequest.create({
      data: {
        roomId,
        participantId: participant.id,
        requestType: "VOICE",
        sequenceNo: i + 1,
        idempotencyKey: randomUUID(),
      },
    });
    ids.push(request.id);
    participantIds.push(participant.id);
  }

  return { roomId, ids, participantIds };
}

function createProbeService(delays: number[]) {
  let call = 0;
  const mediaService: IMediaService = {
    ensureRoom: () => Promise.resolve(),
    createHostReceiveToken: () =>
      Promise.resolve({
        token: "host-t",
        livekitUrl: "wss://x",
        expiresAt: new Date().toISOString(),
      }),
    createListenerReceiveToken: () =>
      Promise.resolve({
        token: "listener-t",
        livekitUrl: "wss://x",
        expiresAt: new Date().toISOString(),
      }),
    createSpeakerPublishToken: () =>
      Promise.resolve({
        token: "t",
        livekitUrl: "wss://x",
        expiresAt: new Date().toISOString(),
      }),
    revokeSpeakerPublish: async () => {
      await sleep(delays[call++] ?? 10);
    },
    removeParticipant: () => Promise.resolve(),
    closeRoom: () => Promise.resolve(),
  };

  return new ModerationService({
    prisma: db.prisma,
    policy: loadRoomPolicy(),
    getSnapshot: (roomId: string) =>
      Promise.resolve({
        roomId,
        title: "probe",
        publicCode: "PROBE1",
        status: "OPEN",
        locked: false,
        version: 1,
        maxSlotSeconds: 60,
        participantCount: 2,
        activeSpeaker: null,
        spotlightQuestion: null,
        queue: [],
        serverTime: new Date().toISOString(),
      } satisfies RoomSnapshot),
    mediaService,
  });
}

async function readRoomState(roomId: string) {
  const [room, open] = await Promise.all([
    db.prisma.room.findUnique({
      where: { id: roomId },
      select: { status: true, activeSpeakerId: true, endedAt: true },
    }),
    db.prisma.speakingSession.count({ where: { roomId, endedAt: null } }),
  ]);
  return { room, open };
}

describe("Overlapping speaker-end race probes (MR-01)", () => {
  beforeAll(() => {
    if (!TEST_DB_URL) {
      throw new Error("TEST_DATABASE_URL must be set to run race integration tests");
    }
    db = createDatabase(TEST_DB_URL);
  });

  afterAll(async () => {
    if (seededRoomIds.length > 0) {
      await db.prisma.room.deleteMany({
        where: { id: { in: seededRoomIds } },
      });
    }
    await db.disconnect();
  });

  it("race: slow cut finishing after End Room", async () => {
    const { roomId, ids } = await seedRoomWithTwoQueuedSpeakers();
    const svc = createProbeService([600, 10]);

    await svc.approveRequest({ roomId, requestId: ids[0]!, idempotencyKey: randomUUID() });
    const cut = svc.cutActiveSpeaker({ roomId, idempotencyKey: randomUUID() });
    await sleep(100);
    await svc.endRoom(roomId);
    await cut;

    const s = await readRoomState(roomId);
    expect(s.room?.status).toBe("ENDED");
    expect(s.open).toBe(0);
  });

  it("race: slow duplicate cut finishing after the next speaker is approved", async () => {
    const { roomId, ids } = await seedRoomWithTwoQueuedSpeakers();
    const svc = createProbeService([10, 700]);

    await svc.approveRequest({ roomId, requestId: ids[0]!, idempotencyKey: randomUUID() });
    const c1 = svc.cutActiveSpeaker({ roomId, idempotencyKey: randomUUID() });
    const c2 = svc.cutActiveSpeaker({ roomId, idempotencyKey: randomUUID() });
    await c1;
    await svc.approveRequest({ roomId, requestId: ids[1]!, idempotencyKey: randomUUID() });
    await c2;

    const s = await readRoomState(roomId);
    expect(s.room?.activeSpeakerId).not.toBeNull();
    expect(s.open).toBe(1);
  });

  it("race: reaper tick re-runs a host cut that is slower than one tick", async () => {
    const { roomId, ids } = await seedRoomWithTwoQueuedSpeakers();
    const svc = createProbeService([900, 10]);

    await svc.approveRequest({ roomId, requestId: ids[0]!, idempotencyKey: randomUUID() });
    const reaper = new ReaperService({
      prisma: db.prisma,
      moderationService: svc,
      policy: loadRoomPolicy(),
      logger: createLogger("silent"),
      isParticipantConnected: () => true,
      reaperIntervalMsOverride: 60_000,
    });
    reaper.trackRoom(roomId);

    const cut = svc.cutActiveSpeaker({ roomId, idempotencyKey: randomUUID() });
    await sleep(150);
    await reaper.tick();
    await cut;
    reaper.stop();

    const sess = await db.prisma.speakingSession.findFirst({
      where: { roomId },
      select: { endReason: true },
    });
    expect(sess?.endReason).toBe("HOST_CUT");
  });

  it("race: removing Speaker A during a slow cut does not end newly approved Speaker B (MS-08)", async () => {
    const { roomId, ids, participantIds } = await seedRoomWithTwoQueuedSpeakers();
    let triggerApproveBOnCutSnapshot = false;
    let approvedB = false;
    let svcRef: ModerationService | null = null;

    const mediaService: IMediaService = {
      ensureRoom: () => Promise.resolve(),
      createHostReceiveToken: () =>
        Promise.resolve({ token: "host-t", livekitUrl: "wss://x", expiresAt: new Date().toISOString() }),
      createListenerReceiveToken: () =>
        Promise.resolve({ token: "listener-t", livekitUrl: "wss://x", expiresAt: new Date().toISOString() }),
      createSpeakerPublishToken: () =>
        Promise.resolve({ token: "t", livekitUrl: "wss://x", expiresAt: new Date().toISOString() }),
      revokeSpeakerPublish: async () => {
        await sleep(250);
      },
      removeParticipant: () => Promise.resolve(),
      closeRoom: () => Promise.resolve(),
    };

    const svc = new ModerationService({
      prisma: db.prisma,
      policy: loadRoomPolicy(),
      mediaService,
      getSnapshot: async (rid: string) => {
        // Right after cut's TX 2 commits (room is OPEN again, still before cut resolves inFlightEnds),
        // approve Speaker B so Speaker B is definitely active when queued removeParticipant(A) wakes up.
        if (triggerApproveBOnCutSnapshot && svcRef) {
          triggerApproveBOnCutSnapshot = false;
          await svcRef.approveRequest({
            roomId: rid,
            requestId: ids[1]!,
            idempotencyKey: randomUUID(),
          });
          approvedB = true;
        }
        return {
          roomId: rid,
          title: "probe",
          publicCode: "PROBE1",
          status: "OPEN",
          locked: false,
          version: 1,
          maxSlotSeconds: 60,
          participantCount: 2,
          activeSpeaker: null,
          spotlightQuestion: null,
          queue: [],
          serverTime: new Date().toISOString(),
        } satisfies RoomSnapshot;
      },
    });
    svcRef = svc;

    // 1. Approve Speaker A (p0), then start a slow cut.
    await svc.approveRequest({ roomId, requestId: ids[0]!, idempotencyKey: randomUUID() });
    triggerApproveBOnCutSnapshot = true;
    const cut = svc.cutActiveSpeaker({ roomId, idempotencyKey: randomUUID() });

    // 2. While the slow cut is in flight (Speaker A's session is still open), remove Speaker A.
    await sleep(50);
    const removeA = svc.removeParticipant({
      roomId,
      participantId: participantIds[0]!,
      idempotencyKey: randomUUID(),
      ban: false,
    });

    await Promise.all([cut, removeA]);
    expect(approvedB).toBe(true);

    // Speaker A must be REMOVED, and Speaker B's active turn must remain untouched.
    const [removedA, state] = await Promise.all([
      db.prisma.participant.findUnique({
        where: { id: participantIds[0]! },
        select: { connectionState: true },
      }),
      readRoomState(roomId),
    ]);
    expect(removedA?.connectionState).toBe("REMOVED");
    expect(state.room?.status).toBe("OPEN");
    expect(state.room?.activeSpeakerId).toBe(participantIds[1]);
    expect(state.open).toBe(1);
  });
});
