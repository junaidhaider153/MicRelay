import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CreateRoomResponseSchema,
  JoinRoomResponseSchema,
  MediaGrantSchema,
  RoomLookupResponseSchema,
  RoomSnapshotSchema,
} from "@micrelay/contracts";
import { createApp } from "../../apps/api/src/app.js";
import { parseEnv } from "../../apps/api/src/config/env.js";
import { loadRoomPolicy, type RoomPolicy } from "../../apps/api/src/config/policy.js";
import { createDatabase, type DatabaseHandle } from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";
import { AuthService } from "../../apps/api/src/services/authService.js";
import { RoomService } from "../../apps/api/src/services/roomService.js";
import {
  MediaServiceError,
  listenerMediaIdentity,
  type IMediaService,
} from "../../apps/api/src/services/media/MediaService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const TEST_JWT_SECRET = "integration-test-jwt-secret-at-least-32-bytes";
const TEST_HMAC_SECRET = "integration-test-hmac-secret-at-least-32-bytes";

let db: DatabaseHandle;
let basePolicy: RoomPolicy;

function createMockMediaService() {
  const ensureRoom = vi.fn<IMediaService["ensureRoom"]>().mockResolvedValue(undefined);
  const createHostReceiveToken = vi
    .fn<IMediaService["createHostReceiveToken"]>()
    .mockImplementation(() =>
      Promise.resolve({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-host-receive-jwt",
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      })
    );
  const createListenerReceiveToken = vi
    .fn<NonNullable<IMediaService["createListenerReceiveToken"]>>()
    .mockImplementation(() =>
      Promise.resolve({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-listener-receive-jwt",
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      })
    );
  const createSpeakerPublishToken = vi
    .fn<IMediaService["createSpeakerPublishToken"]>()
    .mockImplementation(() =>
      Promise.resolve({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-speaker-publish-jwt",
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
      })
    );
  const revokeSpeakerPublish = vi
    .fn<IMediaService["revokeSpeakerPublish"]>()
    .mockResolvedValue(undefined);
  const removeParticipant = vi
    .fn<IMediaService["removeParticipant"]>()
    .mockResolvedValue(undefined);
  const closeRoom = vi.fn<IMediaService["closeRoom"]>().mockResolvedValue(undefined);

  const service: IMediaService = {
    ensureRoom,
    createHostReceiveToken,
    createListenerReceiveToken,
    createSpeakerPublishToken,
    revokeSpeakerPublish,
    removeParticipant,
    closeRoom,
  };

  return {
    service,
    ensureRoom,
    createHostReceiveToken,
    createListenerReceiveToken,
    closeRoom,
  };
}

function buildTestApp(opts?: {
  policyOverride?: RoomPolicy;
  maxRemoteListenersPerRoom?: number;
}) {
  const policy = opts?.policyOverride ?? basePolicy;
  const media = createMockMediaService();
  const authService = new AuthService({
    sessionJwtSecret: TEST_JWT_SECRET,
    inviteHmacSecret: TEST_HMAC_SECRET,
    hostSessionTtlHours: policy.auth.host_session_ttl_hours,
    projectorSessionTtlHours: policy.auth.projector_session_ttl_hours,
    participantSessionTtlHours: policy.auth.participant_session_ttl_hours,
  });
  const env = parseEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    PUBLIC_APP_URL: "https://micrelay.example",
    TRUST_PROXY: "0",
    DATABASE_URL: TEST_DB_URL,
    ...(opts?.maxRemoteListenersPerRoom !== undefined
      ? { MAX_REMOTE_LISTENERS_PER_ROOM: String(opts.maxRemoteListenersPerRoom) }
      : {}),
  });

  const app = createApp({
    env,
    logger: createLogger("silent"),
    prisma: db.prisma,
    authService,
    mediaService: media.service,
    policy,
    checkDatabaseHealth: () => db.checkHealth(),
  });

  return { app, media, authService };
}

beforeAll(() => {
  if (!TEST_DB_URL) {
    throw new Error("TEST_DATABASE_URL must be configured for integration tests");
  }
  db = createDatabase(TEST_DB_URL);
  basePolicy = loadRoomPolicy();
});

beforeEach(async () => {
  await db.pool.query(
    "TRUNCATE TABLE audit_logs, speaking_sessions, speaker_requests, participants, rooms RESTART IDENTITY CASCADE"
  );
});

afterAll(async () => {
  if (db) {
    await db.disconnect();
  }
});

describe("Room lifecycle, auth, and rate-limit REST API (T1.2)", () => {
  it("creates a room with #t= fragment inviteUrl, receive-only hostMedia, and leaves no orphan row on SFU failure", async () => {
    const { app, media } = buildTestApp();

    // 1. Transient SFU failure must NOT commit an orphaned room row
    media.ensureRoom.mockRejectedValueOnce(
      new MediaServiceError("LiveKit ensureRoom failed: timeout", {
        code: "SFU_ERROR",
        operation: "ensureRoom",
        status: 503,
      })
    );
    const failedRes = await request(app)
      .post("/api/v1/rooms")
      .send({ title: "Should Not Persist", maxSlotSeconds: 60 });
    expect(failedRes.status).toBe(503);
    expect(failedRes.body).toMatchObject({ error: { code: "MEDIA_UNAVAILABLE" } });
    expect(await db.prisma.room.count()).toBe(0);

    // 2. Happy path
    const res = await request(app)
      .post("/api/v1/rooms")
      .send({ title: "BSCS Final Year Seminar", maxSlotSeconds: 75 });

    expect(res.status).toBe(201);
    const created = CreateRoomResponseSchema.parse(res.body);
    expect(created.title).toBe("BSCS Final Year Seminar");
    expect(created.snapshot.maxSlotSeconds).toBe(75);
    expect(created.inviteUrl).toMatch(
      new RegExp(`^https://micrelay\\.example/join/${created.publicCode}#t=[A-Za-z0-9_-]{24,}$`)
    );
    expect(created.inviteUrl).not.toContain("?t=");
    expect(media.ensureRoom).toHaveBeenCalledTimes(2);
    expect(media.createHostReceiveToken).toHaveBeenCalledTimes(1);

    const audits = await db.prisma.auditLog.findMany({ where: { roomId: created.roomId } });
    expect(audits.some((a) => a.action === "ROOM_CREATED")).toBe(true);
  });

  it("normalizes lowercase publicCode on lookup & join, issues zero LiveKit credentials on join, and rate-limits lookup", async () => {
    const { app } = buildTestApp();

    const createRes = await request(app)
      .post("/api/v1/rooms")
      .send({ title: "Town Hall", maxSlotSeconds: 60 });
    const created = CreateRoomResponseSchema.parse(createRes.body);
    const inviteToken = created.inviteUrl.split("#t=")[1] ?? "";

    // Lowercase code lookup works and leaks zero secrets
    const lookupRes = await request(app).get(
      `/api/v1/rooms/lookup/${created.publicCode.toLowerCase()}`
    );
    expect(lookupRes.status).toBe(200);
    const lookup = RoomLookupResponseSchema.parse(lookupRes.body);
    expect(lookup.roomId).toBe(created.roomId);
    expect(lookup.publicCode).toBe(created.publicCode);
    expect(JSON.stringify(lookupRes.body)).not.toContain("invitationHash");
    expect(JSON.stringify(lookupRes.body)).not.toContain("livekit");

    // Join via inviteToken (control plane ONLY — zero livekit fields)
    const joinInviteRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/join`)
      .send({ inviteToken, displayName: "Ayesha", seatLabel: "Row 2" });
    expect(joinInviteRes.status).toBe(201);
    const joinedByInvite = JoinRoomResponseSchema.parse(joinInviteRes.body);
    expect(joinedByInvite.snapshot.participantCount).toBe(1);
    expect(JSON.stringify(joinInviteRes.body)).not.toContain("livekitToken");
    expect(JSON.stringify(joinInviteRes.body)).not.toContain("livekitUrl");

    // Join via lowercase publicCode
    const joinCodeRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/join`)
      .send({ publicCode: created.publicCode.toLowerCase(), displayName: "Bilal" });
    expect(joinCodeRes.status).toBe(201);
    const joinedByCode = JoinRoomResponseSchema.parse(joinCodeRes.body);
    expect(joinedByCode.snapshot.participantCount).toBe(2);

    // Invalid invite token rejected -> 403
    const badJoinRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/join`)
      .send({ inviteToken: "aaaaaaaaaaaaaaaaaaaaaaaa", displayName: "Eve" });
    expect(badJoinRes.status).toBe(403);
    expect(badJoinRes.body).toMatchObject({ error: { code: "FORBIDDEN" } });

    // Venue-NAT rate limits (MR-02): 60 successful lookups and 60 joins from one IP get zero 429s;
    // only failed lookups count toward the 20/min/IP brute-force limit, so the 21st wrong code -> 429.
    for (let i = 0; i < 60; i += 1) {
      const ok = await request(app).get(`/api/v1/rooms/lookup/${created.publicCode}`);
      expect(ok.status).toBe(200);
    }

    for (let i = 0; i < 60; i += 1) {
      const joined = await request(app)
        .post(`/api/v1/rooms/${created.roomId}/join`)
        .send({ publicCode: created.publicCode, displayName: `Attendee ${i}` });
      expect(joined.status).toBe(201);
    }

    for (let i = 0; i < 20; i += 1) {
      const wrong = await request(app).get("/api/v1/rooms/lookup/ZZZZZZ");
      expect(wrong.status).toBe(404);
    }

    const throttled = await request(app).get("/api/v1/rooms/lookup/ZZZZZZ");
    expect(throttled.status).toBe(429);
    expect(throttled.body).toMatchObject({ error: { code: "RATE_LIMITED" } });
  });

  it("enforces strict host/projector/participant JWT audience isolation and removed-participant blocking", async () => {
    const { app } = buildTestApp();

    const room1 = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Room 1" })).body
    );
    const room2 = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Room 2" })).body
    );

    const joined = JoinRoomResponseSchema.parse(
      (
        await request(app)
          .post(`/api/v1/rooms/${room1.roomId}/join`)
          .send({ publicCode: room1.publicCode, displayName: "Guest" })
      ).body
    );

    // Projector can read GET /snapshot
    const projSnap = await request(app)
      .get(`/api/v1/rooms/${room1.roomId}/snapshot`)
      .set("Authorization", `Bearer ${room1.projectorToken}`);
    expect(projSnap.status).toBe(200);
    RoomSnapshotSchema.parse(projSnap.body);

    // Projector MUST receive 403 FORBIDDEN on all host-only routes
    for (const reqCall of [
      request(app)
        .get(`/api/v1/rooms/${room1.roomId}`)
        .set("Authorization", `Bearer ${room1.projectorToken}`),
      request(app)
        .post(`/api/v1/rooms/${room1.roomId}/lock`)
        .set("Authorization", `Bearer ${room1.projectorToken}`)
        .send({ locked: true }),
      request(app)
        .post(`/api/v1/rooms/${room1.roomId}/spotlight`)
        .set("Authorization", `Bearer ${room1.projectorToken}`)
        .send({ requestId: null }),
      request(app)
        .post(`/api/v1/rooms/${room1.roomId}/media/host-token`)
        .set("Authorization", `Bearer ${room1.projectorToken}`),
      request(app)
        .post(`/api/v1/rooms/${room1.roomId}/end`)
        .set("Authorization", `Bearer ${room1.projectorToken}`),
    ]) {
      const res = await reqCall;
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: "FORBIDDEN" } });
    }

    // Participant cannot read room2 snapshot (cross-room) or lock room1
    const crossRoom = await request(app)
      .get(`/api/v1/rooms/${room2.roomId}/snapshot`)
      .set("Authorization", `Bearer ${joined.participantToken}`);
    expect(crossRoom.status).toBe(403);

    const participantLock = await request(app)
      .post(`/api/v1/rooms/${room1.roomId}/lock`)
      .set("Authorization", `Bearer ${joined.participantToken}`)
      .send({ locked: true });
    expect(participantLock.status).toBe(403);

    // Host can fetch GET /rooms/:roomId detail
    const hostDetail = await request(app)
      .get(`/api/v1/rooms/${room1.roomId}`)
      .set("Authorization", `Bearer ${room1.hostToken}`);
    expect(hostDetail.status).toBe(200);
    expect(hostDetail.body).toMatchObject({ roomId: room1.roomId, title: "Room 1" });

    // Removed participant gets 403 PARTICIPANT_REMOVED on snapshot
    await db.prisma.participant.update({
      where: { id: joined.participantId },
      data: { connectionState: "REMOVED" },
    });
    const removedSnap = await request(app)
      .get(`/api/v1/rooms/${room1.roomId}/snapshot`)
      .set("Authorization", `Bearer ${joined.participantToken}`);
    expect(removedSnap.status).toBe(403);
    expect(removedSnap.body).toMatchObject({ error: { code: "PARTICIPANT_REMOVED" } });
  });

  it("supports idempotent lock, text-only spotlight, fresh host media token, and idempotent end", async () => {
    const { app, media } = buildTestApp();

    const created = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Panel Q&A" })).body
    );
    const joined = JoinRoomResponseSchema.parse(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/join`)
          .send({ publicCode: created.publicCode, displayName: "Speaker 1" })
      ).body
    );

    // Seed one TEXT and one VOICE request for spotlight testing
    const textReq = await db.prisma.speakerRequest.create({
      data: {
        roomId: created.roomId,
        participantId: joined.participantId,
        requestType: "TEXT",
        textBody: "What is the grading rubric?",
        status: "QUEUED",
        sequenceNo: 1,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    const voiceReq = await db.prisma.speakerRequest.create({
      data: {
        roomId: created.roomId,
        participantId: joined.participantId,
        requestType: "VOICE",
        status: "QUEUED",
        sequenceNo: 2,
        idempotencyKey: crypto.randomUUID(),
      },
    });

    // Lock room (idempotent)
    const lock1 = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/lock`)
      .set("Authorization", `Bearer ${created.hostToken}`)
      .send({ locked: true });
    expect(lock1.status).toBe(200);
    const snapLocked1 = RoomSnapshotSchema.parse((lock1.body as { snapshot: unknown }).snapshot);
    expect(snapLocked1.locked).toBe(true);
    expect(snapLocked1.version).toBe(2);

    const lock2 = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/lock`)
      .set("Authorization", `Bearer ${created.hostToken}`)
      .send({ locked: true });
    expect(lock2.status).toBe(200);
    const snapLocked2 = RoomSnapshotSchema.parse((lock2.body as { snapshot: unknown }).snapshot);
    expect(snapLocked2.version).toBe(2); // No redundant version bump

    // Locked room blocks new joins -> 409 ROOM_LOCKED
    const blockedJoin = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/join`)
      .send({ publicCode: created.publicCode, displayName: "Latecomer" });
    expect(blockedJoin.status).toBe(409);
    expect(blockedJoin.body).toMatchObject({ error: { code: "ROOM_LOCKED" } });

    // Spotlight rejects VOICE request -> 409 REQUEST_NOT_ACTIONABLE
    const badSpotlight = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/spotlight`)
      .set("Authorization", `Bearer ${created.hostToken}`)
      .send({ requestId: voiceReq.id });
    expect(badSpotlight.status).toBe(409);
    expect(badSpotlight.body).toMatchObject({ error: { code: "REQUEST_NOT_ACTIONABLE" } });

    // Spotlight accepts TEXT request and clears with null
    const setSpot = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/spotlight`)
      .set("Authorization", `Bearer ${created.hostToken}`)
      .send({ requestId: textReq.id });
    expect(setSpot.status).toBe(200);
    const snapSpot = RoomSnapshotSchema.parse((setSpot.body as { snapshot: unknown }).snapshot);
    expect(snapSpot.spotlightQuestion?.id).toBe(textReq.id);

    const clearSpot = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/spotlight`)
      .set("Authorization", `Bearer ${created.hostToken}`)
      .send({ requestId: null });
    expect(clearSpot.status).toBe(200);
    const snapCleared = RoomSnapshotSchema.parse((clearSpot.body as { snapshot: unknown }).snapshot);
    expect(snapCleared.spotlightQuestion).toBeNull();

    // Fresh host receive-only media token
    const hostTokenRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/media/host-token`)
      .set("Authorization", `Bearer ${created.hostToken}`);
    expect(hostTokenRes.status).toBe(200);
    MediaGrantSchema.parse(hostTokenRes.body);
    expect(media.createHostReceiveToken).toHaveBeenCalledTimes(2);

    // End room (idempotent on repeat call)
    const end1 = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/end`)
      .set("Authorization", `Bearer ${created.hostToken}`);
    expect(end1.status).toBe(200);
    const snapEnded1 = RoomSnapshotSchema.parse((end1.body as { snapshot: unknown }).snapshot);
    expect(snapEnded1.status).toBe("ENDED");
    expect(media.closeRoom).toHaveBeenCalledTimes(1);

    const end2 = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/end`)
      .set("Authorization", `Bearer ${created.hostToken}`);
    expect(end2.status).toBe(200);
    const snapEnded2 = RoomSnapshotSchema.parse((end2.body as { snapshot: unknown }).snapshot);
    expect(snapEnded2.version).toBe(snapEnded1.version);
    expect(media.closeRoom).toHaveBeenCalledTimes(1);

    // Ended room blocks host-token and new joins -> 409 ROOM_ENDED
    const postEndToken = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/media/host-token`)
      .set("Authorization", `Bearer ${created.hostToken}`);
    expect(postEndToken.status).toBe(409);
    expect(postEndToken.body).toMatchObject({ error: { code: "ROOM_ENDED" } });
  });

  it("keys host moderation rate limit on verified roomId rather than shared IP", async () => {
    const tightPolicy: RoomPolicy = {
      ...basePolicy,
      rate_limits: {
        ...basePolicy.rate_limits,
        moderation_actions_per_host_per_minute: 2,
      },
    };
    const { app } = buildTestApp({ policyOverride: tightPolicy });

    const roomA = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Hall A" })).body
    );
    const roomB = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Hall B" })).body
    );

    // Exhaust roomA's 2 moderation requests from the same client IP
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${roomA.roomId}/lock`)
          .set("Authorization", `Bearer ${roomA.hostToken}`)
          .send({ locked: true })
      ).status
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${roomA.roomId}/lock`)
          .set("Authorization", `Bearer ${roomA.hostToken}`)
          .send({ locked: false })
      ).status
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${roomA.roomId}/lock`)
          .set("Authorization", `Bearer ${roomA.hostToken}`)
          .send({ locked: true })
      ).status
    ).toBe(429);

    // roomB behind the SAME IP still has its own independent host bucket
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${roomB.roomId}/lock`)
          .set("Authorization", `Bearer ${roomB.hostToken}`)
          .send({ locked: true })
      ).status
    ).toBe(200);
  });

  it("issues opt-in receive-only listener tokens strictly to active participants and blocks host/projector/removed/ended", async () => {
    const { app, media } = buildTestApp();

    const created = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Hybrid Q&A" })).body
    );
    const joined = JoinRoomResponseSchema.parse(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/join`)
          .send({ publicCode: created.publicCode, displayName: "Remote Attendee" })
      ).body
    );

    // Unauthenticated -> 401
    expect(
      (await request(app).post(`/api/v1/rooms/${created.roomId}/media/listener-token`)).status
    ).toBe(401);

    // Host and Projector tokens -> 403 FORBIDDEN (participant-only route)
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
          .set("Authorization", `Bearer ${created.hostToken}`)
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
          .set("Authorization", `Bearer ${created.projectorToken}`)
      ).status
    ).toBe(403);

    // Connected participant -> 200 MediaGrant with deterministic `listener_<livekitIdentity>`
    const listenerRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
      .set("Authorization", `Bearer ${joined.participantToken}`);
    expect(listenerRes.status).toBe(200);
    const grant = MediaGrantSchema.parse(listenerRes.body);
    expect(grant.token).toBe("mock-listener-receive-jwt");
    expect(media.createListenerReceiveToken).toHaveBeenCalledTimes(1);
    const calledListenerIdentity = media.createListenerReceiveToken.mock.calls[0]?.[1];
    expect(calledListenerIdentity).toMatch(/^listener_p_/);

    // Removed participant -> 403 PARTICIPANT_REMOVED
    await db.prisma.participant.update({
      where: { id: joined.participantId },
      data: { connectionState: "REMOVED" },
    });
    const removedRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
      .set("Authorization", `Bearer ${joined.participantToken}`);
    expect(removedRes.status).toBe(403);
    expect(removedRes.body).toMatchObject({ error: { code: "PARTICIPANT_REMOVED" } });

    // Join a second participant, then end the room -> 409 ROOM_ENDED
    const joined2 = JoinRoomResponseSchema.parse(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/join`)
          .send({ publicCode: created.publicCode, displayName: "Remote Attendee 2" })
      ).body
    );
    await request(app)
      .post(`/api/v1/rooms/${created.roomId}/end`)
      .set("Authorization", `Bearer ${created.hostToken}`);

    const endedRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
      .set("Authorization", `Bearer ${joined2.participantToken}`);
    expect(endedRes.status).toBe(409);
    expect(endedRes.body).toMatchObject({ error: { code: "ROOM_ENDED" } });
  });

  it("enforces server-side maxRemoteListenersPerRoom cap, allows renewal, frees slots on kick, and blocks when cap is 0 (MR-04)", async () => {
    const { app } = buildTestApp({ maxRemoteListenersPerRoom: 2 });

    const created = CreateRoomResponseSchema.parse(
      (await request(app).post("/api/v1/rooms").send({ title: "Capped Hybrid Q&A" })).body
    );

    const joinParticipant = async (name: string) =>
      JoinRoomResponseSchema.parse(
        (
          await request(app)
            .post(`/api/v1/rooms/${created.roomId}/join`)
            .send({ publicCode: created.publicCode, displayName: name })
        ).body
      );

    const p1 = await joinParticipant("Listener 1");
    const p2 = await joinParticipant("Listener 2");
    const p3 = await joinParticipant("Listener 3");

    // 2 distinct attendees fill the cap
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
          .set("Authorization", `Bearer ${p1.participantToken}`)
      ).status
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
          .set("Authorization", `Bearer ${p2.participantToken}`)
      ).status
    ).toBe(200);

    // Existing listener renewing does NOT double-count against the cap
    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
          .set("Authorization", `Bearer ${p1.participantToken}`)
      ).status
    ).toBe(200);

    // 3rd distinct attendee is rejected with 429 RATE_LIMITED
    const cappedRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
      .set("Authorization", `Bearer ${p3.participantToken}`);
    expect(cappedRes.status).toBe(429);
    expect(cappedRes.body).toMatchObject({ error: { code: "RATE_LIMITED" } });

    // Kicking p1 frees their listener slot so p3 can now listen
    const kickRes = await request(app)
      .post(`/api/v1/rooms/${created.roomId}/participants/${p1.participantId}/remove`)
      .set("Authorization", `Bearer ${created.hostToken}`)
      .send({ idempotencyKey: crypto.randomUUID(), ban: false });
    expect(kickRes.status).toBe(200);

    expect(
      (
        await request(app)
          .post(`/api/v1/rooms/${created.roomId}/media/listener-token`)
          .set("Authorization", `Bearer ${p3.participantToken}`)
      ).status
    ).toBe(200);

    // Strict PA-only mode (cap = 0): rejects all listener tokens
    const { app: strictPaApp } = buildTestApp({ maxRemoteListenersPerRoom: 0 });
    const paRoom = CreateRoomResponseSchema.parse(
      (await request(strictPaApp).post("/api/v1/rooms").send({ title: "PA-Only Hall" })).body
    );
    const paGuest = JoinRoomResponseSchema.parse(
      (
        await request(strictPaApp)
          .post(`/api/v1/rooms/${paRoom.roomId}/join`)
          .send({ publicCode: paRoom.publicCode, displayName: "Hall Guest" })
      ).body
    );
    const disabledRes = await request(strictPaApp)
      .post(`/api/v1/rooms/${paRoom.roomId}/media/listener-token`)
      .set("Authorization", `Bearer ${paGuest.participantToken}`);
    expect(disabledRes.status).toBe(429);
    expect(disabledRes.body).toMatchObject({ error: { code: "RATE_LIMITED" } });
  });

  it("enforces remote listener cap against live connected listeners past 900s token expiry and across restarts (MS-05)", async () => {
    let clockMs = Date.now();
    const authService = new AuthService({
      sessionJwtSecret: TEST_JWT_SECRET,
      inviteHmacSecret: TEST_HMAC_SECRET,
      hostSessionTtlHours: basePolicy.auth.host_session_ttl_hours,
      projectorSessionTtlHours: basePolicy.auth.projector_session_ttl_hours,
      participantSessionTtlHours: basePolicy.auth.participant_session_ttl_hours,
    });

    // --- Part A: Fallback mode (no listListenerIdentities) must NOT drop slots at 900s token expiry ---
    const fallbackMedia = createMockMediaService();
    fallbackMedia.createListenerReceiveToken.mockImplementation(() =>
      Promise.resolve({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-listener-jwt",
        expiresAt: new Date(clockMs + 900_000).toISOString(),
      })
    );
    const fallbackRoomService = new RoomService({
      prisma: db.prisma,
      authService,
      mediaService: fallbackMedia.service,
      policy: basePolicy,
      publicAppUrl: "https://micrelay.example",
      maxRemoteListenersPerRoom: 2,
      nowMs: () => clockMs,
    });

    const roomA = await fallbackRoomService.createRoom({ title: "Fallback Cap Hall", maxSlotSeconds: 60 });
    const a1 = await fallbackRoomService.joinRoom(roomA.roomId, { publicCode: roomA.publicCode, displayName: "A1" });
    const a2 = await fallbackRoomService.joinRoom(roomA.roomId, { publicCode: roomA.publicCode, displayName: "A2" });
    const a3 = await fallbackRoomService.joinRoom(roomA.roomId, { publicCode: roomA.publicCode, displayName: "A3" });

    await fallbackRoomService.issueListenerMediaToken(roomA.roomId, a1.participantId);
    await fallbackRoomService.issueListenerMediaToken(roomA.roomId, a2.participantId);

    // Advance clock +20 minutes (past 900s token TTL) -> listeners remain connected, so a3 MUST be blocked!
    clockMs += 20 * 60_000;
    await expect(
      fallbackRoomService.issueListenerMediaToken(roomA.roomId, a3.participantId)
    ).rejects.toMatchObject({ httpStatus: 429, code: "RATE_LIMITED" });

    // --- Part B: Live SFU listListenerIdentities mode (survives expiry + restart + reflects disconnects) ---
    const liveConnected = new Set<string>();
    const liveMedia = createMockMediaService();
    liveMedia.createListenerReceiveToken.mockImplementation(() =>
      Promise.resolve({
        livekitUrl: "wss://demo.livekit.cloud",
        token: "mock-live-listener-jwt",
        expiresAt: new Date(clockMs + 900_000).toISOString(),
      })
    );
    const listListenerIdentities = vi
      .fn<() => Promise<string[]>>()
      .mockImplementation(() => Promise.resolve(Array.from(liveConnected)));
    const liveMediaService: IMediaService = {
      ...liveMedia.service,
      listListenerIdentities,
    };

    const liveRoomService = new RoomService({
      prisma: db.prisma,
      authService,
      mediaService: liveMediaService,
      policy: basePolicy,
      publicAppUrl: "https://micrelay.example",
      maxRemoteListenersPerRoom: 2,
      nowMs: () => clockMs,
    });

    const roomB = await liveRoomService.createRoom({ title: "Live SFU Cap Hall", maxSlotSeconds: 60 });
    const b1 = await liveRoomService.joinRoom(roomB.roomId, { publicCode: roomB.publicCode, displayName: "B1" });
    const b2 = await liveRoomService.joinRoom(roomB.roomId, { publicCode: roomB.publicCode, displayName: "B2" });
    const b3 = await liveRoomService.joinRoom(roomB.roomId, { publicCode: roomB.publicCode, displayName: "B3" });
    const b4 = await liveRoomService.joinRoom(roomB.roomId, { publicCode: roomB.publicCode, displayName: "B4" });

    const [pRow1, pRow2] = await Promise.all([
      db.prisma.participant.findUniqueOrThrow({ where: { id: b1.participantId }, select: { livekitIdentity: true } }),
      db.prisma.participant.findUniqueOrThrow({ where: { id: b2.participantId }, select: { livekitIdentity: true } }),
    ]);

    await liveRoomService.issueListenerMediaToken(roomB.roomId, b1.participantId);
    liveConnected.add(listenerMediaIdentity(pRow1.livekitIdentity));
    await liveRoomService.issueListenerMediaToken(roomB.roomId, b2.participantId);
    liveConnected.add(listenerMediaIdentity(pRow2.livekitIdentity));

    // Advance clock +20 minutes (past 900s token TTL) while b1 & b2 stay connected in LiveKit
    clockMs += 20 * 60_000;

    // Already-connected listener b1 refreshing token is NOT blocked by its own slot
    await expect(
      liveRoomService.issueListenerMediaToken(roomB.roomId, b1.participantId)
    ).resolves.toMatchObject({ token: "mock-live-listener-jwt" });

    // 3rd attendee b3 MUST still be rejected with 429 RATE_LIMITED
    await expect(
      liveRoomService.issueListenerMediaToken(roomB.roomId, b3.participantId)
    ).rejects.toMatchObject({ httpStatus: 429, code: "RATE_LIMITED" });

    // Simulate server restart: brand-new RoomService with empty in-memory maps still enforces live cap!
    const restartedRoomService = new RoomService({
      prisma: db.prisma,
      authService,
      mediaService: liveMediaService,
      policy: basePolicy,
      publicAppUrl: "https://micrelay.example",
      maxRemoteListenersPerRoom: 2,
      nowMs: () => clockMs,
    });
    await expect(
      restartedRoomService.issueListenerMediaToken(roomB.roomId, b3.participantId)
    ).rejects.toMatchObject({ httpStatus: 429, code: "RATE_LIMITED" });

    // b1 leaves LiveKit (no webhook needed) -> slot frees immediately, b3 succeeds
    liveConnected.delete(listenerMediaIdentity(pRow1.livekitIdentity));
    await expect(
      restartedRoomService.issueListenerMediaToken(roomB.roomId, b3.participantId)
    ).resolves.toMatchObject({ token: "mock-live-listener-jwt" });

    // Burst guard: b3 is in the 30s pending-connect window (not yet in liveConnected) + b2 is live => cap (2) full -> b4 blocked!
    await expect(
      restartedRoomService.issueListenerMediaToken(roomB.roomId, b4.participantId)
    ).rejects.toMatchObject({ httpStatus: 429, code: "RATE_LIMITED" });
  });
});
