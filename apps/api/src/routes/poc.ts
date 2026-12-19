import crypto from "node:crypto";
import { Router } from "express";
import {
  PocTokenRequestSchema,
  PocTokenResponseSchema,
  type ErrorEnvelope,
  type PocTokenResponse,
} from "@micrelay/contracts";
import type { Logger } from "pino";
import type { ApiEnv } from "../config/env.js";
import {
  MAX_SPEAKER_TOKEN_TTL_SECONDS,
  MediaServiceError,
  speakerIdentity,
  type IMediaService,
} from "../services/media/MediaService.js";

export interface PocRouterOptions {
  env: ApiEnv;
  logger: Logger;
  mediaService?: IMediaService;
}

export function createPocRouter({ env, logger, mediaService }: PocRouterOptions): Router {
  const router = Router();

  router.post("/poc/token", async (req, res) => {
    // Defense-in-depth guard: createApp also skips mounting this router in production.
    if (env.NODE_ENV === "production") {
      res.status(404).json({
        error: {
          code: "NOT_FOUND",
          message: "API route not found",
        },
      });
      return;
    }

    const parsed = PocTokenRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const envelope: ErrorEnvelope = {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid PoC token request payload",
          details: {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        },
      };
      res.status(400).json(envelope);
      return;
    }

    if (!mediaService) {
      const envelope: ErrorEnvelope = {
        error: {
          code: "MEDIA_UNAVAILABLE",
          message: "LiveKit media service is not configured in environment",
        },
      };
      res.status(503).json(envelope);
      return;
    }

    const { role, roomName, identity: requestedIdentity } = parsed.data;

    try {
      const baseIdentity =
        requestedIdentity ??
        (role === "host"
          ? `poc-host-${crypto.randomBytes(3).toString("hex")}`
          : `poc-speaker-${crypto.randomBytes(3).toString("hex")}`);

      const resolvedIdentity =
        role === "speaker" ? speakerIdentity(baseIdentity, crypto.randomUUID()) : baseIdentity;

      const grant =
        role === "host"
          ? await mediaService.createHostReceiveToken(roomName, resolvedIdentity)
          : await mediaService.createSpeakerPublishToken(
              roomName,
              resolvedIdentity,
              MAX_SPEAKER_TOKEN_TTL_SECONDS
            );

      const responseBody: PocTokenResponse = PocTokenResponseSchema.parse({
        ...grant,
        roomName,
        identity: resolvedIdentity,
        role,
      });

      res.status(200).json(responseBody);
    } catch (err) {
      if (err instanceof MediaServiceError) {
        logger.warn(
          {
            code: err.code,
            operation: err.operation,
            status: err.status,
            upstreamCode: err.upstreamCode,
          },
          "PoC media token issuance failed"
        );
        const httpStatus = err.code === "INVALID_ARGUMENT" ? 400 : 503;
        const envelope: ErrorEnvelope = {
          error: {
            code: err.code === "INVALID_ARGUMENT" ? "VALIDATION_ERROR" : "MEDIA_UNAVAILABLE",
            message:
              err.code === "INVALID_ARGUMENT"
                ? "Invalid media token parameters"
                : "Media service unavailable",
          },
        };
        res.status(httpStatus).json(envelope);
        return;
      }

      logger.error({ err }, "Unexpected error issuing PoC token");
      const envelope: ErrorEnvelope = {
        error: {
          code: "MEDIA_UNAVAILABLE",
          message: "Media service unavailable",
        },
      };
      res.status(503).json(envelope);
    }
  });

  return router;
}
