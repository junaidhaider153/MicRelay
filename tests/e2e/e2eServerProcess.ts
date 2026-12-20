import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { createRealtimeServer } from "../../apps/api/src/app.js";
import { parseEnv } from "../../apps/api/src/config/env.js";
import { loadRoomPolicy } from "../../apps/api/src/config/policy.js";
import { createDatabase } from "../../apps/api/src/db/prisma.js";
import { createLogger } from "../../apps/api/src/lib/logger.js";
import { AuthService } from "../../apps/api/src/services/authService.js";
import type { IMediaService } from "../../apps/api/src/services/media/MediaService.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const webDistDir = path.join(REPO_ROOT, "apps/web/dist");
const indexHtmlPath = path.join(webDistDir, "index.html");
if (!fs.existsSync(indexHtmlPath)) {
  console.error(
    `[E2E] Missing built SPA at ${indexHtmlPath}. Run "pnpm run build" before "pnpm run test:e2e".`
  );
  process.exit(1);
}

const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
if (!testDbUrl) {
  console.error("[E2E] TEST_DATABASE_URL is not configured in .env.");
  process.exit(1);
}

const requestedPort = Number(process.env.E2E_PORT ?? "4179");
const publicAppUrl = `http://127.0.0.1:${requestedPort}`;

// Apply Prisma migrations to micrelay_test before booting server (space-safe on Windows/POSIX).
const prismaEntry = path.join(REPO_ROOT, "node_modules", "prisma", "build", "index.js");
execFileSync(process.execPath, [prismaEntry, "migrate", "deploy"], {
  cwd: REPO_ROOT,
  env: { ...process.env, DATABASE_URL: testDbUrl },
  stdio: "pipe",
});

const policy = loadRoomPolicy();
const db = createDatabase(testDbUrl);
const authService = new AuthService({
  sessionJwtSecret: "e2e-session-jwt-secret-must-be-at-least-32-chars",
  inviteHmacSecret: "e2e-invite-hmac-secret-must-be-at-least-32-chars",
  hostSessionTtlHours: policy.auth.host_session_ttl_hours,
  projectorSessionTtlHours: policy.auth.projector_session_ttl_hours,
  participantSessionTtlHours: policy.auth.participant_session_ttl_hours,
});

// Deterministic mocked MediaService — E2E smoke tests never depend on external LiveKit Cloud.
const mockMediaService: IMediaService = {
  ensureRoom: async () => undefined,
  createHostReceiveToken: async () => ({
    livekitUrl: "wss://mock-e2e.livekit.local",
    token: "mock-e2e-host-lk-token",
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  }),
  createSpeakerPublishToken: async () => ({
    livekitUrl: "wss://mock-e2e.livekit.local",
    token: "mock-e2e-speaker-lk-token",
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
  }),
  revokeSpeakerPublish: async () => undefined,
  removeParticipant: async () => undefined,
  closeRoom: async () => undefined,
};

const env = parseEnv({
  NODE_ENV: "production",
  LOG_LEVEL: "silent",
  SERVE_WEB: "true",
  TRUST_PROXY: "0",
  PORT: String(requestedPort),
  PUBLIC_APP_URL: publicAppUrl,
  DATABASE_URL: testDbUrl,
});

const realtime = createRealtimeServer({
  env,
  logger: createLogger("silent"),
  prisma: db.prisma,
  authService,
  mediaService: mockMediaService,
  policy,
  checkDatabaseHealth: () => db.checkHealth(),
  webDistDir,
  disconnectGraceMsOverride: 2_000,
  disconnectCutMsOverride: 5_000,
  reaperIntervalMsOverride: 1_000,
});

// E2E-only control endpoints (never mounted in production apps/api/src).
realtime.app.post("/__e2e/truncate", async (_req, res) => {
  await db.pool.query(
    "TRUNCATE TABLE audit_logs, speaking_sessions, speaker_requests, participants, rooms RESTART IDENTITY CASCADE"
  );
  res.status(200).json({ ok: true });
});

let shuttingDown = false;
async function gracefulShutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await realtime.close();
  } finally {
    await db.disconnect().catch(() => undefined);
    process.exit(0);
  }
}

realtime.app.post("/__e2e/shutdown", (_req, res) => {
  res.status(200).json({ ok: true });
  setImmediate(() => {
    void gracefulShutdown();
  });
});

process.on("SIGINT", () => void gracefulShutdown());
process.on("SIGTERM", () => void gracefulShutdown());

await realtime.reaperService?.boot();

realtime.httpServer.listen(requestedPort, "127.0.0.1", () => {
  const addr = realtime.httpServer.address() as AddressInfo;
  console.log(`E2E_READY http://127.0.0.1:${addr.port}`);
});
