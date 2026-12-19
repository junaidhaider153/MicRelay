import {
  AckLiveBodySchema,
  ModerationActionBodySchema,
  RemoveParticipantBodySchema,
  SpeakerActionBodySchema,
} from "@micrelay/contracts";
import { Router } from "express";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { AuthenticatedRequest, createAuthMiddleware } from "../middleware/auth.js";
import type { AppRateLimiters } from "../middleware/rateLimit.js";
import type { ModerationService } from "../services/moderationService.js";

const UuidParamSchema = z.string().uuid();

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

export interface ModerationRouterDeps {
  moderationService: ModerationService;
  auth: ReturnType<typeof createAuthMiddleware>;
  rateLimiters: AppRateLimiters;
}

export function createModerationRouter({
  moderationService,
  auth,
  rateLimiters,
}: ModerationRouterDeps): Router {
  const router = Router();

  // POST /api/v1/rooms/:roomId/requests/:requestId/approve (Host only — atomic single-speaker mutex)
  router.post(
    "/rooms/:roomId/requests/:requestId/approve",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const requestId = parseOrThrow(UuidParamSchema, req.params.requestId, "requestId parameter");
      const body = parseOrThrow(ModerationActionBodySchema, req.body, "approve request payload");

      const result = await moderationService.approveRequest({
        roomId,
        requestId,
        idempotencyKey: body.idempotencyKey,
      });

      // SECURITY INVARIANT: Never return livekitToken in the host HTTP response.
      // Speaker credentials travel EXCLUSIVELY via private socket `speaker:grant`.
      res.status(200).json(result);
    }
  );

  // POST /api/v1/rooms/:roomId/speaker/cut (Host only — fail-closed emergency cut)
  router.post(
    "/rooms/:roomId/speaker/cut",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const body = parseOrThrow(SpeakerActionBodySchema, req.body, "cut speaker payload");

      const snapshot = await moderationService.cutActiveSpeaker({
        roomId,
        idempotencyKey: body.idempotencyKey,
      });

      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/speaker/finish (Active speaker ends own turn)
  router.post(
    "/rooms/:roomId/speaker/finish",
    auth.requireParticipantAuth,
    async (req: AuthenticatedRequest, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const body = parseOrThrow(SpeakerActionBodySchema, req.body, "finish speaking payload");

      if (req.auth?.role !== "PARTICIPANT") {
        throw new AppError(403, "FORBIDDEN", "Participant authentication required");
      }

      const snapshot = await moderationService.finishSpeaking({
        roomId,
        participantId: req.auth.participantId,
        idempotencyKey: body.idempotencyKey,
      });

      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/speaker/ack-live (Host only — primary "mic armed" confirmation, ADR-024)
  router.post(
    "/rooms/:roomId/speaker/ack-live",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const body = parseOrThrow(AckLiveBodySchema, req.body, "ack-live payload");

      const snapshot = await moderationService.ackTrackLive({
        roomId,
        sessionId: body.sessionId,
      });

      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/participants/:participantId/remove (Host only — kick or ban)
  router.post(
    "/rooms/:roomId/participants/:participantId/remove",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const participantId = parseOrThrow(
        UuidParamSchema,
        req.params.participantId,
        "participantId parameter"
      );
      const body = parseOrThrow(
        RemoveParticipantBodySchema,
        req.body,
        "remove participant payload"
      );

      const snapshot = await moderationService.removeParticipant({
        roomId,
        participantId,
        idempotencyKey: body.idempotencyKey,
        ban: body.ban,
      });

      res.status(200).json({ snapshot });
    }
  );

  return router;
}
