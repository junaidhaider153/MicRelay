import type { ErrorEnvelope } from "@micrelay/contracts";
import type { RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import type { RoomPolicy } from "../config/policy.js";
import type { AuthenticatedRequest } from "./auth.js";

export interface AppRateLimiters {
  codeLookupLimiter: RequestHandler;
  joinRoomLimiter: RequestHandler;
  hostModerationLimiter: RequestHandler;
  raiseHandLimiter: RequestHandler;
  textQuestionLimiter: RequestHandler;
  listenerTokenLimiter: RequestHandler;
}

function sendRateLimited(_req: unknown, res: { status: (code: number) => { json: (body: ErrorEnvelope) => void } }): void {
  const envelope: ErrorEnvelope = {
    error: {
      code: "RATE_LIMITED",
      message: "Too many requests; please try again shortly",
    },
  };
  res.status(429).json(envelope);
}

/**
 * Instantiates fresh per-app rate limiters (never module-level singletons so test suites
 * never share counter state). Host moderation is keyed on verified `req.auth.roomId` rather
 * than `req.ip` so hosts behind shared campus NATs do not throttle each other.
 */
export function createRateLimiters(policy: RoomPolicy): AppRateLimiters {
  const windowMs = 60_000;

  const codeLookupLimiter = rateLimit({
    windowMs,
    limit: policy.rate_limits.code_lookup_per_ip_per_minute,
    skipSuccessfulRequests: true,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: sendRateLimited,
  });

  const joinRoomLimiter = rateLimit({
    windowMs,
    limit: policy.rate_limits.join_per_ip_per_minute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: sendRateLimited,
  });

  const hostModerationLimiter = rateLimit({
    windowMs,
    limit: policy.rate_limits.moderation_actions_per_host_per_minute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => {
      const authReq = req as AuthenticatedRequest;
      return authReq.auth?.roomId ? `host:${authReq.auth.roomId}` : `host:unknown`;
    },
    validate: {
      keyGeneratorIpFallback: false,
    },
    handler: sendRateLimited,
  });

  const participantKeyGenerator = (req: unknown): string => {
    const authReq = req as AuthenticatedRequest;
    const participantId =
      authReq.auth?.role === "PARTICIPANT" ? authReq.auth.participantId : "unknown";
    return `participant:${participantId}`;
  };

  // Per-requestType limiters: skip non-matching requestType so VOICE and TEXT never cross-burn quotas.
  const raiseHandLimiter = rateLimit({
    windowMs,
    limit: policy.rate_limits.raise_hand_per_participant_per_minute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: participantKeyGenerator,
    skip: (req) => {
      const body = req.body as { requestType?: unknown } | undefined;
      return body?.requestType !== "VOICE";
    },
    validate: {
      keyGeneratorIpFallback: false,
    },
    handler: sendRateLimited,
  });

  const textQuestionLimiter = rateLimit({
    windowMs,
    limit: policy.rate_limits.text_question_per_participant_per_minute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: participantKeyGenerator,
    skip: (req) => {
      const body = req.body as { requestType?: unknown } | undefined;
      return body?.requestType !== "TEXT";
    },
    validate: {
      keyGeneratorIpFallback: false,
    },
    handler: sendRateLimited,
  });

  const listenerTokenLimiter = rateLimit({
    windowMs,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: participantKeyGenerator,
    validate: {
      keyGeneratorIpFallback: false,
    },
    handler: sendRateLimited,
  });

  return {
    codeLookupLimiter,
    joinRoomLimiter,
    hostModerationLimiter,
    raiseHandLimiter,
    textQuestionLimiter,
    listenerTokenLimiter,
  };
}
