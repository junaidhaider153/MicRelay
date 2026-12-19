import {
  CreateRequestBodySchema,
  ModerationActionBodySchema,
  type CreateRequestBody,
} from "@micrelay/contracts";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { AuthenticatedRequest, createAuthMiddleware } from "../middleware/auth.js";
import type { AppRateLimiters } from "../middleware/rateLimit.js";
import type { QueueService } from "../services/queueService.js";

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

interface ParsedCreateRequest extends AuthenticatedRequest {
  parsedCreateRequest?: CreateRequestBody;
}

export interface QueueRouterDeps {
  queueService: QueueService;
  auth: ReturnType<typeof createAuthMiddleware>;
  rateLimiters: AppRateLimiters;
}

export function createQueueRouter({ queueService, auth, rateLimiters }: QueueRouterDeps): Router {
  const router = Router();

  const validateCreateRequestBody = (
    req: ParsedCreateRequest,
    _res: Response,
    next: NextFunction
  ) => {
    req.parsedCreateRequest = parseOrThrow(
      CreateRequestBodySchema,
      req.body,
      "create request payload"
    );
    next();
  };

  const dispatchPerTypeLimiter = (req: Request, res: Response, next: NextFunction) => {
    const parsed = (req as ParsedCreateRequest).parsedCreateRequest;
    if (!parsed) {
      next();
      return;
    }
    if (parsed.requestType === "VOICE") {
      void rateLimiters.raiseHandLimiter(req, res, next);
      return;
    }
    void rateLimiters.textQuestionLimiter(req, res, next);
  };

  // POST /api/v1/rooms/:roomId/requests (Participant — VOICE hand-raise or TEXT question)
  router.post(
    "/rooms/:roomId/requests",
    auth.requireParticipantAuth,
    validateCreateRequestBody,
    dispatchPerTypeLimiter,
    async (req: ParsedCreateRequest, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const body =
        req.parsedCreateRequest ??
        parseOrThrow(CreateRequestBodySchema, req.body, "create request payload");

      if (req.auth?.role !== "PARTICIPANT") {
        throw new AppError(403, "FORBIDDEN", "Participant authentication required");
      }

      const result = await queueService.createRequest({
        roomId,
        participantId: req.auth.participantId,
        idempotencyKey: body.idempotencyKey,
        requestType: body.requestType,
        textBody: body.textBody,
      });

      res.status(result.created ? 201 : 200).json({
        request: result.request,
        snapshot: result.snapshot,
      });
    }
  );

  // DELETE /api/v1/rooms/:roomId/requests/:requestId (Participant cancels own QUEUED request)
  router.delete(
    "/rooms/:roomId/requests/:requestId",
    auth.requireParticipantAuth,
    async (req: AuthenticatedRequest, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const requestId = parseOrThrow(UuidParamSchema, req.params.requestId, "requestId parameter");

      if (req.auth?.role !== "PARTICIPANT") {
        throw new AppError(403, "FORBIDDEN", "Participant authentication required");
      }

      const snapshot = await queueService.cancelRequest({
        roomId,
        participantId: req.auth.participantId,
        requestId,
      });

      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/requests/:requestId/reject (Host only)
  router.post(
    "/rooms/:roomId/requests/:requestId/reject",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const requestId = parseOrThrow(UuidParamSchema, req.params.requestId, "requestId parameter");
      const body = parseOrThrow(ModerationActionBodySchema, req.body, "reject request payload");

      const snapshot = await queueService.rejectRequest({
        roomId,
        requestId,
        idempotencyKey: body.idempotencyKey,
        reason: body.reason,
      });

      res.status(200).json({ snapshot });
    }
  );

  // POST /api/v1/rooms/:roomId/requests/:requestId/complete (Host only, TEXT questions)
  router.post(
    "/rooms/:roomId/requests/:requestId/complete",
    auth.requireHostAuth,
    rateLimiters.hostModerationLimiter,
    async (req, res) => {
      const roomId = parseOrThrow(UuidParamSchema, req.params.roomId, "roomId parameter");
      const requestId = parseOrThrow(UuidParamSchema, req.params.requestId, "requestId parameter");
      const body = parseOrThrow(ModerationActionBodySchema, req.body, "complete request payload");

      const snapshot = await queueService.completeTextRequest({
        roomId,
        requestId,
        idempotencyKey: body.idempotencyKey,
      });

      res.status(200).json({ snapshot });
    }
  );

  return router;
}
