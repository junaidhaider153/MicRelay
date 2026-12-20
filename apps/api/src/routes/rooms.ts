import {
  CreateRoomBodySchema,
  JoinRoomBodySchema,
  LIMITS,
  LockRoomBodySchema,
  SpotlightTextBodySchema,
} from "@micrelay/contracts";
import { Router } from "express";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { AuthenticatedRequest, createAuthMiddleware } from "../middleware/auth.js";
import type { AppRateLimiters } from "../middleware/rateLimit.js";
import type { RoomService } from "../services/roomService.js";

const RoomIdParamSchema = z.string().uuid();
const PublicCodeParamSchema = z
  .string()
  .trim()
  .toUpperCase()
  .length(LIMITS.publicCodeLength);

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError(400, "VALIDATION_ERROR", `Invalid ${label}`, {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  return result.data;
}

export interface RoomsRouterDeps {
  roomService: RoomService;
  endRoomHandler?: (roomId: string) => Promise<unknown>;
  auth: ReturnType<typeof createAuthMiddleware>;
  rateLimiters: AppRateLimiters;
}

export function createRoomsRouter({
  roomService,
  endRoomHandler,
  auth,
  rateLimiters,
}: RoomsRouterDeps): Router {
  const router = Router();

  // POST /api/v1/rooms
  router.post("/rooms", async (req, res) => {
    const body = parseOrThrow(CreateRoomBodySchema, req.body, "create room payload");
    const created = await roomService.createRoom(body);
    res.status(201).json(created);
  });

  // GET /api/v1/rooms/lookup/:publicCode (MUST be registered before /rooms/:roomId)
  router.get(
    "/rooms/lookup/:publicCode",
    rateLimiters.codeLookupLimiter,
    async (req, res) => {
      const publicCode = parseOrThrow(
        PublicCodeParamSchema,
        req.params.publicCode,
        "publicCode parameter"
      );
      const lookup = await roomService.lookupRoomByCode(publicCode);
      res.status(200).json(lookup);
    }
  );

  // GET /api/v1/rooms/:roomId (Host only)
  router.get("/rooms/:roomId", auth.requireHostAuth, async (req, res) => {
    const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
    const detail = await roomService.getRoomForHost(roomId);
    res.status(200).json(detail);
  });

  // POST /api/v1/rooms/:roomId/join (Public / Attendee — control plane ONLY)
  router.post(
    "/rooms/:roomId/join",
    rateLimiters.joinRoomLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
      const body = parseOrThrow(JoinRoomBodySchema, req.body, "join room payload");
      const joined = await roomService.joinRoom(roomId, body);
      res.status(201).json(joined);
    }
  );

  // GET /api/v1/rooms/:roomId/snapshot (Host, Projector, or Participant)
  router.get("/rooms/:roomId/snapshot", auth.requireSnapshotAuth, async (req, res) => {
    const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
    const snapshot = await roomService.getSnapshot(roomId);
    res.status(200).json(snapshot);
  });

  // POST /api/v1/rooms/:roomId/lock (Host only, idempotent)
  router.post(
    "/rooms/:roomId/lock",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
      const body = parseOrThrow(LockRoomBodySchema, req.body, "lock room payload");
      const snapshot = await roomService.setRoomLocked(roomId, body.locked);
      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/spotlight (Host only)
  router.post(
    "/rooms/:roomId/spotlight",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
      const body = parseOrThrow(SpotlightTextBodySchema, req.body, "spotlight payload");
      const snapshot = await roomService.setSpotlight(roomId, body.requestId);
      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/media/host-token (Host only)
  router.post(
    "/rooms/:roomId/media/host-token",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
      const hostMedia = await roomService.issueHostMediaToken(roomId);
      res.status(200).json(hostMedia);
    }
  );

  // POST /api/v1/rooms/:roomId/media/listener-token (Opt-in receive-only participant token for Host Talkback)
  router.post(
    "/rooms/:roomId/media/listener-token",
    auth.requireParticipantAuth,
    rateLimiters.listenerTokenLimiter,
    async (req: AuthenticatedRequest, res) => {
      const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
      if (req.auth?.role !== "PARTICIPANT") {
        throw new AppError(403, "FORBIDDEN", "Participant authentication required");
      }
      const listenerMedia = await roomService.issueListenerMediaToken(
        roomId,
        req.auth.participantId
      );
      res.status(200).json(listenerMedia);
    }
  );

  // POST /api/v1/rooms/:roomId/end (Host only, idempotent, fail-closed speaker revoke via ModerationService)
  router.post(
    "/rooms/:roomId/end",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(RoomIdParamSchema, req.params.roomId, "roomId parameter");
      const snapshot = endRoomHandler
        ? await endRoomHandler(roomId)
        : await roomService.endRoom(roomId);
      res.status(200).json({ snapshot });
    }
  );

  return router;
}
