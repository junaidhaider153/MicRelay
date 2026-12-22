import { MEDIA_IDENTITY_PREFIXES } from "@micrelay/contracts";
import express, { Router } from "express";
import type { Logger } from "pino";
import type { PrismaClient } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import {
  MediaServiceError,
  hostMediaIdentity,
  speakerIdentity,
  type IMediaService,
} from "../services/media/MediaService.js";
import type { ModerationService } from "../services/moderationService.js";

export interface WebhooksRouterDeps {
  prisma: PrismaClient;
  mediaService: IMediaService;
  moderationService: ModerationService;
  logger: Logger;
  onListenerLeft?: (roomId: string, participantId: string) => void;
}

/**
 * Optional LiveKit webhook hardening route (`LIVEKIT_WEBHOOKS_ENABLED=true`, TDD §2.3b, T2.6).
 * - MUST be mounted before `express.json()` so `express.raw()` captures the exact signed body bytes.
 * - Returns `200 OK` (idempotent no-op) for unknown or already-ENDED rooms so LiveKit Cloud
 *   never endlessly retries stale webhooks.
 */
export function createWebhooksRouter({
  prisma,
  mediaService,
  moderationService,
  logger,
  onListenerLeft,
}: WebhooksRouterDeps): Router {
  const router = Router();

  router.post(
    "/webhooks/livekit",
    express.raw({
      type: ["application/webhook+json", "application/json"],
      limit: "64kb",
    }),
    async (req, res) => {
      if (!mediaService.verifyWebhook) {
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Webhook verification is not configured");
      }

      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : typeof req.body === "string"
          ? req.body
          : "";

      const authHeader = req.header("authorization") ?? req.header("authorize");

      let verified;
      try {
        verified = await mediaService.verifyWebhook(rawBody, authHeader);
      } catch (err) {
        if (err instanceof MediaServiceError && err.status === 401) {
          throw new AppError(401, "UNAUTHORIZED", "Invalid LiveKit webhook signature");
        }
        throw new AppError(401, "UNAUTHORIZED", "Invalid LiveKit webhook signature");
      }

      if (!verified.roomName) {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      const room = await prisma.room.findUnique({
        where: { livekitRoomName: verified.roomName },
        select: { id: true, status: true, livekitRoomName: true },
      });

      // Idempotent 200 OK for unknown or already-ENDED rooms so LiveKit Cloud does not retry forever.
      if (!room || room.status === "ENDED") {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      const activeSession = await prisma.speakingSession.findFirst({
        where: { roomId: room.id, endedAt: null },
        include: {
          participant: {
            select: { id: true, livekitIdentity: true },
          },
        },
      });

      const activeSpeakerLkId = activeSession
        ? speakerIdentity(activeSession.participant.livekitIdentity, activeSession.id)
        : null;
      const expectedHostLkId = hostMediaIdentity(room.id);
      const participantIdentity = verified.participantIdentity;

      if (verified.event === "track_published") {
        if (activeSession && participantIdentity && participantIdentity === activeSpeakerLkId) {
          await moderationService.ackTrackLive({
            roomId: room.id,
            sessionId: activeSession.id,
          });
        }
      } else if (verified.event === "participant_left") {
        if (activeSession && participantIdentity && participantIdentity === activeSpeakerLkId) {
          await moderationService.endActiveSession({
            roomId: room.id,
            reason: "DISCONNECT",
            actorType: "SYSTEM",
            actorId: null,
          });
        } else if (
          onListenerLeft &&
          participantIdentity?.startsWith(MEDIA_IDENTITY_PREFIXES.LISTENER)
        ) {
          const baseIdentity = participantIdentity.slice(MEDIA_IDENTITY_PREFIXES.LISTENER.length);
          if (baseIdentity.length > 0) {
            const listenerRow = await prisma.participant.findFirst({
              where: { roomId: room.id, livekitIdentity: baseIdentity },
              select: { id: true },
            });
            if (listenerRow) {
              onListenerLeft(room.id, listenerRow.id);
            }
          }
        }
      } else if (verified.event === "participant_joined") {
        let isAuthorizedListener = false;
        if (participantIdentity?.startsWith(MEDIA_IDENTITY_PREFIXES.LISTENER)) {
          const baseIdentity = participantIdentity.slice(MEDIA_IDENTITY_PREFIXES.LISTENER.length);
          if (baseIdentity.length > 0) {
            const listenerRow = await prisma.participant.findFirst({
              where: {
                roomId: room.id,
                livekitIdentity: baseIdentity,
                connectionState: { notIn: ["REMOVED", "BANNED"] },
              },
              select: { id: true },
            });
            isAuthorizedListener = Boolean(listenerRow);
          }
        }

        if (
          participantIdentity &&
          participantIdentity !== expectedHostLkId &&
          participantIdentity !== activeSpeakerLkId &&
          !isAuthorizedListener
        ) {
          logger.warn(
            { roomId: room.id, participantIdentity },
            "Unauthorized LiveKit participant joined room; removing immediately"
          );
          await mediaService
            .removeParticipant(room.livekitRoomName, participantIdentity, { revokeToken: true })
            .catch((err: unknown) => {
              logger.warn(
                { roomId: room.id, participantIdentity, err },
                "Failed to remove unauthorized LiveKit participant from webhook"
              );
            });
        }
      }

      res.status(200).json({ ok: true });
    }
  );

  return router;
}
