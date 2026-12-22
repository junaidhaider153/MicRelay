import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp, resolveWebDistDir } from "../app.js";
import { parseEnv } from "../config/env.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { createLogger } from "../lib/logger.js";
import {
  MediaServiceError,
  hostMediaIdentity,
  listenerMediaIdentity,
  speakerIdentity,
  type IMediaService,
  type VerifiedWebhookEvent,
} from "../services/media/MediaService.js";
import type { ModerationService } from "../services/moderationService.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "abcdef12-3456-4789-8abc-def012345678";
const PARTICIPANT_ID = "22222222-2222-4222-8222-222222222222";
const LK_ROOM = "mr_11111111111141118111111111111111";
const BASE_LK_IDENTITY = "p_speaker_unit";

function createMockWebhookDeps(opts?: {
  room?: { id: string; status: "OPEN" | "REVOKING" | "ENDED"; livekitRoomName: string } | null;
  activeSession?: {
    id: string;
    participant: { id: string; livekitIdentity: string };
  } | null;
  listenerParticipant?: { id: string } | null;
  verifyResult?: VerifiedWebhookEvent;
  verifyError?: Error;
}) {
  const verifyWebhook = vi.fn<NonNullable<IMediaService["verifyWebhook"]>>();
  if (opts?.verifyError) {
    verifyWebhook.mockRejectedValue(opts.verifyError);
  } else {
    verifyWebhook.mockResolvedValue(
      opts?.verifyResult ?? {
        event: "track_published",
        roomName: LK_ROOM,
        participantIdentity: speakerIdentity(BASE_LK_IDENTITY, SESSION_ID),
      }
    );
  }

  const removeParticipant = vi.fn<IMediaService["removeParticipant"]>().mockResolvedValue(undefined);
  const mediaService: IMediaService = {
    ensureRoom: vi.fn().mockResolvedValue(undefined),
    createHostReceiveToken: vi.fn(),
    createSpeakerPublishToken: vi.fn(),
    revokeSpeakerPublish: vi.fn().mockResolvedValue(undefined),
    removeParticipant,
    closeRoom: vi.fn().mockResolvedValue(undefined),
    verifyWebhook,
  };

  const prisma = {
    room: {
      findUnique: vi.fn().mockResolvedValue(
        opts?.room === undefined
          ? { id: ROOM_ID, status: "OPEN", livekitRoomName: LK_ROOM }
          : opts.room
      ),
    },
    speakingSession: {
      findFirst: vi.fn().mockResolvedValue(
        opts?.activeSession === undefined
          ? {
              id: SESSION_ID,
              participant: { id: PARTICIPANT_ID, livekitIdentity: BASE_LK_IDENTITY },
            }
          : opts.activeSession
      ),
    },
    participant: {
      findFirst: vi.fn().mockResolvedValue(opts?.listenerParticipant ?? null),
    },
  } as unknown as PrismaClient;

  const ackTrackLive = vi.fn().mockResolvedValue({});
  const endActiveSession = vi.fn().mockResolvedValue({});
  const moderationService = {
    ackTrackLive,
    endActiveSession,
  } as unknown as ModerationService;

  return {
    prisma,
    mediaService,
    moderationService,
    verifyWebhook,
    removeParticipant,
    ackTrackLive,
    endActiveSession,
  };
}

describe("Production packaging, Helmet CSP, $PORT & LiveKit webhooks (T2.6)", () => {
  it("resolves Render/Fly PORT ahead of API_PORT and parses LIVEKIT_WEBHOOKS_ENABLED", () => {
    const defaultEnv = parseEnv({});
    expect(defaultEnv.API_PORT).toBe(4000);
    expect(defaultEnv.LIVEKIT_WEBHOOKS_ENABLED).toBe(false);

    const localEnv = parseEnv({ API_PORT: "4500" });
    expect(localEnv.API_PORT).toBe(4500);

    const hostedEnv = parseEnv({ PORT: "10000", API_PORT: "4000", LIVEKIT_WEBHOOKS_ENABLED: "true" });
    expect(hostedEnv.API_PORT).toBe(10000);
    expect(hostedEnv.LIVEKIT_WEBHOOKS_ENABLED).toBe(true);
  });

  it("resolves apps/web/dist via process.cwd() fallback for bundled hosts like Netlify Server", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "micrelay-netlify-cwd-"));
    const cwdWebDist = path.join(tmpRoot, "apps", "web", "dist");
    fs.mkdirSync(cwdWebDist, { recursive: true });
    fs.writeFileSync(path.join(cwdWebDist, "index.html"), "<!doctype html><html></html>");

    try {
      // Explicit directory always wins
      expect(resolveWebDistDir(cwdWebDist, tmpRoot)).toBe(cwdWebDist);

      // When no explicit directory is given, resolveWebDistDir returns a valid existing dist path
      const resolved = resolveWebDistDir(undefined, tmpRoot);
      expect(fs.existsSync(path.join(resolved, "index.html"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("serves SPA routes with no-cache and LiveKit-compatible Helmet CSP while returning JSON 404 for unknown/poc API routes", async () => {
    const tmpWebDist = fs.mkdtempSync(path.join(os.tmpdir(), "micrelay-prod-web-"));
    fs.writeFileSync(
      path.join(tmpWebDist, "index.html"),
      "<!doctype html><html><body>MicRelay SPA</body></html>"
    );

    try {
      const env = parseEnv({
        NODE_ENV: "production",
        LOG_LEVEL: "silent",
        SERVE_WEB: "true",
        TRUST_PROXY: "1",
      });
      const app = createApp({ env, logger: createLogger("silent"), webDistDir: tmpWebDist });

      for (const spaPath of ["/", "/join/K7M4P9", `/projector/${ROOM_ID}`]) {
        const res = await request(app).get(spaPath);
        expect(res.status).toBe(200);
        expect(res.text).toContain("MicRelay SPA");
        expect(res.headers["cache-control"]).toBe("no-cache");

        const csp = String(res.headers["content-security-policy"] ?? "");
        expect(csp).toContain("connect-src 'self' ws: wss: https:");
        expect(csp).toContain("media-src 'self' blob:");
        expect(csp).toContain("img-src 'self' data: blob:");
        expect(csp).toContain("style-src 'self' 'unsafe-inline'");
      }

      const pocRes = await request(app).post("/api/v1/poc/token").send({ role: "host" });
      expect(pocRes.status).toBe(404);
      expect(pocRes.headers["content-type"]).toContain("application/json");

      const unknownApi = await request(app).get("/api/v1/does-not-exist");
      expect(unknownApi.status).toBe(404);
      expect(unknownApi.headers["content-type"]).toContain("application/json");
    } finally {
      fs.rmSync(tmpWebDist, { recursive: true, force: true });
    }
  });

  it("keeps POST /api/v1/webhooks/livekit disabled (404) when LIVEKIT_WEBHOOKS_ENABLED=false", async () => {
    const deps = createMockWebhookDeps();
    const env = parseEnv({
      NODE_ENV: "production",
      LOG_LEVEL: "silent",
      SERVE_WEB: "false",
      LIVEKIT_WEBHOOKS_ENABLED: "false",
    });
    const app = createApp({
      env,
      logger: createLogger("silent"),
      prisma: deps.prisma,
      mediaService: deps.mediaService,
      moderationService: deps.moderationService,
    });

    const res = await request(app)
      .post("/api/v1/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .send('{"event":"track_published"}');

    expect(res.status).toBe(404);
    expect(deps.verifyWebhook).not.toHaveBeenCalled();
  });

  it("rejects invalid webhook signatures with 401 and returns idempotent 200 OK for unknown or ENDED rooms", async () => {
    const badSigDeps = createMockWebhookDeps({
      verifyError: new MediaServiceError("Invalid signature", {
        code: "INVALID_ARGUMENT",
        operation: "verifyWebhook",
        status: 401,
      }),
    });
    const env = parseEnv({
      NODE_ENV: "production",
      LOG_LEVEL: "silent",
      LIVEKIT_WEBHOOKS_ENABLED: "true",
    });
    const badSigApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: badSigDeps.prisma,
      mediaService: badSigDeps.mediaService,
      moderationService: badSigDeps.moderationService,
    });

    const badRes = await request(badSigApp)
      .post("/api/v1/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .send('{"event":"track_published"}');
    expect(badRes.status).toBe(401);

    // Unknown room -> 200 OK idempotent no-op
    const unknownRoomDeps = createMockWebhookDeps({ room: null });
    const unknownRoomApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: unknownRoomDeps.prisma,
      mediaService: unknownRoomDeps.mediaService,
      moderationService: unknownRoomDeps.moderationService,
    });
    const unknownRes = await request(unknownRoomApp)
      .post("/api/v1/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .set("Authorization", "Bearer valid-sig")
      .send('{"event":"track_published"}');
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body).toEqual({ ok: true, ignored: true });
    expect(unknownRoomDeps.ackTrackLive).not.toHaveBeenCalled();

    // Already ENDED room -> 200 OK idempotent no-op
    const endedRoomDeps = createMockWebhookDeps({
      room: { id: ROOM_ID, status: "ENDED", livekitRoomName: LK_ROOM },
    });
    const endedRoomApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: endedRoomDeps.prisma,
      mediaService: endedRoomDeps.mediaService,
      moderationService: endedRoomDeps.moderationService,
    });
    const endedRes = await request(endedRoomApp)
      .post("/api/v1/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .set("Authorization", "Bearer valid-sig")
      .send('{"event":"participant_joined"}');
    expect(endedRes.status).toBe(200);
    expect(endedRes.body).toEqual({ ok: true, ignored: true });
    expect(endedRoomDeps.removeParticipant).not.toHaveBeenCalled();
  });

  it("handles track_published, participant_left, and participant_joined (preserving host & active speaker while evicting unauthorized identities)", async () => {
    const env = parseEnv({
      NODE_ENV: "production",
      LOG_LEVEL: "silent",
      LIVEKIT_WEBHOOKS_ENABLED: "true",
    });

    // 1. track_published for active speaker -> calls ackTrackLive
    const pubDeps = createMockWebhookDeps({
      verifyResult: {
        event: "track_published",
        roomName: LK_ROOM,
        participantIdentity: speakerIdentity(BASE_LK_IDENTITY, SESSION_ID),
      },
    });
    const pubApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: pubDeps.prisma,
      mediaService: pubDeps.mediaService,
      moderationService: pubDeps.moderationService,
    });
    const pubRes = await request(pubApp)
      .post("/api/v1/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .set("Authorization", "Bearer sig")
      .send('{"event":"track_published"}');
    expect(pubRes.status).toBe(200);
    expect(pubDeps.ackTrackLive).toHaveBeenCalledWith({ roomId: ROOM_ID, sessionId: SESSION_ID });

    // 2. participant_left for active speaker -> calls endActiveSession(DISCONNECT)
    const leftDeps = createMockWebhookDeps({
      verifyResult: {
        event: "participant_left",
        roomName: LK_ROOM,
        participantIdentity: speakerIdentity(BASE_LK_IDENTITY, SESSION_ID),
      },
    });
    const leftApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: leftDeps.prisma,
      mediaService: leftDeps.mediaService,
      moderationService: leftDeps.moderationService,
    });
    const leftRes = await request(leftApp)
      .post("/api/v1/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .set("Authorization", "Bearer sig")
      .send('{"event":"participant_left"}');
    expect(leftRes.status).toBe(200);
    expect(leftDeps.endActiveSession).toHaveBeenCalledWith({
      roomId: ROOM_ID,
      reason: "DISCONNECT",
      actorType: "SYSTEM",
      actorId: null,
    });

    // 3. participant_joined: preserves room host AND active speaker, evicts unauthorized identity
    const hostJoinDeps = createMockWebhookDeps({
      verifyResult: {
        event: "participant_joined",
        roomName: LK_ROOM,
        participantIdentity: hostMediaIdentity(ROOM_ID),
      },
    });
    const hostJoinApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: hostJoinDeps.prisma,
      mediaService: hostJoinDeps.mediaService,
      moderationService: hostJoinDeps.moderationService,
    });
    expect(
      (
        await request(hostJoinApp)
          .post("/api/v1/webhooks/livekit")
          .set("Content-Type", "application/webhook+json")
          .set("Authorization", "Bearer sig")
          .send("{}")
      ).status
    ).toBe(200);
    expect(hostJoinDeps.removeParticipant).not.toHaveBeenCalled();

    const speakerJoinDeps = createMockWebhookDeps({
      verifyResult: {
        event: "participant_joined",
        roomName: LK_ROOM,
        participantIdentity: speakerIdentity(BASE_LK_IDENTITY, SESSION_ID),
      },
    });
    const speakerJoinApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: speakerJoinDeps.prisma,
      mediaService: speakerJoinDeps.mediaService,
      moderationService: speakerJoinDeps.moderationService,
    });
    expect(
      (
        await request(speakerJoinApp)
          .post("/api/v1/webhooks/livekit")
          .set("Content-Type", "application/webhook+json")
          .set("Authorization", "Bearer sig")
          .send("{}")
      ).status
    ).toBe(200);
    expect(speakerJoinDeps.removeParticipant).not.toHaveBeenCalled();

    // Authorized opt-in remote listener (`listener_<livekitIdentity>`) is preserved
    const listenerJoinDeps = createMockWebhookDeps({
      listenerParticipant: { id: PARTICIPANT_ID },
      verifyResult: {
        event: "participant_joined",
        roomName: LK_ROOM,
        participantIdentity: listenerMediaIdentity(BASE_LK_IDENTITY),
      },
    });
    const listenerJoinApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: listenerJoinDeps.prisma,
      mediaService: listenerJoinDeps.mediaService,
      moderationService: listenerJoinDeps.moderationService,
    });
    expect(
      (
        await request(listenerJoinApp)
          .post("/api/v1/webhooks/livekit")
          .set("Content-Type", "application/webhook+json")
          .set("Authorization", "Bearer sig")
          .send("{}")
      ).status
    ).toBe(200);
    expect(listenerJoinDeps.removeParticipant).not.toHaveBeenCalled();

    // Removed or unknown listener identity is evicted immediately
    const removedListenerDeps = createMockWebhookDeps({
      listenerParticipant: null,
      verifyResult: {
        event: "participant_joined",
        roomName: LK_ROOM,
        participantIdentity: listenerMediaIdentity("p_kicked_user"),
      },
    });
    const removedListenerApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: removedListenerDeps.prisma,
      mediaService: removedListenerDeps.mediaService,
      moderationService: removedListenerDeps.moderationService,
    });
    expect(
      (
        await request(removedListenerApp)
          .post("/api/v1/webhooks/livekit")
          .set("Content-Type", "application/webhook+json")
          .set("Authorization", "Bearer sig")
          .send("{}")
      ).status
    ).toBe(200);
    expect(removedListenerDeps.removeParticipant).toHaveBeenCalledWith(
      LK_ROOM,
      listenerMediaIdentity("p_kicked_user"),
      { revokeToken: true }
    );

    const intruderDeps = createMockWebhookDeps({
      verifyResult: {
        event: "participant_joined",
        roomName: LK_ROOM,
        participantIdentity: "p_stale_token_reuser.deadbeef",
      },
    });
    const intruderApp = createApp({
      env,
      logger: createLogger("silent"),
      prisma: intruderDeps.prisma,
      mediaService: intruderDeps.mediaService,
      moderationService: intruderDeps.moderationService,
    });
    expect(
      (
        await request(intruderApp)
          .post("/api/v1/webhooks/livekit")
          .set("Content-Type", "application/webhook+json")
          .set("Authorization", "Bearer sig")
          .send("{}")
      ).status
    ).toBe(200);
    expect(intruderDeps.removeParticipant).toHaveBeenCalledWith(
      LK_ROOM,
      "p_stale_token_reuser.deadbeef",
      { revokeToken: true }
    );
  });
});
