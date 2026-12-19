import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { PocTokenResponseSchema } from "@micrelay/contracts";
import { createApp } from "../app.js";
import { parseEnv } from "../config/env.js";
import { createLogger } from "../lib/logger.js";
import { MediaServiceError, type IMediaService } from "../services/media/MediaService.js";

function createMockMediaService() {
  const ensureRoom = vi.fn<IMediaService["ensureRoom"]>().mockResolvedValue(undefined);
  const createHostReceiveToken = vi
    .fn<IMediaService["createHostReceiveToken"]>()
    .mockResolvedValue({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-host-jwt",
      expiresAt: "2026-12-19T15:00:00.000Z",
    });
  const createSpeakerPublishToken = vi
    .fn<IMediaService["createSpeakerPublishToken"]>()
    .mockResolvedValue({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-speaker-jwt",
      expiresAt: "2026-12-19T14:48:00.000Z",
    });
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
    createSpeakerPublishToken,
    revokeSpeakerPublish,
    removeParticipant,
    closeRoom,
  };

  return {
    service,
    createHostReceiveToken,
    createSpeakerPublishToken,
  };
}

describe("POST /api/v1/poc/token", () => {
  it("is strictly disabled (404 JSON) when NODE_ENV=production", async () => {
    const mock = createMockMediaService();
    const env = parseEnv({
      NODE_ENV: "production",
      LOG_LEVEL: "silent",
      SERVE_WEB: "false",
    });
    const app = createApp({ env, logger: createLogger("silent"), mediaService: mock.service });

    const res = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "host", roomName: "micrelay-poc" });

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "API route not found",
      },
    });
    expect(mock.createHostReceiveToken).not.toHaveBeenCalled();
    expect(mock.createSpeakerPublishToken).not.toHaveBeenCalled();
  });

  it("still returns JSON 404 (not SPA index.html) when NODE_ENV=production and SERVE_WEB=true", async () => {
    const mock = createMockMediaService();
    const tmpWebDist = fs.mkdtempSync(path.join(os.tmpdir(), "micrelay-poc-prod-"));
    fs.writeFileSync(path.join(tmpWebDist, "index.html"), "<!doctype html><html><body>SPA</body></html>");

    try {
      const env = parseEnv({
        NODE_ENV: "production",
        LOG_LEVEL: "silent",
        SERVE_WEB: "true",
      });
      const app = createApp({
        env,
        logger: createLogger("silent"),
        mediaService: mock.service,
        webDistDir: tmpWebDist,
      });

      const res = await request(app)
        .post("/api/v1/poc/token")
        .send({ role: "speaker", roomName: "micrelay-poc" });

      expect(res.status).toBe(404);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.body).toEqual({
        error: {
          code: "NOT_FOUND",
          message: "API route not found",
        },
      });
      expect(mock.createSpeakerPublishToken).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpWebDist, { recursive: true, force: true });
    }
  });

  it("rejects invalid payloads with 400 VALIDATION_ERROR", async () => {
    const mock = createMockMediaService();
    const env = parseEnv({ NODE_ENV: "development", LOG_LEVEL: "silent" });
    const app = createApp({ env, logger: createLogger("silent"), mediaService: mock.service });

    const badRole = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "admin", roomName: "micrelay-poc" });
    expect(badRole.status).toBe(400);
    expect(badRole.body).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });

    const badRoom = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "host", roomName: "bad room name!" });
    expect(badRoom.status).toBe(400);
    expect(badRoom.body).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });
  });

  it("returns 503 MEDIA_UNAVAILABLE when LiveKit is not configured", async () => {
    const env = parseEnv({ NODE_ENV: "development", LOG_LEVEL: "silent" });
    const app = createApp({ env, logger: createLogger("silent") });

    const res = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "host", roomName: "micrelay-poc" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: {
        code: "MEDIA_UNAVAILABLE",
        message: "LiveKit media service is not configured in environment",
      },
    });
  });

  it("issues a receive-only host token for role=host in dev mode", async () => {
    const mock = createMockMediaService();
    const env = parseEnv({
      NODE_ENV: "development",
      LOG_LEVEL: "silent",
      LIVEKIT_API_SECRET: "do-not-leak-secret",
    });
    const app = createApp({ env, logger: createLogger("silent"), mediaService: mock.service });

    const res = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "host", roomName: "poc-hall", identity: "host-laptop" });

    expect(res.status).toBe(200);
    const parsed = PocTokenResponseSchema.parse(res.body);
    expect(parsed).toEqual({
      livekitUrl: "wss://demo.livekit.cloud",
      token: "mock-host-jwt",
      expiresAt: "2026-12-19T15:00:00.000Z",
      roomName: "poc-hall",
      identity: "host-laptop",
      role: "host",
    });
    expect(mock.createHostReceiveToken).toHaveBeenCalledWith("poc-hall", "host-laptop");
    expect(mock.createSpeakerPublishToken).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain("do-not-leak-secret");
  });

  it("issues a per-session speaker publish token (180s TTL) for role=speaker in dev mode", async () => {
    const mock = createMockMediaService();
    const env = parseEnv({ NODE_ENV: "development", LOG_LEVEL: "silent" });
    const app = createApp({ env, logger: createLogger("silent"), mediaService: mock.service });

    const res = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "speaker", roomName: "poc-hall", identity: "phone-1" });

    expect(res.status).toBe(200);
    const parsed = PocTokenResponseSchema.parse(res.body);
    expect(parsed.role).toBe("speaker");
    expect(parsed.identity).toMatch(/^phone-1\.[0-9a-f]{8}$/);
    expect(mock.createSpeakerPublishToken).toHaveBeenCalledWith("poc-hall", parsed.identity, 180);
    expect(mock.createHostReceiveToken).not.toHaveBeenCalled();
  });

  it("catches MediaServiceError and returns sanitized 503 ErrorEnvelope without stack or secret leakage", async () => {
    const mock = createMockMediaService();
    mock.createHostReceiveToken.mockRejectedValueOnce(
      new MediaServiceError("LiveKit createHostReceiveToken failed: upstream timeout", {
        code: "SFU_ERROR",
        operation: "createHostReceiveToken",
        status: 503,
      })
    );

    const env = parseEnv({ NODE_ENV: "development", LOG_LEVEL: "silent" });
    const app = createApp({ env, logger: createLogger("silent"), mediaService: mock.service });

    const res = await request(app)
      .post("/api/v1/poc/token")
      .send({ role: "host", roomName: "poc-hall" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: {
        code: "MEDIA_UNAVAILABLE",
        message: "Media service unavailable",
      },
    });
    expect(JSON.stringify(res.body)).not.toContain("stack");
    expect(JSON.stringify(res.body)).not.toContain("upstream timeout");
  });
});
