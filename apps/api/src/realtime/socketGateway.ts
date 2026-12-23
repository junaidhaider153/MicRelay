import crypto from "node:crypto";
import type { Server as HttpServer } from "node:http";
import {
  AudioLevelPayloadSchema,
  ClientToServerEvents,
  ControlErrorPayloadSchema,
  ModerationCutPayloadSchema,
  ParticipantJoinedPayloadSchema,
  ParticipantLeftPayloadSchema,
  QueueCancelPayloadSchema,
  QueuePositionPayloadSchema,
  QueueRaiseHandPayloadSchema,
  QueueSubmitTextPayloadSchema,
  QueueUpdatedPayloadSchema,
  RoomEndedPayloadSchema,
  RoomJoinPayloadSchema,
  RoomLockedPayloadSchema,
  RoomSnapshotEventSchema,
  ServerToClientEvents,
  SocketAuthSchema,
  SpeakerApprovedPrivatePayloadSchema,
  SpeakerApprovedPublicPayloadSchema,
  SpeakerEndedPayloadSchema,
  SpeakerStartedPayloadSchema,
  SpotlightUpdatedPayloadSchema,
  TOKEN_AUDIENCES,
  type ClientToServerEventMap,
  type ErrorCode,
  type QueueItem,
  type RoomSnapshot,
  type ServerToClientEventMap,
  type SessionEndReason,
} from "@micrelay/contracts";
import type { Logger } from "pino";
import { Server, type Socket } from "socket.io";
import type { RoomPolicy } from "../config/policy.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import type { AuthService, VerifiedActor } from "../services/authService.js";
import { TokenBucket } from "./tokenBucket.js";

/** Control-plane JSON only (16 KiB cap blocks binary/audio frames over Socket.IO). */
export const SOCKET_MAX_HTTP_BUFFER_SIZE = 16 * 1024;
/** Short per-room coalescing window to group rapid queue bursts without hurting perceived latency (MR-08). */
export const DEFAULT_QUEUE_BROADCAST_COALESCE_MS = 50;

interface PendingQueueBroadcast {
  roomStateVersion: number;
  queue: QueueItem[];
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Computes a deterministic digest for an attendee's own queue view ONLY (`voiceRank` + own items).
 * Intentionally excludes `totalVoiceQueued` so attendees near the front are NOT flooded whenever
 * new attendees join behind them (MR-08).
 */
function computeAttendeeQueueDigest(voiceRank: number, myRequests: readonly QueueItem[]): string {
  if (voiceRank === 0 && myRequests.length === 0) {
    return "0:";
  }
  const itemsSig = myRequests
    .map((item) => `${item.id}:${item.status}:${item.connectionState}:${item.sequenceNo}`)
    .join("|");
  return `${voiceRank}:${itemsSig}`;
}

interface HandshakeError extends Error {
  data: { code: ErrorCode };
}

function createHandshakeError(code: ErrorCode): HandshakeError {
  const err = new Error(code) as HandshakeError;
  err.data = { code };
  return err;
}

export function roomChannel(roomId: string): string {
  return `room:${roomId}`;
}

export function participantChannel(participantId: string): string {
  return `participant:${participantId}`;
}

export function hostChannel(roomId: string): string {
  return `host:${roomId}`;
}

export function projectorChannel(roomId: string): string {
  return `projector:${roomId}`;
}

interface SocketData {
  actor: VerifiedActor;
}

type TypedServer = Server<
  ClientToServerEventMap,
  ServerToClientEventMap,
  Record<string, never>,
  SocketData
>;

type TypedSocket = Socket<
  ClientToServerEventMap,
  ServerToClientEventMap,
  Record<string, never>,
  SocketData
>;

interface GraceTimerEntry {
  roomId: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface RoomBroadcaster {
  emitRoomLocked(roomId: string, roomStateVersion: number, locked: boolean): void;
  emitSpotlightUpdated(
    roomId: string,
    roomStateVersion: number,
    spotlightQuestion: QueueItem | null
  ): void;
  emitRoomEnded(roomId: string, roomStateVersion: number): void;
  emitQueueUpdated(roomId: string, roomStateVersion: number, queue: QueueItem[]): void;
  emitSpeakerApproved(params: {
    roomId: string;
    roomStateVersion: number;
    sessionId: string;
    participantId: string;
    displayName: string;
    seatLabel: string | null;
    maxSlotSeconds: number;
    armDeadlineAt: string;
    livekitToken: string;
    livekitUrl: string;
    tokenExpiresAt: string;
  }): void;
  emitSpeakerStarted(params: {
    roomId: string;
    roomStateVersion: number;
    sessionId: string;
    participantId: string;
    trackLiveAt: string;
    slotDeadlineAt: string;
  }): void;
  emitSpeakerEnded(params: {
    roomId: string;
    roomStateVersion: number;
    sessionId: string;
    participantId: string;
    endReason: SessionEndReason;
  }): void;
  emitHostError(roomId: string, code: ErrorCode, message: string): void;
  emitParticipantLeft(
    roomId: string,
    roomStateVersion: number,
    participantId: string,
    participantCount: number
  ): void;
  disconnectParticipant(participantId: string): void;
}

export interface SocketModerationHandlers {
  onCut: (params: { roomId: string; idempotencyKey: string }) => Promise<unknown>;
}

export interface SocketQueueHandlers {
  onRaiseHand: (params: {
    roomId: string;
    participantId: string;
    idempotencyKey: string;
  }) => Promise<unknown>;
  onSubmitText: (params: {
    roomId: string;
    participantId: string;
    idempotencyKey: string;
    textBody: string;
  }) => Promise<unknown>;
  onCancel: (params: {
    roomId: string;
    participantId: string;
    requestId: string;
  }) => Promise<unknown>;
}

export interface SocketGatewayDeps {
  httpServer: HttpServer;
  prisma: PrismaClient;
  authService: AuthService;
  policy: RoomPolicy;
  logger: Logger;
  getSnapshot: (roomId: string) => Promise<RoomSnapshot>;
  queueHandlers?: SocketQueueHandlers;
  moderationHandlers?: SocketModerationHandlers;
  disconnectGraceMsOverride?: number;
  queueBroadcastCoalesceMsOverride?: number;
}

export class SocketGateway implements RoomBroadcaster {
  private readonly io: TypedServer;
  private readonly prisma: PrismaClient;
  private readonly authService: AuthService;
  private readonly policy: RoomPolicy;
  private readonly logger: Logger;
  private readonly getSnapshot: (roomId: string) => Promise<RoomSnapshot>;
  private readonly queueHandlers?: SocketQueueHandlers;
  private readonly moderationHandlers?: SocketModerationHandlers;
  private readonly disconnectGraceMs: number;
  private readonly queueBroadcastCoalesceMs: number;

  private readonly activeParticipantSockets = new Map<string, Set<string>>();
  private readonly activeRoomParticipants = new Map<string, Set<string>>();
  private readonly disconnectGraceTimers = new Map<string, GraceTimerEntry>();
  private readonly forceDisconnectedCounts = new Map<string, number>();
  private readonly endedRooms = new Set<string>();
  private readonly pendingQueueBroadcasts = new Map<string, PendingQueueBroadcast>();
  private readonly lastAttendeeQueueDigests = new Map<string, Map<string, string>>();
  private readonly lastProjectorVoiceCount = new Map<string, number>();
  private readonly inFlightOps = new Set<Promise<unknown>>();
  private closed = false;

  constructor(deps: SocketGatewayDeps) {
    this.prisma = deps.prisma;
    this.authService = deps.authService;
    this.policy = deps.policy;
    this.logger = deps.logger;
    this.getSnapshot = deps.getSnapshot;
    this.queueHandlers = deps.queueHandlers;
    this.moderationHandlers = deps.moderationHandlers;
    this.disconnectGraceMs =
      deps.disconnectGraceMsOverride ?? deps.policy.reconnect.disconnect_grace_seconds * 1000;
    this.queueBroadcastCoalesceMs =
      deps.queueBroadcastCoalesceMsOverride ?? DEFAULT_QUEUE_BROADCAST_COALESCE_MS;

    this.io = new Server(deps.httpServer, {
      maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_SIZE,
      transports: ["websocket", "polling"],
    });

    this.registerAuthMiddleware();
    this.registerConnectionHandlers();
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.inFlightOps.add(promise);
    void promise.finally(() => {
      this.inFlightOps.delete(promise);
    });
    return promise;
  }

  private createMeta(roomId: string, roomStateVersion: number) {
    return {
      eventId: crypto.randomUUID(),
      roomId,
      roomStateVersion,
      serverTimestamp: new Date().toISOString(),
    };
  }

  private emitControlError(
    socket: TypedSocket,
    code: ErrorCode,
    message: string,
    idempotencyKey?: string
  ): void {
    const payload = ControlErrorPayloadSchema.parse({
      code,
      message,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    socket.emit(ServerToClientEvents.ERROR, payload);
  }

  private registerAuthMiddleware(): void {
    this.io.use((socket, next) => {
      if (this.closed) {
        next(createHandshakeError("UNAUTHORIZED"));
        return;
      }
      void this.trackOp(
        (async () => {
          try {
            const parsedAuth = SocketAuthSchema.safeParse(socket.handshake.auth);
            if (!parsedAuth.success) {
              next(createHandshakeError("UNAUTHORIZED"));
              return;
            }

            const { token, roomId } = parsedAuth.data;
            const actor = await this.authService.verifyToken(token, [
              TOKEN_AUDIENCES.HOST,
              TOKEN_AUDIENCES.PROJECTOR,
              TOKEN_AUDIENCES.PARTICIPANT,
            ]);

            if (actor.roomId !== roomId) {
              next(createHandshakeError("FORBIDDEN"));
              return;
            }

            if (this.closed) {
              next(createHandshakeError("UNAUTHORIZED"));
              return;
            }

            const room = await this.prisma.room.findUnique({
              where: { id: roomId },
              select: { id: true, status: true, expiresAt: true },
            });
            if (!room) {
              next(createHandshakeError("ROOM_NOT_FOUND"));
              return;
            }
            if (room.status === "ENDED" || room.expiresAt.getTime() <= Date.now()) {
              next(createHandshakeError("ROOM_ENDED"));
              return;
            }

            if (actor.role === "PARTICIPANT") {
              const participant = await this.prisma.participant.findUnique({
                where: { id: actor.participantId },
                select: { roomId: true, connectionState: true },
              });
              if (!participant || participant.roomId !== roomId) {
                next(createHandshakeError("UNAUTHORIZED"));
                return;
              }
              if (
                participant.connectionState === "REMOVED" ||
                participant.connectionState === "BANNED"
              ) {
                next(createHandshakeError("PARTICIPANT_REMOVED"));
                return;
              }
            }

            socket.data.actor = actor;
            next();
          } catch (err) {
            if (err instanceof AppError) {
              next(createHandshakeError(err.code));
              return;
            }
            this.logger.warn({ err }, "Socket handshake authentication error");
            next(createHandshakeError("UNAUTHORIZED"));
          }
        })()
      );
    });
  }

  private registerConnectionHandlers(): void {
    this.io.on("connection", (socket) => {
      const actor = socket.data.actor;
      if (!actor) {
        socket.disconnect(true);
        return;
      }

      const queueBucket = new TokenBucket({
        capacity: this.policy.rate_limits.socket_queue_events_per_10s,
        refillIntervalMs: 10_000,
      });
      const cutBucket = new TokenBucket({
        capacity: this.policy.rate_limits.socket_cut_events_per_10s,
        refillIntervalMs: 10_000,
      });
      const levelBucket = new TokenBucket({
        capacity: this.policy.rate_limits.socket_level_events_per_second,
        refillIntervalMs: 1_000,
      });

      void socket.join(roomChannel(actor.roomId));
      if (actor.role === "PARTICIPANT") {
        void socket.join(participantChannel(actor.participantId));
      } else if (actor.role === "HOST") {
        void socket.join(hostChannel(actor.roomId));
      } else if (actor.role === "PROJECTOR") {
        void socket.join(projectorChannel(actor.roomId));
      }

      // Track participant presence & cancel any pending disconnect grace timer.
      let shouldBroadcastJoined = false;
      if (actor.role === "PARTICIPANT") {
        const hadGraceTimer = this.cancelParticipantGraceTimer(actor.participantId);
        let sockets = this.activeParticipantSockets.get(actor.participantId);
        const hadActiveSocket = Boolean(sockets && sockets.size > 0);
        if (!sockets) {
          sockets = new Set<string>();
          this.activeParticipantSockets.set(actor.participantId, sockets);
        }
        sockets.add(socket.id);
        let roomParticipants = this.activeRoomParticipants.get(actor.roomId);
        if (!roomParticipants) {
          roomParticipants = new Set<string>();
          this.activeRoomParticipants.set(actor.roomId, roomParticipants);
        }
        roomParticipants.add(actor.participantId);
        shouldBroadcastJoined = !hadActiveSocket && !hadGraceTimer;
      }

      // Send authoritative initial snapshot (and participant:joined / queue refresh if newly connected).
      void this.trackOp(
        (async () => {
          try {
            if (this.closed) return;
            let transitionedFromDisconnected = false;
            if (actor.role === "PARTICIPANT") {
              const now = new Date();
              const existingParticipant = await this.prisma.participant.findUnique({
                where: { id: actor.participantId },
                select: { connectionState: true },
              });
              transitionedFromDisconnected =
                existingParticipant?.connectionState === "DISCONNECTED";

              await this.prisma.participant.updateMany({
                where: {
                  id: actor.participantId,
                  roomId: actor.roomId,
                  connectionState: { in: ["CONNECTED", "DISCONNECTED"] },
                },
                data: {
                  connectionState: "CONNECTED",
                  lastSeenAt: now,
                },
              });
            }

            if (this.closed) return;
            const snapshot = await this.getSnapshot(actor.roomId);
            const snapshotEvent = RoomSnapshotEventSchema.parse({
              ...this.createMeta(actor.roomId, snapshot.version),
              snapshot,
            });
            socket.emit(ServerToClientEvents.ROOM_SNAPSHOT, snapshotEvent);

            // Seed per-role queue change-detection caches from the authoritative initial snapshot.
            if (actor.role === "PARTICIPANT") {
              this.seedAttendeeQueueDigest(actor.roomId, actor.participantId, snapshot.queue);
            } else if (actor.role === "PROJECTOR") {
              const voiceQueued = snapshot.queue.filter(
                (q) => q.requestType === "VOICE" && q.status === "QUEUED"
              ).length;
              this.lastProjectorVoiceCount.set(actor.roomId, voiceQueued);
            }

            if (!this.closed && actor.role === "PARTICIPANT") {
              if (shouldBroadcastJoined || transitionedFromDisconnected) {
                await this.broadcastParticipantJoined(actor.roomId, actor.participantId);
              }
              if (
                transitionedFromDisconnected &&
                snapshot.queue.some((q) => q.participantId === actor.participantId)
              ) {
                this.emitQueueUpdated(actor.roomId, snapshot.version, snapshot.queue);
              }
            }
          } catch (err) {
            if (!this.closed) {
              this.logger.error({ err, roomId: actor.roomId }, "Error initializing socket connection");
              this.emitControlError(socket, "INTERNAL_ERROR", "Failed to initialize room session");
            }
          }
        })()
      );

      const handleSnapshotRequest = (rawPayload: unknown) => {
        if (this.closed) return;
        void this.trackOp(
          (async () => {
            try {
              if (this.closed) return;
              if (!queueBucket.tryConsume()) {
                this.emitControlError(socket, "RATE_LIMITED", "Too many socket requests");
                return;
              }
              const parsed = RoomJoinPayloadSchema.safeParse(rawPayload);
              if (!parsed.success) {
                this.emitControlError(socket, "VALIDATION_ERROR", "Invalid room payload");
                return;
              }
              if (parsed.data.roomId !== actor.roomId) {
                this.emitControlError(socket, "FORBIDDEN", "Cannot request snapshot for another room");
                return;
              }
              await this.sendSnapshotToSocket(socket, actor.roomId);
            } catch (err) {
              if (!this.closed) {
                this.logger.error({ err, roomId: actor.roomId }, "Error handling snapshot request");
                this.emitControlError(socket, "INTERNAL_ERROR", "Failed to fetch room snapshot");
              }
            }
          })()
        );
      };

      socket.on(ClientToServerEvents.ROOM_JOIN, handleSnapshotRequest);
      socket.on(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, handleSnapshotRequest);

      // Participant queue events (raise-hand, submit-text, cancel)
      socket.on(ClientToServerEvents.QUEUE_RAISE_HAND, (rawPayload: unknown) => {
        if (this.closed) return;
        void this.trackOp(
          (async () => {
            let idempotencyKey: string | undefined;
            try {
              if (this.closed) return;
              if (!this.queueHandlers) {
                this.emitControlError(socket, "INTERNAL_ERROR", "Queue service is unavailable");
                return;
              }
              if (actor.role !== "PARTICIPANT") {
                this.emitControlError(socket, "FORBIDDEN", "Only participants may raise a hand");
                return;
              }
              if (!queueBucket.tryConsume()) {
                this.emitControlError(socket, "RATE_LIMITED", "Too many queue requests");
                return;
              }
              const parsed = QueueRaiseHandPayloadSchema.safeParse(rawPayload);
              if (!parsed.success) {
                this.emitControlError(socket, "VALIDATION_ERROR", "Invalid raise-hand payload");
                return;
              }
              idempotencyKey = parsed.data.idempotencyKey;
              await this.queueHandlers.onRaiseHand({
                roomId: actor.roomId,
                participantId: actor.participantId,
                idempotencyKey,
              });
            } catch (err) {
              if (err instanceof AppError) {
                this.emitControlError(socket, err.code, err.message, idempotencyKey);
                return;
              }
              if (!this.closed) {
                this.logger.error({ err, roomId: actor.roomId }, "Error handling queue:raise-hand");
                this.emitControlError(socket, "INTERNAL_ERROR", "Failed to raise hand", idempotencyKey);
              }
            }
          })()
        );
      });

      socket.on(ClientToServerEvents.QUEUE_SUBMIT_TEXT, (rawPayload: unknown) => {
        if (this.closed) return;
        void this.trackOp(
          (async () => {
            let idempotencyKey: string | undefined;
            try {
              if (this.closed) return;
              if (!this.queueHandlers) {
                this.emitControlError(socket, "INTERNAL_ERROR", "Queue service is unavailable");
                return;
              }
              if (actor.role !== "PARTICIPANT") {
                this.emitControlError(socket, "FORBIDDEN", "Only participants may submit questions");
                return;
              }
              if (!queueBucket.tryConsume()) {
                this.emitControlError(socket, "RATE_LIMITED", "Too many queue requests");
                return;
              }
              const parsed = QueueSubmitTextPayloadSchema.safeParse(rawPayload);
              if (!parsed.success) {
                this.emitControlError(socket, "VALIDATION_ERROR", "Invalid text question payload");
                return;
              }
              idempotencyKey = parsed.data.idempotencyKey;
              await this.queueHandlers.onSubmitText({
                roomId: actor.roomId,
                participantId: actor.participantId,
                idempotencyKey,
                textBody: parsed.data.textBody,
              });
            } catch (err) {
              if (err instanceof AppError) {
                this.emitControlError(socket, err.code, err.message, idempotencyKey);
                return;
              }
              if (!this.closed) {
                this.logger.error({ err, roomId: actor.roomId }, "Error handling queue:submit-text");
                this.emitControlError(
                  socket,
                  "INTERNAL_ERROR",
                  "Failed to submit text question",
                  idempotencyKey
                );
              }
            }
          })()
        );
      });

      socket.on(ClientToServerEvents.QUEUE_CANCEL, (rawPayload: unknown) => {
        if (this.closed) return;
        void this.trackOp(
          (async () => {
            try {
              if (this.closed) return;
              if (!this.queueHandlers) {
                this.emitControlError(socket, "INTERNAL_ERROR", "Queue service is unavailable");
                return;
              }
              if (actor.role !== "PARTICIPANT") {
                this.emitControlError(socket, "FORBIDDEN", "Only participants may cancel requests");
                return;
              }
              if (!queueBucket.tryConsume()) {
                this.emitControlError(socket, "RATE_LIMITED", "Too many queue requests");
                return;
              }
              const parsed = QueueCancelPayloadSchema.safeParse(rawPayload);
              if (!parsed.success) {
                this.emitControlError(socket, "VALIDATION_ERROR", "Invalid cancel payload");
                return;
              }
              await this.queueHandlers.onCancel({
                roomId: actor.roomId,
                participantId: actor.participantId,
                requestId: parsed.data.requestId,
              });
            } catch (err) {
              if (err instanceof AppError) {
                this.emitControlError(socket, err.code, err.message);
                return;
              }
              if (!this.closed) {
                this.logger.error({ err, roomId: actor.roomId }, "Error handling queue:cancel");
                this.emitControlError(socket, "INTERNAL_ERROR", "Failed to cancel request");
              }
            }
          })()
        );
      });

      // Host emergency cut over control socket (HOST only, cutBucket 10/10s)
      socket.on(ClientToServerEvents.MODERATION_CUT, (rawPayload: unknown) => {
        if (this.closed) return;
        void this.trackOp(
          (async () => {
            let idempotencyKey: string | undefined;
            try {
              if (this.closed) return;
              if (!this.moderationHandlers) {
                this.emitControlError(socket, "INTERNAL_ERROR", "Moderation service is unavailable");
                return;
              }
              if (actor.role !== "HOST") {
                this.emitControlError(socket, "FORBIDDEN", "Only hosts may cut the active speaker");
                return;
              }
              if (!cutBucket.tryConsume()) {
                this.emitControlError(socket, "RATE_LIMITED", "Too many cut requests");
                return;
              }
              const parsed = ModerationCutPayloadSchema.safeParse(rawPayload);
              if (!parsed.success) {
                this.emitControlError(socket, "VALIDATION_ERROR", "Invalid cut payload");
                return;
              }
              idempotencyKey = parsed.data.idempotencyKey;
              await this.moderationHandlers.onCut({
                roomId: actor.roomId,
                idempotencyKey,
              });
            } catch (err) {
              if (err instanceof AppError) {
                this.emitControlError(socket, err.code, err.message, idempotencyKey);
                return;
              }
              if (!this.closed) {
                this.logger.error({ err, roomId: actor.roomId }, "Error handling moderation:cut");
                this.emitControlError(
                  socket,
                  "INTERNAL_ERROR",
                  "Failed to cut active speaker",
                  idempotencyKey
                );
              }
            }
          })()
        );
      });

      // P1 optional: numeric audio meter relay (0..1 only, host -> projector sockets only)
      socket.on(ClientToServerEvents.HOST_LEVEL, (rawPayload: unknown) => {
        try {
          if (actor.role !== "HOST") {
            this.emitControlError(socket, "FORBIDDEN", "Only host sockets may emit audio levels");
            return;
          }
          if (!levelBucket.tryConsume()) {
            return; // Silently drop excess high-frequency meter ticks
          }
          const parsed = AudioLevelPayloadSchema.safeParse(rawPayload);
          if (!parsed.success) {
            this.emitControlError(socket, "VALIDATION_ERROR", "Invalid audio level payload");
            return;
          }
          this.io
            .to(projectorChannel(actor.roomId))
            .emit(ServerToClientEvents.AUDIO_LEVEL, parsed.data);
        } catch (err) {
          this.logger.warn({ err, roomId: actor.roomId }, "Error relaying host audio level");
        }
      });

      socket.on("disconnect", () => {
        if (actor.role !== "PARTICIPANT") {
          return;
        }

        const sockets = this.activeParticipantSockets.get(actor.participantId);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) {
            // Delete empty Set entry immediately to prevent unbounded Map growth.
            this.activeParticipantSockets.delete(actor.participantId);
            const roomParticipants = this.activeRoomParticipants.get(actor.roomId);
            if (roomParticipants) {
              roomParticipants.delete(actor.participantId);
              if (roomParticipants.size === 0) {
                this.activeRoomParticipants.delete(actor.roomId);
              }
            }
            const digests = this.lastAttendeeQueueDigests.get(actor.roomId);
            if (digests) {
              digests.delete(actor.participantId);
              if (digests.size === 0) {
                this.lastAttendeeQueueDigests.delete(actor.roomId);
              }
            }
          } else {
            return; // Still connected via another tab/socket.
          }
        }

        // Suppress grace timer and duplicate participant:left if evicted via kick/ban.
        const forcedRemaining = this.forceDisconnectedCounts.get(actor.participantId);
        if (forcedRemaining !== undefined) {
          if (forcedRemaining <= 1) {
            this.forceDisconnectedCounts.delete(actor.participantId);
          } else {
            this.forceDisconnectedCounts.set(actor.participantId, forcedRemaining - 1);
          }
          return;
        }

        if (this.closed || this.endedRooms.has(actor.roomId)) {
          return;
        }

        this.scheduleDisconnectGrace(actor.roomId, actor.participantId);
      });
    });
  }

  private async sendSnapshotToSocket(socket: TypedSocket, roomId: string): Promise<void> {
    const snapshot = await this.getSnapshot(roomId);
    const event = RoomSnapshotEventSchema.parse({
      ...this.createMeta(roomId, snapshot.version),
      snapshot,
    });
    socket.emit(ServerToClientEvents.ROOM_SNAPSHOT, event);
  }

  private async broadcastParticipantJoined(roomId: string, participantId: string): Promise<void> {
    const [room, participant, participantCount] = await Promise.all([
      this.prisma.room.findUnique({ where: { id: roomId }, select: { version: true, status: true } }),
      this.prisma.participant.findUnique({
        where: { id: participantId },
        select: { id: true, displayName: true, seatLabel: true, connectionState: true },
      }),
      this.prisma.participant.count({
        where: { roomId, connectionState: "CONNECTED" },
      }),
    ]);

    if (!room || room.status === "ENDED" || !participant) {
      return;
    }

    this.flushPendingQueue(roomId);
    const payload = ParticipantJoinedPayloadSchema.parse({
      ...this.createMeta(roomId, room.version),
      participant,
      participantCount,
    });
    // Route presence updates to host + projector only (attendees never display participantCount, MR-08).
    this.io
      .to(hostChannel(roomId))
      .to(projectorChannel(roomId))
      .emit(ServerToClientEvents.PARTICIPANT_JOINED, payload);
  }

  private seedAttendeeQueueDigest(
    roomId: string,
    participantId: string,
    queue: readonly QueueItem[]
  ): void {
    let voiceRank = 0;
    let rankCursor = 0;
    const myRequests: QueueItem[] = [];
    for (const item of queue) {
      if (item.requestType === "VOICE" && item.status === "QUEUED") {
        rankCursor += 1;
        if (item.participantId === participantId && voiceRank === 0) {
          voiceRank = rankCursor;
        }
      }
      if (item.participantId === participantId) {
        myRequests.push(item);
      }
    }
    let roomDigests = this.lastAttendeeQueueDigests.get(roomId);
    if (!roomDigests) {
      roomDigests = new Map<string, string>();
      this.lastAttendeeQueueDigests.set(roomId, roomDigests);
    }
    roomDigests.set(participantId, computeAttendeeQueueDigest(voiceRank, myRequests));
  }

  private cancelRoomQueueCoalesce(roomId: string): void {
    const pending = this.pendingQueueBroadcasts.get(roomId);
    if (pending) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
      this.pendingQueueBroadcasts.delete(roomId);
    }
    this.lastAttendeeQueueDigests.delete(roomId);
    this.lastProjectorVoiceCount.delete(roomId);
    this.activeRoomParticipants.delete(roomId);
  }

  private cancelParticipantGraceTimer(participantId: string): boolean {
    const existing = this.disconnectGraceTimers.get(participantId);
    if (!existing) return false;
    clearTimeout(existing.timer);
    this.disconnectGraceTimers.delete(participantId);
    return true;
  }

  private cancelRoomGraceTimers(roomId: string): void {
    for (const [participantId, entry] of this.disconnectGraceTimers.entries()) {
      if (entry.roomId === roomId) {
        clearTimeout(entry.timer);
        this.disconnectGraceTimers.delete(participantId);
      }
    }
  }

  /**
   * Boot-time presence reconciliation (MR-05, FR-21):
   * Must run BEFORE accepting new Socket.IO connections. Marks every previously `CONNECTED`
   * participant in non-ENDED rooms as `DISCONNECTED` and starts their disconnect-grace timer
   * so stale attendees are never shown as online after a restart and their queued requests
   * auto-cancel if they do not reconnect within `disconnect_grace_seconds`.
   */
  async reconcileBootPresence(): Promise<void> {
    if (this.closed) return;
    const now = new Date();

    const staleParticipants = await this.prisma.participant.findMany({
      where: {
        connectionState: "CONNECTED",
        room: {
          status: { not: "ENDED" },
        },
      },
      select: {
        id: true,
        roomId: true,
      },
    });

    if (staleParticipants.length === 0) {
      return;
    }

    await this.prisma.participant.updateMany({
      where: {
        id: { in: staleParticipants.map((p) => p.id) },
        connectionState: "CONNECTED",
      },
      data: {
        connectionState: "DISCONNECTED",
        lastSeenAt: now,
      },
    });

    for (const participant of staleParticipants) {
      if (!this.isParticipantConnected(participant.id)) {
        this.scheduleDisconnectGrace(participant.roomId, participant.id);
      }
    }
  }

  private scheduleDisconnectGrace(roomId: string, participantId: string): void {
    this.cancelParticipantGraceTimer(participantId);

    const timer = setTimeout(() => {
      this.disconnectGraceTimers.delete(participantId);

      void this.trackOp(
        (async () => {
          try {
            if (this.closed || this.endedRooms.has(roomId)) {
              return;
            }
            if (this.isParticipantConnected(participantId)) {
              return;
            }

            const now = new Date();
            const outcome = await this.prisma.$transaction(async (tx) => {
              const room = await tx.room.findUnique({
                where: { id: roomId },
                select: { status: true, spotlightRequestId: true },
              });
              if (!room || room.status === "ENDED") {
                return null;
              }

              const participant = await tx.participant.findUnique({
                where: { id: participantId },
                select: { roomId: true, connectionState: true },
              });
              if (
                !participant ||
                participant.roomId !== roomId ||
                participant.connectionState === "REMOVED" ||
                participant.connectionState === "BANNED"
              ) {
                return null;
              }

              let transitionedToDisconnected = false;
              if (participant.connectionState === "CONNECTED") {
                const updated = await tx.participant.updateMany({
                  where: {
                    id: participantId,
                    roomId,
                    connectionState: "CONNECTED",
                  },
                  data: {
                    connectionState: "DISCONNECTED",
                    lastSeenAt: now,
                  },
                });
                transitionedToDisconnected = updated.count > 0;
              }

              // FR-21 / MR-05 / MS-04: auto-cancel queued VOICE requests once disconnect grace expires;
              // written TEXT questions survive disconnects.
              const queuedRequests = await tx.speakerRequest.findMany({
                where: {
                  roomId,
                  participantId,
                  status: "QUEUED",
                  requestType: "VOICE",
                },
                select: { id: true },
              });

              let cancelledCount = 0;
              let clearedSpotlight = false;
              if (queuedRequests.length > 0) {
                const queuedIds = queuedRequests.map((r) => r.id);
                const cancelled = await tx.speakerRequest.updateMany({
                  where: {
                    id: { in: queuedIds },
                    status: "QUEUED",
                  },
                  data: {
                    status: "CANCELLED",
                    resolvedAt: now,
                  },
                });
                cancelledCount = cancelled.count;
                clearedSpotlight = Boolean(
                  room.spotlightRequestId && queuedIds.includes(room.spotlightRequestId)
                );

                if (cancelledCount > 0) {
                  await tx.room.update({
                    where: { id: roomId },
                    data: {
                      ...(clearedSpotlight ? { spotlightRequestId: null } : {}),
                      version: { increment: 1 },
                      lastActivityAt: now,
                    },
                  });

                  await tx.auditLog.create({
                    data: {
                      roomId,
                      actorType: "SYSTEM",
                      actorId: null,
                      action: "QUEUE_REQUEST_CANCELLED",
                      subjectId: participantId,
                      metadata: {
                        reason: "DISCONNECT_GRACE_EXPIRED",
                        cancelledCount,
                      },
                    },
                  });
                }
              }

              return {
                transitionedToDisconnected,
                cancelledCount,
                clearedSpotlight,
              };
            });

            if (
              !outcome ||
              (!outcome.transitionedToDisconnected && outcome.cancelledCount === 0) ||
              this.closed ||
              this.endedRooms.has(roomId)
            ) {
              return;
            }

            const snapshot = await this.getSnapshot(roomId);
            if (this.closed || this.endedRooms.has(roomId) || snapshot.status === "ENDED") {
              return;
            }

            if (outcome.transitionedToDisconnected) {
              this.flushPendingQueue(roomId);
              const payload = ParticipantLeftPayloadSchema.parse({
                ...this.createMeta(roomId, snapshot.version),
                participantId,
                participantCount: snapshot.participantCount,
              });
              this.io
                .to(hostChannel(roomId))
                .to(projectorChannel(roomId))
                .emit(ServerToClientEvents.PARTICIPANT_LEFT, payload);
            }

            if (outcome.cancelledCount > 0) {
              this.emitQueueUpdated(roomId, snapshot.version, snapshot.queue);
            }

            if (outcome.clearedSpotlight) {
              this.emitSpotlightUpdated(roomId, snapshot.version, null);
            }
          } catch (err) {
            if (!this.closed) {
              this.logger.error(
                { err, roomId, participantId },
                "Error processing participant disconnect grace expiry"
              );
            }
          }
        })()
      );
    }, this.disconnectGraceMs);

    this.disconnectGraceTimers.set(participantId, { roomId, timer });
  }

  isParticipantConnected(participantId: string): boolean {
    const sockets = this.activeParticipantSockets.get(participantId);
    return Boolean(sockets && sockets.size > 0);
  }

  emitRoomLocked(roomId: string, roomStateVersion: number, locked: boolean): void {
    this.flushPendingQueue(roomId);
    const payload = RoomLockedPayloadSchema.parse({
      ...this.createMeta(roomId, roomStateVersion),
      locked,
    });
    this.io.to(roomChannel(roomId)).emit(ServerToClientEvents.ROOM_LOCKED, payload);
  }

  emitSpotlightUpdated(
    roomId: string,
    roomStateVersion: number,
    spotlightQuestion: QueueItem | null
  ): void {
    this.flushPendingQueue(roomId);
    const payload = SpotlightUpdatedPayloadSchema.parse({
      ...this.createMeta(roomId, roomStateVersion),
      spotlightQuestion,
    });
    this.io.to(roomChannel(roomId)).emit(ServerToClientEvents.SPOTLIGHT_UPDATED, payload);
  }

  /**
   * Broadcasts `room:ended`, cancels any pending disconnect-grace timers for participants
   * in that room, and disconnects room sockets so stale connections cannot linger.
   */
  emitRoomEnded(roomId: string, roomStateVersion: number): void {
    this.endedRooms.add(roomId);
    this.cancelRoomGraceTimers(roomId);
    this.cancelRoomQueueCoalesce(roomId);

    const payload = RoomEndedPayloadSchema.parse(this.createMeta(roomId, roomStateVersion));
    this.io.to(roomChannel(roomId)).emit(ServerToClientEvents.ROOM_ENDED, payload);
    this.io.in(roomChannel(roomId)).disconnectSockets(false);
  }

  /**
   * Coalesces rapid per-room queue changes monotonically and routes compact payloads by role (MR-08):
   * - Host (`host:<roomId>`): full `queue:updated`.
   * - Projector (`projector:<roomId>`): compact `queue:position` (`totalVoiceQueued` only, when changed).
   * - Attendees (`participant:<id>`): compact `queue:position` ONLY when `(voiceRank, myRequests)` changes
   *   (excluding `totalVoiceQueued` from the digest so front-of-queue attendees are never flooded).
   */
  emitQueueUpdated(roomId: string, roomStateVersion: number, queue: QueueItem[]): void {
    if (this.closed || this.endedRooms.has(roomId)) {
      return;
    }

    if (this.queueBroadcastCoalesceMs <= 0) {
      this.flushQueueBroadcast(roomId, roomStateVersion, queue);
      return;
    }

    const existing = this.pendingQueueBroadcasts.get(roomId);
    if (existing) {
      // Monotonicity guard: never let an out-of-order lower version overwrite newer buffered state.
      if (roomStateVersion >= existing.roomStateVersion) {
        existing.roomStateVersion = roomStateVersion;
        existing.queue = queue;
      }
      return;
    }

    const entry: PendingQueueBroadcast = {
      roomStateVersion,
      queue,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      this.pendingQueueBroadcasts.delete(roomId);
      if (this.closed || this.endedRooms.has(roomId)) {
        return;
      }
      this.flushQueueBroadcast(roomId, entry.roomStateVersion, entry.queue);
    }, this.queueBroadcastCoalesceMs);

    this.pendingQueueBroadcasts.set(roomId, entry);
  }

  /**
   * Flushes any coalesced queue update BEFORE another versioned room event is emitted
   * so clients never receive roomStateVersion values out of order (MS-03).
   */
  private flushPendingQueue(roomId: string): void {
    const pending = this.pendingQueueBroadcasts.get(roomId);
    if (!pending) return;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
    }
    this.pendingQueueBroadcasts.delete(roomId);
    if (!this.closed && !this.endedRooms.has(roomId)) {
      this.flushQueueBroadcast(roomId, pending.roomStateVersion, pending.queue);
    }
  }

  private flushQueueBroadcast(
    roomId: string,
    roomStateVersion: number,
    queue: QueueItem[]
  ): void {
    // 1. Host channel receives the authoritative full queue.
    const hostPayload = QueueUpdatedPayloadSchema.parse({
      ...this.createMeta(roomId, roomStateVersion),
      queue,
    });
    this.io.to(hostChannel(roomId)).emit(ServerToClientEvents.QUEUE_UPDATED, hostPayload);

    // 2. Build 1-based voice rank map and per-participant request buckets in a single linear scan.
    let totalVoiceQueued = 0;
    const voiceRankByParticipant = new Map<string, number>();
    const requestsByParticipant = new Map<string, QueueItem[]>();

    for (const item of queue) {
      if (item.requestType === "VOICE" && item.status === "QUEUED") {
        totalVoiceQueued += 1;
        if (!voiceRankByParticipant.has(item.participantId)) {
          voiceRankByParticipant.set(item.participantId, totalVoiceQueued);
        }
      }
      let list = requestsByParticipant.get(item.participantId);
      if (!list) {
        list = [];
        requestsByParticipant.set(item.participantId, list);
      }
      list.push(item);
    }

    // 3. Projector receives ONLY the compact voice queue count when totalVoiceQueued changes.
    if (this.lastProjectorVoiceCount.get(roomId) !== totalVoiceQueued) {
      this.lastProjectorVoiceCount.set(roomId, totalVoiceQueued);
      const projPayload = QueuePositionPayloadSchema.parse({
        ...this.createMeta(roomId, roomStateVersion),
        voiceRank: 0,
        totalVoiceQueued,
        myRequests: [],
      });
      this.io.to(projectorChannel(roomId)).emit(ServerToClientEvents.QUEUE_POSITION, projPayload);
    }

    // 4. Connected attendees receive compact `queue:position` ONLY when their own `(voiceRank, myRequests)` changes.
    const connectedParticipants = this.activeRoomParticipants.get(roomId);
    if (!connectedParticipants || connectedParticipants.size === 0) {
      return;
    }

    let roomDigests = this.lastAttendeeQueueDigests.get(roomId);
    if (!roomDigests) {
      roomDigests = new Map<string, string>();
      this.lastAttendeeQueueDigests.set(roomId, roomDigests);
    }

    // Candidate set: participants currently in the queue OR previously had a non-empty digest.
    const candidates = new Set<string>();
    for (const participantId of requestsByParticipant.keys()) {
      if (connectedParticipants.has(participantId)) {
        candidates.add(participantId);
      }
    }
    for (const [participantId, prevDigest] of roomDigests.entries()) {
      if (prevDigest !== "0:" && connectedParticipants.has(participantId)) {
        candidates.add(participantId);
      }
    }

    for (const participantId of candidates) {
      const voiceRank = voiceRankByParticipant.get(participantId) ?? 0;
      const myRequests = requestsByParticipant.get(participantId) ?? [];
      const nextDigest = computeAttendeeQueueDigest(voiceRank, myRequests);
      const prevDigest = roomDigests.get(participantId) ?? "0:";

      if (nextDigest === prevDigest) {
        continue;
      }

      roomDigests.set(participantId, nextDigest);
      const attendeePayload = QueuePositionPayloadSchema.parse({
        ...this.createMeta(roomId, roomStateVersion),
        voiceRank,
        totalVoiceQueued,
        myRequests,
      });
      this.io
        .to(participantChannel(participantId))
        .emit(ServerToClientEvents.QUEUE_POSITION, attendeePayload);
    }
  }

  /**
   * SECURITY INVARIANT (ADR-003, ADR-015):
   * - `speaker:grant` (WITH livekitToken) goes EXCLUSIVELY to `participant:<participantId>`.
   * - `speaker:approved` (ZERO token fields) goes to `room:<roomId>`.
   */
  emitSpeakerApproved(params: {
    roomId: string;
    roomStateVersion: number;
    sessionId: string;
    participantId: string;
    displayName: string;
    seatLabel: string | null;
    maxSlotSeconds: number;
    armDeadlineAt: string;
    livekitToken: string;
    livekitUrl: string;
    tokenExpiresAt: string;
  }): void {
    this.flushPendingQueue(params.roomId);
    const base = {
      ...this.createMeta(params.roomId, params.roomStateVersion),
      sessionId: params.sessionId,
      participantId: params.participantId,
      displayName: params.displayName,
      seatLabel: params.seatLabel,
      maxSlotSeconds: params.maxSlotSeconds,
      armDeadlineAt: params.armDeadlineAt,
    };

    const privatePayload = SpeakerApprovedPrivatePayloadSchema.parse({
      ...base,
      livekitToken: params.livekitToken,
      livekitUrl: params.livekitUrl,
      tokenExpiresAt: params.tokenExpiresAt,
    });
    this.io
      .to(participantChannel(params.participantId))
      .emit(ServerToClientEvents.SPEAKER_GRANT, privatePayload);

    const publicPayload = SpeakerApprovedPublicPayloadSchema.parse(base);
    this.io.to(roomChannel(params.roomId)).emit(ServerToClientEvents.SPEAKER_APPROVED, publicPayload);
  }

  emitSpeakerStarted(params: {
    roomId: string;
    roomStateVersion: number;
    sessionId: string;
    participantId: string;
    trackLiveAt: string;
    slotDeadlineAt: string;
  }): void {
    this.flushPendingQueue(params.roomId);
    const payload = SpeakerStartedPayloadSchema.parse({
      ...this.createMeta(params.roomId, params.roomStateVersion),
      sessionId: params.sessionId,
      participantId: params.participantId,
      trackLiveAt: params.trackLiveAt,
      slotDeadlineAt: params.slotDeadlineAt,
    });
    this.io.to(roomChannel(params.roomId)).emit(ServerToClientEvents.SPEAKER_STARTED, payload);
  }

  emitSpeakerEnded(params: {
    roomId: string;
    roomStateVersion: number;
    sessionId: string;
    participantId: string;
    endReason: SessionEndReason;
  }): void {
    this.flushPendingQueue(params.roomId);
    const payload = SpeakerEndedPayloadSchema.parse({
      ...this.createMeta(params.roomId, params.roomStateVersion),
      sessionId: params.sessionId,
      participantId: params.participantId,
      endReason: params.endReason,
    });
    this.io.to(roomChannel(params.roomId)).emit(ServerToClientEvents.SPEAKER_ENDED, payload);
  }

  emitHostError(roomId: string, code: ErrorCode, message: string): void {
    const payload = ControlErrorPayloadSchema.parse({ code, message });
    this.io.to(hostChannel(roomId)).emit(ServerToClientEvents.ERROR, payload);
  }

  emitParticipantLeft(
    roomId: string,
    roomStateVersion: number,
    participantId: string,
    participantCount: number
  ): void {
    this.flushPendingQueue(roomId);
    const payload = ParticipantLeftPayloadSchema.parse({
      ...this.createMeta(roomId, roomStateVersion),
      participantId,
      participantCount,
    });
    this.io
      .to(hostChannel(roomId))
      .to(projectorChannel(roomId))
      .emit(ServerToClientEvents.PARTICIPANT_LEFT, payload);
  }

  /**
   * Immediately evicts all sockets for a kicked/banned participant, cancels any pending
   * disconnect-grace timer, and suppresses duplicate participant:left emission.
   */
  disconnectParticipant(participantId: string): void {
    this.cancelParticipantGraceTimer(participantId);
    const activeCount = this.activeParticipantSockets.get(participantId)?.size ?? 0;
    this.activeParticipantSockets.delete(participantId);
    for (const [roomId, set] of this.activeRoomParticipants.entries()) {
      if (set.delete(participantId) && set.size === 0) {
        this.activeRoomParticipants.delete(roomId);
      }
      const digests = this.lastAttendeeQueueDigests.get(roomId);
      if (digests) {
        digests.delete(participantId);
        if (digests.size === 0) {
          this.lastAttendeeQueueDigests.delete(roomId);
        }
      }
    }
    if (activeCount > 0) {
      const existing = this.forceDisconnectedCounts.get(participantId) ?? 0;
      this.forceDisconnectedCounts.set(participantId, existing + activeCount);
    }
    this.io.in(participantChannel(participantId)).disconnectSockets(true);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.disconnectGraceTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.disconnectGraceTimers.clear();
    for (const pending of this.pendingQueueBroadcasts.values()) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
    }
    this.pendingQueueBroadcasts.clear();
    this.lastAttendeeQueueDigests.clear();
    this.lastProjectorVoiceCount.clear();
    this.activeParticipantSockets.clear();
    this.activeRoomParticipants.clear();
    this.forceDisconnectedCounts.clear();

    await new Promise<void>((resolve) => {
      void this.io.close(() => resolve());
    });

    // Drain any in-flight async auth/init/event/grace DB handlers so no background writes outlive close().
    while (this.inFlightOps.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightOps));
    }
  }
}
