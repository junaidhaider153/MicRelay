import path from "node:path";
import dotenv from "dotenv";
import { getServiceReadiness, parseEnv } from "./config/env.js";
import { loadRoomPolicy } from "./config/policy.js";
import { createDatabase, type DatabaseHandle } from "./db/prisma.js";
import { createLogger } from "./lib/logger.js";
import { createRealtimeServer } from "./app.js";
import { AuthService } from "./services/authService.js";
import { LiveKitMediaService, type IMediaService } from "./services/media/MediaService.js";

// Load root .env when started from apps/api or repo root (non-overriding).
dotenv.config({ path: path.resolve(import.meta.dirname, "../../../.env") });
dotenv.config();

const env = parseEnv();
const logger = createLogger(env.LOG_LEVEL);
const policy = loadRoomPolicy();
const readiness = getServiceReadiness(env);

let db: DatabaseHandle | undefined;
if (readiness.databaseConfigured && env.DATABASE_URL) {
  db = createDatabase(env.DATABASE_URL);
}

let authService: AuthService | undefined;
if (env.SESSION_JWT_SECRET && env.INVITE_HMAC_SECRET) {
  try {
    authService = new AuthService({
      sessionJwtSecret: env.SESSION_JWT_SECRET,
      inviteHmacSecret: env.INVITE_HMAC_SECRET,
      hostSessionTtlHours: policy.auth.host_session_ttl_hours,
      projectorSessionTtlHours: policy.auth.projector_session_ttl_hours,
      participantSessionTtlHours: policy.auth.participant_session_ttl_hours,
    });
  } catch (err) {
    logger.warn({ err }, "Auth secret configuration invalid; starting without AuthService");
  }
}

let mediaService: IMediaService | undefined;
if (readiness.livekitConfigured) {
  try {
    mediaService = new LiveKitMediaService({
      livekitUrl: env.LIVEKIT_URL ?? "",
      apiKey: env.LIVEKIT_API_KEY ?? "",
      apiSecret: env.LIVEKIT_API_SECRET ?? "",
    });
  } catch (err) {
    logger.warn({ err }, "LiveKit configuration invalid; starting without MediaService");
  }
}

const realtime = createRealtimeServer({
  env,
  logger,
  prisma: db?.prisma,
  authService,
  mediaService,
  policy,
  checkDatabaseHealth: db ? () => db.checkHealth() : undefined,
});

async function start(): Promise<void> {
  if (realtime.reaperService) {
    await realtime.reaperService.boot();
  }
  if (realtime.socketGateway) {
    await realtime.socketGateway.reconcileBootPresence();
  }
  if (realtime.purgeService) {
    await realtime.purgeService.start();
  }

  realtime.httpServer.listen(env.API_PORT, () => {
    logger.info(
      {
        port: env.API_PORT,
        env: env.NODE_ENV,
        serveWeb: env.SERVE_WEB,
        databaseConfigured: readiness.databaseConfigured,
        livekitConfigured: readiness.livekitConfigured,
        socketEnabled: Boolean(realtime.socketGateway),
      },
      "MicRelay API listening"
    );
  });
}

void start().catch((err: unknown) => {
  logger.fatal({ err }, "Failed to start MicRelay API");
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down MicRelay API");
  void (async () => {
    try {
      await realtime.close();
    } catch (err) {
      logger.error({ err }, "Error closing HTTP/Socket server during shutdown");
    }
    if (db) {
      await db.disconnect().catch((err: unknown) => {
        logger.error({ err }, "Error disconnecting database during shutdown");
      });
    }
    logger.info("HTTP server, Socket.IO gateway, and database closed");
    process.exit(0);
  })();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
