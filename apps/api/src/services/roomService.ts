import crypto from "node:crypto";
import {
  CreateRoomResponseSchema,
  JoinRoomResponseSchema,
  MediaGrantSchema,
  RoomLookupResponseSchema,
  RoomSnapshotSchema,
  type CreateRoomResponse,
  type JoinRoomResponse,
  type MediaGrant,
  type RoomLookupResponse,
  type RoomSnapshot,
} from "@micrelay/contracts";
import type { RoomPolicy } from "../config/policy.js";
import { isUniqueConstraintError } from "../db/prisma.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import type { RoomBroadcaster } from "../realtime/socketGateway.js";
import type { AuthService } from "./authService.js";
import {
  MediaServiceError,
  hostMediaIdentity,
  listenerMediaIdentity,
  type IMediaService,
} from "./media/MediaService.js";

export const DEFAULT_MAX_REMOTE_LISTENERS_PER_ROOM = 25;
const PENDING_LISTENER_CONNECT_WINDOW_MS = 30_000;

export interface RoomServiceDeps {
  prisma: PrismaClient;
  authService: AuthService;
  mediaService: IMediaService;
  policy: RoomPolicy;
  publicAppUrl: string;
  broadcaster?: RoomBroadcaster;
  maxRemoteListenersPerRoom?: number;
  nowMs?: () => number;
}

export interface CreateRoomInput {
  title: string;
  maxSlotSeconds: number;
}

export interface JoinRoomInput {
  inviteToken?: string;
  publicCode?: string;
  displayName: string;
  seatLabel?: string;
}

export interface HostRoomDetail {
  roomId: string;
  title: string;
  publicCode: string;
  status: RoomSnapshot["status"];
  locked: boolean;
  maxSlotSeconds: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  snapshot: RoomSnapshot;
  recentAuditLogs: Array<{
    id: string;
    actorType: string;
    actorId: string | null;
    action: string;
    subjectId: string | null;
    createdAt: string;
  }>;
}

function generateShortCode(length: number, alphabet: string): string {
  let result = "";
  for (let i = 0; i < length; i += 1) {
    const idx = crypto.randomInt(0, alphabet.length);
    result += alphabet.charAt(idx);
  }
  return result;
}

export class RoomService {
  private readonly prisma: PrismaClient;
  private readonly authService: AuthService;
  private readonly mediaService: IMediaService;
  private readonly policy: RoomPolicy;
  private readonly publicAppUrl: string;
  private broadcaster?: RoomBroadcaster;
  private readonly maxRemoteListenersPerRoom: number;
  /** Fallback active listener slots when MediaService.listListenerIdentities is unavailable (freed only on leave/kick/room-end, never at token TTL). */
  private readonly activeListenersByRoom = new Map<string, Set<string>>();
  /** Short 30s in-flight connect window to prevent burst overshoot before LiveKit registers participant_joined. */
  private readonly pendingListenerGrantsByRoom = new Map<
    string,
    Map<string, { participantId: string; issuedAtMs: number }>
  >();
  private readonly nowMs: () => number;

  constructor(deps: RoomServiceDeps) {
    this.prisma = deps.prisma;
    this.authService = deps.authService;
    this.mediaService = deps.mediaService;
    this.policy = deps.policy;
    this.publicAppUrl = deps.publicAppUrl.replace(/\/$/, "");
    this.broadcaster = deps.broadcaster;
    this.maxRemoteListenersPerRoom =
      deps.maxRemoteListenersPerRoom ?? DEFAULT_MAX_REMOTE_LISTENERS_PER_ROOM;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  releaseListener(roomId: string, participantId: string): void {
    const roomListeners = this.activeListenersByRoom.get(roomId);
    if (roomListeners) {
      roomListeners.delete(participantId);
      if (roomListeners.size === 0) {
        this.activeListenersByRoom.delete(roomId);
      }
    }
    const pendingListeners = this.pendingListenerGrantsByRoom.get(roomId);
    if (pendingListeners) {
      for (const [identity, entry] of pendingListeners.entries()) {
        if (entry.participantId === participantId) {
          pendingListeners.delete(identity);
        }
      }
      if (pendingListeners.size === 0) {
        this.pendingListenerGrantsByRoom.delete(roomId);
      }
    }
  }

  releaseRoomListeners(roomId: string): void {
    this.activeListenersByRoom.delete(roomId);
    this.pendingListenerGrantsByRoom.delete(roomId);
  }

  private getOrCreateFallbackRoomListeners(roomId: string): Set<string> {
    let roomListeners = this.activeListenersByRoom.get(roomId);
    if (!roomListeners) {
      roomListeners = new Set<string>();
      this.activeListenersByRoom.set(roomId, roomListeners);
    }
    return roomListeners;
  }

  private getOrCreatePendingListenerGrants(
    roomId: string
  ): Map<string, { participantId: string; issuedAtMs: number }> {
    let pending = this.pendingListenerGrantsByRoom.get(roomId);
    if (!pending) {
      pending = new Map<string, { participantId: string; issuedAtMs: number }>();
      this.pendingListenerGrantsByRoom.set(roomId, pending);
    }
    return pending;
  }

  setBroadcaster(broadcaster: RoomBroadcaster): void {
    this.broadcaster = broadcaster;
  }

  private now(): Date {
    return new Date(this.nowMs());
  }

  /**
   * Creates a new room.
   * Ensures LiveKit room + host receive-only token succeed BEFORE committing the DB row
   * so a transient SFU failure never leaves orphaned rooms in Postgres.
   */
  async createRoom(input: CreateRoomInput): Promise<CreateRoomResponse> {
    const roomId = crypto.randomUUID();
    const livekitRoomName = `mr_${roomId.replace(/-/g, "")}`;
    const inviteToken = this.authService.generateInviteToken(this.policy.room.invite_token_bytes);
    const invitationHash = this.authService.hashInviteToken(inviteToken);
    const now = this.now();
    const expiresAt = new Date(
      now.getTime() + this.policy.room.max_lifetime_minutes * 60 * 1000
    );

    // 1. Provision LiveKit room + receive-only host token BEFORE DB commit.
    let hostMedia: MediaGrant;
    try {
      await this.mediaService.ensureRoom(livekitRoomName);
      const rawGrant = await this.mediaService.createHostReceiveToken(
        livekitRoomName,
        hostMediaIdentity(roomId)
      );
      hostMedia = MediaGrantSchema.parse(rawGrant);
    } catch (err) {
      if (err instanceof MediaServiceError) {
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
      }
      throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
    }

    // 2. Persist room + audit log atomically (retry on rare short-code collision).
    let createdPublicCode = "";
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const candidateCode = generateShortCode(
        this.policy.room.short_code_length,
        this.policy.room.short_code_alphabet
      );

      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.room.create({
            data: {
              id: roomId,
              title: input.title,
              publicCode: candidateCode,
              invitationHash,
              livekitRoomName,
              status: "OPEN",
              locked: false,
              maxSlotSeconds: input.maxSlotSeconds,
              aiCaptionsEnabled: false,
              nextQueueSeq: 1,
              version: 1,
              lastActivityAt: now,
              expiresAt,
            },
          });

          await tx.auditLog.create({
            data: {
              roomId,
              actorType: "HOST",
              actorId: null,
              action: "ROOM_CREATED",
              subjectId: roomId,
              metadata: { maxSlotSeconds: input.maxSlotSeconds },
            },
          });
        });

        createdPublicCode = candidateCode;
        break;
      } catch (err) {
        if (attempt < maxAttempts && isUniqueConstraintError(err)) {
          continue;
        }
        // Clean up LiveKit room on DB persistence failure (best effort).
        await this.mediaService.closeRoom(livekitRoomName).catch(() => undefined);
        throw err;
      }
    }

    const [hostToken, projectorToken, snapshot] = await Promise.all([
      this.authService.signHostToken(roomId, expiresAt),
      this.authService.signProjectorToken(roomId, expiresAt),
      this.getSnapshot(roomId),
    ]);

    // ADR-025: invite token MUST travel in the URL fragment (#t=...), never a query string.
    const inviteUrl = `${this.publicAppUrl}/join/${createdPublicCode}#t=${inviteToken}`;

    return CreateRoomResponseSchema.parse({
      roomId,
      title: input.title,
      publicCode: createdPublicCode,
      inviteUrl,
      hostToken,
      projectorToken,
      hostMedia,
      snapshot,
    });
  }

  async lookupRoomByCode(rawCode: string): Promise<RoomLookupResponse> {
    const normalizedCode = rawCode.trim().toUpperCase();
    const room = await this.prisma.room.findUnique({
      where: { publicCode: normalizedCode },
      select: {
        id: true,
        title: true,
        publicCode: true,
        status: true,
        locked: true,
      },
    });

    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }

    return RoomLookupResponseSchema.parse({
      roomId: room.id,
      title: room.title,
      publicCode: room.publicCode,
      status: room.status,
      locked: room.locked,
    });
  }

  async getRoomForHost(roomId: string): Promise<HostRoomDetail> {
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
    });

    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }

    const [snapshot, logs] = await Promise.all([
      this.getSnapshot(roomId),
      this.prisma.auditLog.findMany({
        where: { roomId },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: {
          id: true,
          actorType: true,
          actorId: true,
          action: true,
          subjectId: true,
          createdAt: true,
        },
      }),
    ]);

    return {
      roomId: room.id,
      title: room.title,
      publicCode: room.publicCode,
      status: room.status,
      locked: room.locked,
      maxSlotSeconds: room.maxSlotSeconds,
      createdAt: room.createdAt.toISOString(),
      expiresAt: room.expiresAt.toISOString(),
      endedAt: room.endedAt ? room.endedAt.toISOString() : null,
      snapshot,
      recentAuditLogs: logs.map((entry) => ({
        ...entry,
        createdAt: entry.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Joins an attendee on the control plane ONLY (ADR-003).
   * Zero LiveKit credentials are issued here.
   */
  async joinRoom(roomId: string, input: JoinRoomInput): Promise<JoinRoomResponse> {
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
    });

    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }

    const now = this.now();
    if (room.status === "ENDED" || room.expiresAt.getTime() <= now.getTime()) {
      throw new AppError(409, "ROOM_ENDED", "Room has ended");
    }

    if (room.locked) {
      throw new AppError(409, "ROOM_LOCKED", "Room is currently locked for new joins");
    }

    const validInvite = input.inviteToken
      ? this.authService.verifyInviteToken(input.inviteToken, room.invitationHash)
      : false;
    const validCode = input.publicCode
      ? input.publicCode.trim().toUpperCase() === room.publicCode
      : false;

    if (!validInvite && !validCode) {
      throw new AppError(403, "FORBIDDEN", "Invalid room invitation or public code");
    }

    const participantId = crypto.randomUUID();
    const livekitIdentity = `p_${participantId.replace(/-/g, "").slice(0, 16)}`;

    await this.prisma.$transaction(async (tx) => {
      await tx.participant.create({
        data: {
          id: participantId,
          roomId: room.id,
          displayName: input.displayName,
          seatLabel: input.seatLabel && input.seatLabel.length > 0 ? input.seatLabel : null,
          livekitIdentity,
          connectionState: "CONNECTED",
          joinedAt: now,
          lastSeenAt: now,
          expiresAt: room.expiresAt,
        },
      });

      await tx.room.update({
        where: { id: room.id },
        data: { lastActivityAt: now },
      });

      await tx.auditLog.create({
        data: {
          roomId: room.id,
          actorType: "PARTICIPANT",
          actorId: participantId,
          action: "PARTICIPANT_JOINED",
          subjectId: participantId,
          metadata: { via: validInvite ? "invite_token" : "public_code" },
        },
      });
    });

    const [participantToken, snapshot] = await Promise.all([
      this.authService.signParticipantToken(participantId, room.id, room.expiresAt),
      this.getSnapshot(room.id),
    ]);

    return JoinRoomResponseSchema.parse({
      participantId,
      participantToken,
      snapshot,
    });
  }

  async getSnapshot(roomId: string): Promise<RoomSnapshot> {
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
    });

    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }

    const [participantCount, activeSession, openRequests, spotlightRow] = await Promise.all([
      this.prisma.participant.count({
        where: { roomId, connectionState: "CONNECTED" },
      }),
      this.prisma.speakingSession.findFirst({
        where: { roomId, endedAt: null },
        include: {
          participant: {
            select: { id: true, displayName: true, seatLabel: true },
          },
        },
      }),
      this.prisma.speakerRequest.findMany({
        where: {
          roomId,
          status: { in: ["QUEUED", "APPROVED", "SPEAKING"] },
        },
        orderBy: { sequenceNo: "asc" },
        include: {
          participant: {
            select: { displayName: true, seatLabel: true, connectionState: true },
          },
        },
      }),
      room.spotlightRequestId
        ? this.prisma.speakerRequest.findUnique({
            where: { id: room.spotlightRequestId },
            include: {
              participant: {
                select: { displayName: true, seatLabel: true, connectionState: true },
              },
            },
          })
        : Promise.resolve(null),
    ]);

    const formatQueueItem = (row: (typeof openRequests)[number]) => ({
      id: row.id,
      participantId: row.participantId,
      displayName: row.participant.displayName,
      seatLabel: row.participant.seatLabel,
      connectionState: row.participant.connectionState,
      requestType: row.requestType,
      textBody: row.textBody,
      status: row.status,
      sequenceNo: row.sequenceNo,
      requestedAt: row.requestedAt.toISOString(),
    });

    return RoomSnapshotSchema.parse({
      roomId: room.id,
      title: room.title,
      publicCode: room.publicCode,
      status: room.status,
      locked: room.locked,
      version: room.version,
      maxSlotSeconds: room.maxSlotSeconds,
      participantCount,
      activeSpeaker: activeSession
        ? {
            sessionId: activeSession.id,
            participantId: activeSession.participant.id,
            displayName: activeSession.participant.displayName,
            seatLabel: activeSession.participant.seatLabel,
            startedAt: activeSession.startedAt.toISOString(),
            armDeadlineAt: activeSession.armDeadlineAt.toISOString(),
            trackLiveAt: activeSession.trackLiveAt
              ? activeSession.trackLiveAt.toISOString()
              : null,
            slotDeadlineAt: activeSession.slotDeadlineAt
              ? activeSession.slotDeadlineAt.toISOString()
              : null,
          }
        : null,
      spotlightQuestion:
        spotlightRow && spotlightRow.roomId === roomId ? formatQueueItem(spotlightRow) : null,
      queue: openRequests.map(formatQueueItem),
      serverTime: this.now().toISOString(),
    });
  }

  async setRoomLocked(roomId: string, locked: boolean): Promise<RoomSnapshot> {
    const now = this.now();

    const changed = await this.prisma.$transaction(async (tx) => {
      const room = await tx.room.findUnique({ where: { id: roomId } });
      if (!room) {
        throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
      }
      if (room.status === "ENDED") {
        throw new AppError(409, "ROOM_ENDED", "Room has already ended");
      }
      if (room.locked === locked) {
        return false; // Idempotent no-op
      }

      await tx.room.update({
        where: { id: roomId },
        data: {
          locked,
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId,
          actorType: "HOST",
          actorId: null,
          action: locked ? "ROOM_LOCKED" : "ROOM_UNLOCKED",
          subjectId: roomId,
          metadata: { locked },
        },
      });

      return true;
    });

    const snapshot = await this.getSnapshot(roomId);
    if (changed) {
      this.broadcaster?.emitRoomLocked(roomId, snapshot.version, snapshot.locked);
    }
    return snapshot;
  }

  async setSpotlight(roomId: string, requestId: string | null): Promise<RoomSnapshot> {
    const now = this.now();

    const changed = await this.prisma.$transaction(async (tx) => {
      const room = await tx.room.findUnique({ where: { id: roomId } });
      if (!room) {
        throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
      }
      if (room.status === "ENDED") {
        throw new AppError(409, "ROOM_ENDED", "Room has already ended");
      }

      if (requestId !== null) {
        const target = await tx.speakerRequest.findFirst({
          where: { id: requestId, roomId },
        });
        if (!target) {
          throw new AppError(404, "REQUEST_NOT_FOUND", "Question request not found in this room");
        }
        if (target.requestType !== "TEXT" || target.status !== "QUEUED") {
          throw new AppError(
            409,
            "REQUEST_NOT_ACTIONABLE",
            "Only queued text questions can be spotlighted"
          );
        }
      }

      if (room.spotlightRequestId === requestId) {
        return false; // Idempotent no-op
      }

      await tx.room.update({
        where: { id: roomId },
        data: {
          spotlightRequestId: requestId,
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId,
          actorType: "HOST",
          actorId: null,
          action: requestId ? "SPOTLIGHT_SET" : "SPOTLIGHT_CLEARED",
          subjectId: requestId,
          metadata: { requestId },
        },
      });

      return true;
    });

    const snapshot = await this.getSnapshot(roomId);
    if (changed) {
      this.broadcaster?.emitSpotlightUpdated(roomId, snapshot.version, snapshot.spotlightQuestion);
    }
    return snapshot;
  }

  async issueHostMediaToken(roomId: string): Promise<MediaGrant> {
    const room = await this.prisma.room.findUnique({ where: { id: roomId } });
    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }
    if (room.status === "ENDED" || room.expiresAt.getTime() <= this.nowMs()) {
      throw new AppError(409, "ROOM_ENDED", "Room has already ended");
    }

    try {
      const grant = await this.mediaService.createHostReceiveToken(
        room.livekitRoomName,
        hostMediaIdentity(room.id)
      );
      return MediaGrantSchema.parse(grant);
    } catch (err) {
      if (err instanceof MediaServiceError) {
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
      }
      throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
    }
  }

  /**
   * Issues an opt-in strict receive-only LiveKit token (`canPublish: false, canSubscribe: true`)
   * so a remote/hybrid attendee can listen to Host Talkback without ever gaining publish rights.
   */
  async issueListenerMediaToken(roomId: string, participantId: string): Promise<MediaGrant> {
    const [room, participant] = await Promise.all([
      this.prisma.room.findUnique({ where: { id: roomId } }),
      this.prisma.participant.findFirst({
        where: { id: participantId, roomId },
        select: { id: true, livekitIdentity: true, connectionState: true },
      }),
    ]);

    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }
    if (room.status === "ENDED" || room.expiresAt.getTime() <= this.nowMs()) {
      throw new AppError(409, "ROOM_ENDED", "Room has already ended");
    }
    if (!participant) {
      throw new AppError(401, "UNAUTHORIZED", "Participant session not found");
    }
    if (
      participant.connectionState === "REMOVED" ||
      participant.connectionState === "BANNED"
    ) {
      throw new AppError(403, "PARTICIPANT_REMOVED", "Participant has been removed from this room");
    }
    if (!this.mediaService.createListenerReceiveToken) {
      throw new AppError(503, "MEDIA_UNAVAILABLE", "Media listener service unavailable");
    }

    if (this.maxRemoteListenersPerRoom === 0) {
      throw new AppError(
        429,
        "RATE_LIMITED",
        "Remote listener audio is disabled for this room",
        { maxRemoteListeners: 0 }
      );
    }

    const nowMs = this.nowMs();
    const listenerId = listenerMediaIdentity(participant.livekitIdentity);

    if (this.mediaService.listListenerIdentities) {
      let liveIdentities: string[];
      try {
        liveIdentities = await this.mediaService.listListenerIdentities(room.livekitRoomName);
      } catch (err) {
        if (err instanceof MediaServiceError) {
          throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
        }
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
      }

      const countedIdentities = new Set<string>(liveIdentities);
      const pending = this.getOrCreatePendingListenerGrants(roomId);
      for (const [identity, entry] of pending.entries()) {
        if (
          countedIdentities.has(identity) ||
          nowMs - entry.issuedAtMs >= PENDING_LISTENER_CONNECT_WINDOW_MS
        ) {
          pending.delete(identity);
        } else {
          countedIdentities.add(identity);
        }
      }

      const alreadyListening = countedIdentities.has(listenerId);
      if (!alreadyListening && countedIdentities.size >= this.maxRemoteListenersPerRoom) {
        throw new AppError(
          429,
          "RATE_LIMITED",
          "Remote listener capacity reached for this room",
          { maxRemoteListeners: this.maxRemoteListenersPerRoom }
        );
      }

      try {
        const grant = await this.mediaService.createListenerReceiveToken(
          room.livekitRoomName,
          listenerId
        );
        const parsed = MediaGrantSchema.parse(grant);
        pending.set(listenerId, { participantId, issuedAtMs: nowMs });
        this.getOrCreateFallbackRoomListeners(roomId).add(participantId);
        return parsed;
      } catch (err) {
        if (err instanceof MediaServiceError) {
          throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
        }
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
      }
    }

    // Fallback when MediaService.listListenerIdentities is omitted: never drop active slots at token TTL.
    const roomListeners = this.getOrCreateFallbackRoomListeners(roomId);
    const alreadyListening = roomListeners.has(participantId);
    if (!alreadyListening && roomListeners.size >= this.maxRemoteListenersPerRoom) {
      throw new AppError(
        429,
        "RATE_LIMITED",
        "Remote listener capacity reached for this room",
        { maxRemoteListeners: this.maxRemoteListenersPerRoom }
      );
    }

    try {
      const grant = await this.mediaService.createListenerReceiveToken(
        room.livekitRoomName,
        listenerId
      );
      const parsed = MediaGrantSchema.parse(grant);
      roomListeners.add(participantId);
      return parsed;
    } catch (err) {
      if (err instanceof MediaServiceError) {
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
      }
      throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
    }
  }

  /**
   * Ends a room (T1.2: idempotent if already ENDED; active-speaker revocation hooks in at T1.6).
   */
  async endRoom(roomId: string): Promise<RoomSnapshot> {
    const now = this.now();

    const result = await this.prisma.$transaction(async (tx) => {
      const room = await tx.room.findUnique({ where: { id: roomId } });
      if (!room) {
        throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
      }
      if (room.status === "ENDED") {
        return { alreadyEnded: true, livekitRoomName: room.livekitRoomName };
      }

      await tx.room.update({
        where: { id: roomId },
        data: {
          status: "ENDED",
          spotlightRequestId: null,
          endedAt: now,
          lastActivityAt: now,
          version: { increment: 1 },
        },
      });

      await tx.auditLog.create({
        data: {
          roomId,
          actorType: "HOST",
          actorId: null,
          action: "ROOM_ENDED",
          subjectId: roomId,
          metadata: {},
        },
      });

      return { alreadyEnded: false, livekitRoomName: room.livekitRoomName };
    });

    this.releaseRoomListeners(roomId);

    if (!result.alreadyEnded) {
      try {
        await this.mediaService.closeRoom(result.livekitRoomName);
      } catch (err) {
        if (err instanceof MediaServiceError) {
          throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable while closing room");
        }
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable while closing room");
      }
    }

    const snapshot = await this.getSnapshot(roomId);
    if (!result.alreadyEnded) {
      this.broadcaster?.emitRoomEnded(roomId, snapshot.version);
    }
    return snapshot;
  }
}
