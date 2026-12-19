import { TOKEN_AUDIENCES } from "@micrelay/contracts";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { PrismaClient } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import type { AuthService, TokenAudience, VerifiedActor } from "../services/authService.js";

export interface AuthenticatedRequest extends Request {
  auth?: VerifiedActor;
}

function extractBearerToken(req: Request): string {
  const header = req.header("authorization");
  if (!header) {
    throw new AppError(401, "UNAUTHORIZED", "Missing Authorization Bearer token");
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid Authorization header format");
  }
  return match[1];
}

export interface AuthMiddlewareFactoryDeps {
  authService: AuthService;
  prisma: PrismaClient;
}

export function createAuthMiddleware({ authService, prisma }: AuthMiddlewareFactoryDeps) {
  function requireRole(allowedAudiences: readonly TokenAudience[]): RequestHandler {
    return async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      const token = extractBearerToken(req);
      const actor = await authService.verifyToken(token, allowedAudiences);

      const routeRoomId = typeof req.params.roomId === "string" ? req.params.roomId : undefined;
      if (routeRoomId && actor.roomId !== routeRoomId) {
        throw new AppError(403, "FORBIDDEN", "Token is not valid for this room");
      }

      if (actor.role === "PARTICIPANT") {
        const participant = await prisma.participant.findUnique({
          where: { id: actor.participantId },
          select: { roomId: true, connectionState: true },
        });
        if (!participant || participant.roomId !== actor.roomId) {
          throw new AppError(401, "UNAUTHORIZED", "Participant session not found");
        }
        if (
          participant.connectionState === "REMOVED" ||
          participant.connectionState === "BANNED"
        ) {
          throw new AppError(403, "PARTICIPANT_REMOVED", "Participant has been removed from this room");
        }
      }

      req.auth = actor;
      next();
    };
  }

  return {
    requireHostAuth: requireRole([TOKEN_AUDIENCES.HOST]),
    requireSnapshotAuth: requireRole([
      TOKEN_AUDIENCES.HOST,
      TOKEN_AUDIENCES.PROJECTOR,
      TOKEN_AUDIENCES.PARTICIPANT,
    ]),
    requireParticipantAuth: requireRole([TOKEN_AUDIENCES.PARTICIPANT]),
  };
}
