import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import type { ErrorEnvelope } from "@micrelay/contracts";
import type { ApiEnv } from "./config/env.js";
import { loadRoomPolicy, type RoomPolicy } from "./config/policy.js";
import type { PrismaClient } from "./generated/prisma/client.js";
import { AppError } from "./lib/errors.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { createRateLimiters } from "./middleware/rateLimit.js";
import { SocketGateway } from "./realtime/socketGateway.js";
import { createHealthRouter, type DatabaseHealthCheck } from "./routes/health.js";
import { createModerationRouter } from "./routes/moderation.js";
import { createPocRouter } from "./routes/poc.js";
import { createQueueRouter } from "./routes/queue.js";
import { createRoomsRouter } from "./routes/rooms.js";
import { createWebhooksRouter } from "./routes/webhooks.js";
import type { AuthService } from "./services/authService.js";
import type { IMediaService } from "./services/media/MediaService.js";
import { ModerationService } from "./services/moderationService.js";
import { PurgeService } from "./services/purgeService.js";
import { QueueService } from "./services/queueService.js";
import { ReaperService } from "./services/reaperService.js";
import { RoomService } from "./services/roomService.js";

export interface CreateAppOptions {
  env: ApiEnv;
  logger: Logger;
  prisma?: PrismaClient;
  authService?: AuthService;
  mediaService?: IMediaService;
  roomService?: RoomService;
  queueService?: QueueService;
  moderationService?: ModerationService;
  policy?: RoomPolicy;
  checkDatabaseHealth?: DatabaseHealthCheck;
  webDistDir?: string;
}

/**
 * Resolves the built SPA directory (`apps/web/dist`) across local dev, Docker, and Netlify Server
 * bundles where `import.meta.dirname` may differ from the repository root (`process.cwd()`).
 */
export function resolveWebDistDir(explicitDir?: string, cwd: string = process.cwd()): string {
  if (explicitDir) {
    return explicitDir;
  }

  const candidates = [
    path.resolve(import.meta.dirname, "../../web/dist"),
    path.resolve(import.meta.dirname, "../../../apps/web/dist"),
    path.resolve(cwd, "apps/web/dist"),
    path.resolve(cwd, "../web/dist"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }

  return candidates[2]!;
}

export function createApp({
  env,
  logger,
  prisma,
  authService,
  mediaService,
  roomService: providedRoomService,
  queueService: providedQueueService,
  moderationService: providedModerationService,
  policy,
  checkDatabaseHealth,
  webDistDir,
}: CreateAppOptions): Express {
  const app = express();

  app.set("trust proxy", env.TRUST_PROXY);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          imgSrc: ["'self'", "data:", "blob:"],
          mediaSrc: ["'self'", "blob:"],
          connectSrc: ["'self'", "ws:", "wss:", "https:"],
          fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    })
  );

  // Instantiate shared services up-front so optional LiveKit webhooks can mount BEFORE express.json().
  let roomService: RoomService | undefined;
  let queueService: QueueService | undefined;
  let moderationService: ModerationService | undefined;
  let resolvedPolicy: RoomPolicy | undefined;

  if (prisma && authService && (providedRoomService || mediaService)) {
    resolvedPolicy = policy ?? loadRoomPolicy();
    roomService =
      providedRoomService ??
      new RoomService({
        prisma,
        authService,
        mediaService: mediaService!,
        policy: resolvedPolicy,
        publicAppUrl: env.PUBLIC_APP_URL,
        maxRemoteListenersPerRoom: env.MAX_REMOTE_LISTENERS_PER_ROOM,
      });
    const activeRoomService = roomService;
    queueService =
      providedQueueService ??
      new QueueService({
        prisma,
        getSnapshot: (roomId) => activeRoomService.getSnapshot(roomId),
      });
    moderationService =
      providedModerationService ??
      (mediaService
        ? new ModerationService({
            prisma,
            mediaService,
            policy: resolvedPolicy,
            getSnapshot: (roomId) => activeRoomService.getSnapshot(roomId),
            logger,
            onParticipantRemoved: (roomId, participantId) => {
              activeRoomService.releaseListener(roomId, participantId);
            },
            onRoomEnded: (roomId) => {
              activeRoomService.releaseRoomListeners(roomId);
            },
          })
        : undefined);
  } else if (providedModerationService) {
    moderationService = providedModerationService;
  }

  // Optional LiveKit webhook hardening (TDD §2.3b, T2.6) — mounted BEFORE express.json() for raw body signature verification.
  if (env.LIVEKIT_WEBHOOKS_ENABLED && prisma && mediaService && moderationService) {
    const activeRoomServiceForWebhooks = roomService;
    app.use(
      "/api/v1",
      createWebhooksRouter({
        prisma,
        mediaService,
        moderationService,
        logger,
        ...(activeRoomServiceForWebhooks
          ? {
              onListenerLeft: (roomId, participantId) => {
                activeRoomServiceForWebhooks.releaseListener(roomId, participantId);
              },
            }
          : {}),
      })
    );
  }

  app.use(express.json({ limit: "64kb" }));

  app.use("/api/v1", createHealthRouter(env, checkDatabaseHealth));

  // Dev-only Phase 0 PoC route — strictly unmounted in production.
  if (env.NODE_ENV !== "production") {
    app.use("/api/v1", createPocRouter({ env, logger, mediaService }));
  }

  // Room, queue, moderation & auth REST routes (instantiates fresh per-app rate limiters so tests never bleed state).
  if (prisma && authService && roomService && queueService && resolvedPolicy) {
    const rateLimiters = createRateLimiters(resolvedPolicy);
    const auth = createAuthMiddleware({ authService, prisma });
    const activeModerationService = moderationService;
    app.use(
      "/api/v1",
      createRoomsRouter({
        roomService,
        endRoomHandler: activeModerationService
          ? (roomId) => activeModerationService.endRoom(roomId)
          : undefined,
        auth,
        rateLimiters,
      })
    );
    app.use("/api/v1", createQueueRouter({ queueService, auth, rateLimiters }));
    if (activeModerationService) {
      app.use(
        "/api/v1",
        createModerationRouter({ moderationService: activeModerationService, auth, rateLimiters })
      );
    }
  }

  // Explicit JSON 404 for unknown API routes BEFORE any SPA fallback.
  app.all("/api", (_req, res) => {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "API route not found",
      },
    });
  });
  app.all("/api/{*splat}", (_req, res) => {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "API route not found",
      },
    });
  });

  if (env.SERVE_WEB) {
    const resolvedWebDist = resolveWebDistDir(webDistDir);
    const indexHtmlPath = path.join(resolvedWebDist, "index.html");

    if (fs.existsSync(indexHtmlPath)) {
      app.use(
        express.static(resolvedWebDist, {
          index: false,
          maxAge: "1y",
          immutable: true,
        })
      );
      app.get("/{*splat}", (_req, res) => {
        res.setHeader("Cache-Control", "no-cache");
        res.sendFile(indexHtmlPath);
      });
    } else {
      logger.warn(
        { webDistDir: resolvedWebDist },
        "SERVE_WEB=true but web dist index.html was not found"
      );
    }
  }

  // Express 5 global error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.httpStatus).json(err.toEnvelope());
      return;
    }

    if (
      err instanceof SyntaxError &&
      "status" in err &&
      (err as { status?: unknown }).status === 400
    ) {
      const envelope: ErrorEnvelope = {
        error: {
          code: "VALIDATION_ERROR",
          message: "Malformed JSON request body",
        },
      };
      res.status(400).json(envelope);
      return;
    }

    logger.error({ err }, "Unhandled Express error");
    const envelope: ErrorEnvelope = {
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      },
    };
    res.status(500).json(envelope);
  });

  return app;
}

export interface CreateRealtimeServerOptions extends CreateAppOptions {
  disconnectGraceMsOverride?: number;
  reaperIntervalMsOverride?: number;
  disconnectCutMsOverride?: number;
  purgeIntervalMsOverride?: number;
  queueBroadcastCoalesceMsOverride?: number;
  skipRowLockForTest?: boolean;
}

export interface RealtimeServerHandle {
  httpServer: http.Server;
  app: Express;
  roomService?: RoomService;
  queueService?: QueueService;
  moderationService?: ModerationService;
  reaperService?: ReaperService;
  purgeService?: PurgeService;
  socketGateway?: SocketGateway;
  close: () => Promise<void>;
}

/**
 * Creates the unified HTTP + Express + Socket.IO server sharing one origin/port.
 */
export function createRealtimeServer(options: CreateRealtimeServerOptions): RealtimeServerHandle {
  const resolvedPolicy = options.policy ?? loadRoomPolicy();

  let roomService = options.roomService;
  if (!roomService && options.prisma && options.authService && options.mediaService) {
    roomService = new RoomService({
      prisma: options.prisma,
      authService: options.authService,
      mediaService: options.mediaService,
      policy: resolvedPolicy,
      publicAppUrl: options.env.PUBLIC_APP_URL,
      maxRemoteListenersPerRoom: options.env.MAX_REMOTE_LISTENERS_PER_ROOM,
    });
  }

  let queueService = options.queueService;
  if (!queueService && options.prisma && roomService) {
    const activeRoomService = roomService;
    queueService = new QueueService({
      prisma: options.prisma,
      getSnapshot: (roomId) => activeRoomService.getSnapshot(roomId),
    });
  }

  let moderationService = options.moderationService;
  if (!moderationService && options.prisma && options.mediaService && roomService) {
    const activeRoomService = roomService;
    moderationService = new ModerationService({
      prisma: options.prisma,
      mediaService: options.mediaService,
      policy: resolvedPolicy,
      getSnapshot: (roomId) => activeRoomService.getSnapshot(roomId),
      logger: options.logger,
      onParticipantRemoved: (roomId, participantId) => {
        activeRoomService.releaseListener(roomId, participantId);
      },
      onRoomEnded: (roomId) => {
        activeRoomService.releaseRoomListeners(roomId);
      },
      skipRowLockForTest: options.skipRowLockForTest,
    });
  }

  const app = createApp({
    ...options,
    policy: resolvedPolicy,
    roomService,
    queueService,
    moderationService,
  });

  const httpServer = http.createServer(app);

  let socketGateway: SocketGateway | undefined;
  if (options.prisma && options.authService && roomService && queueService) {
    const activeRoomService = roomService;
    const activeQueueService = queueService;
    socketGateway = new SocketGateway({
      httpServer,
      prisma: options.prisma,
      authService: options.authService,
      policy: resolvedPolicy,
      logger: options.logger,
      getSnapshot: (roomId) => activeRoomService.getSnapshot(roomId),
      queueHandlers: {
        onRaiseHand: ({ roomId, participantId, idempotencyKey }) =>
          activeQueueService.createRequest({
            roomId,
            participantId,
            idempotencyKey,
            requestType: "VOICE",
          }),
        onSubmitText: ({ roomId, participantId, idempotencyKey, textBody }) =>
          activeQueueService.createRequest({
            roomId,
            participantId,
            idempotencyKey,
            requestType: "TEXT",
            textBody,
          }),
        onCancel: ({ roomId, participantId, requestId }) =>
          activeQueueService.cancelRequest({ roomId, participantId, requestId }),
      },
      moderationHandlers: moderationService
        ? {
            onCut: ({ roomId, idempotencyKey }) =>
              moderationService.cutActiveSpeaker({ roomId, idempotencyKey }),
          }
        : undefined,
      disconnectGraceMsOverride: options.disconnectGraceMsOverride,
      queueBroadcastCoalesceMsOverride: options.queueBroadcastCoalesceMsOverride,
    });
    activeRoomService.setBroadcaster(socketGateway);
    activeQueueService.setBroadcaster(socketGateway);
    moderationService?.setBroadcaster(socketGateway);
  }

  let reaperService: ReaperService | undefined;
  if (options.prisma && moderationService) {
    const activeGateway = socketGateway;
    const activeReaper = new ReaperService({
      prisma: options.prisma,
      moderationService,
      policy: resolvedPolicy,
      logger: options.logger,
      isParticipantConnected: (participantId) =>
        activeGateway ? activeGateway.isParticipantConnected(participantId) : false,
      reaperIntervalMsOverride: options.reaperIntervalMsOverride,
      disconnectCutMsOverride: options.disconnectCutMsOverride,
    });
    moderationService.setOnSessionActivated((roomId) => {
      activeReaper.trackRoom(roomId);
    });
    moderationService.setOnRevokeFailed((roomId, reason) => {
      activeReaper.trackRevokingRoom(roomId, reason);
    });
    reaperService = activeReaper;
  }

  let purgeService: PurgeService | undefined;
  if (options.prisma) {
    const activeRoomServiceForPurge = roomService;
    purgeService = new PurgeService({
      prisma: options.prisma,
      logger: options.logger,
      inactivityTtlMinutes: options.policy?.room.default_inactivity_ttl_minutes,
      purgeIntervalMsOverride: options.purgeIntervalMsOverride,
      onRoomPurged: (roomId) => {
        activeRoomServiceForPurge?.releaseRoomListeners(roomId);
      },
    });
  }

  return {
    httpServer,
    app,
    roomService,
    queueService,
    moderationService,
    reaperService,
    purgeService,
    socketGateway,
    close: async () => {
      // Stop incoming Socket.IO traffic/timers and drain in-flight WS DB writes first,
      // then shut down the reaper, purge timer, and any in-flight moderation end flows.
      if (socketGateway) {
        await socketGateway.close();
      }
      if (reaperService) {
        await reaperService.shutdown();
      }
      if (purgeService) {
        await purgeService.shutdown();
      }
      if (moderationService) {
        await moderationService.waitForIdle();
      }
      if (httpServer.listening) {
        httpServer.closeIdleConnections?.();
        await new Promise<void>((resolve, reject) => {
          httpServer.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
    },
  };
}
