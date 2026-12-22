import {
  QueueItemSchema,
  type QueueItem,
  type RequestType,
  type RoomSnapshot,
} from "@micrelay/contracts";
import { isUniqueConstraintError } from "../db/prisma.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import type { RoomBroadcaster } from "../realtime/socketGateway.js";

export interface QueueServiceDeps {
  prisma: PrismaClient;
  getSnapshot: (roomId: string) => Promise<RoomSnapshot>;
  broadcaster?: RoomBroadcaster;
  nowMs?: () => number;
}

export interface CreateQueueRequestInput {
  roomId: string;
  participantId: string;
  idempotencyKey: string;
  requestType: RequestType;
  textBody?: string;
}

export interface CreateQueueRequestResult {
  created: boolean;
  request: QueueItem;
  snapshot: RoomSnapshot;
}

interface LockedRoomRow {
  id: string;
  status: "OPEN" | "REVOKING" | "ENDED";
  locked: boolean;
  next_queue_seq: number;
  spotlight_request_id: string | null;
  expires_at: Date;
}

export class QueueService {
  private readonly prisma: PrismaClient;
  private readonly getSnapshot: (roomId: string) => Promise<RoomSnapshot>;
  private broadcaster?: RoomBroadcaster;
  private readonly nowMs: () => number;

  constructor(deps: QueueServiceDeps) {
    this.prisma = deps.prisma;
    this.getSnapshot = deps.getSnapshot;
    this.broadcaster = deps.broadcaster;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  setBroadcaster(broadcaster: RoomBroadcaster): void {
    this.broadcaster = broadcaster;
  }

  private now(): Date {
    return new Date(this.nowMs());
  }

  private async lockRoom(
    tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
    roomId: string
  ): Promise<LockedRoomRow> {
    const rows = await tx.$queryRaw<LockedRoomRow[]>`
      SELECT id, status, locked, next_queue_seq, spotlight_request_id, expires_at
      FROM rooms
      WHERE id = ${roomId}::uuid
      FOR UPDATE
    `;
    const room = rows[0];
    if (!room) {
      throw new AppError(404, "ROOM_NOT_FOUND", "Room not found");
    }
    return room;
  }

  private formatQueueItem(row: {
    id: string;
    participantId: string;
    requestType: "VOICE" | "TEXT";
    textBody: string | null;
    status:
      | "QUEUED"
      | "APPROVED"
      | "SPEAKING"
      | "COMPLETED"
      | "REJECTED"
      | "CANCELLED"
      | "REMOVED";
    sequenceNo: number;
    requestedAt: Date;
    participant: {
      displayName: string;
      seatLabel: string | null;
      connectionState: "CONNECTED" | "DISCONNECTED" | "REMOVED" | "BANNED";
    };
  }): QueueItem {
    return QueueItemSchema.parse({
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
  }

  async createRequest(input: CreateQueueRequestInput): Promise<CreateQueueRequestResult> {
    const now = this.now();

    const txResult = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, input.roomId);

      // Idempotent replay check before mutating room sequence/version.
      const existing = await tx.speakerRequest.findUnique({
        where: {
          participantId_idempotencyKey: {
            participantId: input.participantId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: {
          participant: {
            select: { displayName: true, seatLabel: true, connectionState: true },
          },
        },
      });
      if (existing && existing.roomId === input.roomId) {
        return { created: false, item: this.formatQueueItem(existing) };
      }

      if (room.status === "ENDED" || room.expires_at.getTime() <= now.getTime()) {
        throw new AppError(409, "ROOM_ENDED", "Room has ended");
      }
      if (room.locked) {
        throw new AppError(409, "ROOM_LOCKED", "Room is currently locked for new requests");
      }

      const participant = await tx.participant.findUnique({
        where: { id: input.participantId },
        select: { id: true, roomId: true, connectionState: true, displayName: true, seatLabel: true },
      });
      if (!participant || participant.roomId !== input.roomId) {
        throw new AppError(401, "UNAUTHORIZED", "Participant not found in this room");
      }
      if (
        participant.connectionState === "REMOVED" ||
        participant.connectionState === "BANNED"
      ) {
        throw new AppError(403, "PARTICIPANT_REMOVED", "Participant has been removed from this room");
      }

      const sequenceNo = room.next_queue_seq;

      try {
        const createdRow = await tx.speakerRequest.create({
          data: {
            roomId: input.roomId,
            participantId: input.participantId,
            requestType: input.requestType,
            textBody: input.requestType === "TEXT" ? (input.textBody ?? null) : null,
            status: "QUEUED",
            sequenceNo,
            idempotencyKey: input.idempotencyKey,
            requestedAt: now,
          },
          include: {
            participant: {
              select: { displayName: true, seatLabel: true, connectionState: true },
            },
          },
        });

        await tx.room.update({
          where: { id: input.roomId },
          data: {
            nextQueueSeq: { increment: 1 },
            version: { increment: 1 },
            lastActivityAt: now,
          },
        });

        await tx.auditLog.create({
          data: {
            roomId: input.roomId,
            actorType: "PARTICIPANT",
            actorId: input.participantId,
            action: "QUEUE_REQUEST_CREATED",
            subjectId: createdRow.id,
            metadata: {
              requestType: input.requestType,
              sequenceNo,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });

        return { created: true, item: this.formatQueueItem(createdRow) };
      } catch (err) {
        if (isUniqueConstraintError(err, "one_open_voice_request_per_participant")) {
          throw new AppError(
            409,
            "REQUEST_NOT_ACTIONABLE",
            "You already have an active voice hand-raise in this room"
          );
        }
        throw err;
      }
    });

    const snapshot = await this.getSnapshot(input.roomId);
    if (txResult.created) {
      this.broadcaster?.emitQueueUpdated(input.roomId, snapshot.version, snapshot.queue);
    }

    return {
      created: txResult.created,
      request: txResult.item,
      snapshot,
    };
  }

  async cancelRequest(params: {
    roomId: string;
    participantId: string;
    requestId: string;
  }): Promise<RoomSnapshot> {
    const now = this.now();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, params.roomId);

      if (room.status === "ENDED" || room.expires_at.getTime() <= now.getTime()) {
        throw new AppError(409, "ROOM_ENDED", "Room has ended");
      }

      const participant = await tx.participant.findUnique({
        where: { id: params.participantId },
        select: { roomId: true, connectionState: true },
      });
      if (!participant || participant.roomId !== params.roomId) {
        throw new AppError(401, "UNAUTHORIZED", "Participant not found in this room");
      }
      if (
        participant.connectionState === "REMOVED" ||
        participant.connectionState === "BANNED"
      ) {
        throw new AppError(403, "PARTICIPANT_REMOVED", "Participant has been removed from this room");
      }

      const target = await tx.speakerRequest.findFirst({
        where: { id: params.requestId, roomId: params.roomId },
      });
      if (!target) {
        throw new AppError(404, "REQUEST_NOT_FOUND", "Queue request not found");
      }
      if (target.participantId !== params.participantId) {
        throw new AppError(403, "FORBIDDEN", "You may only cancel your own queue request");
      }
      if (target.status === "CANCELLED") {
        return { changed: false, clearedSpotlight: false };
      }
      if (target.status !== "QUEUED") {
        throw new AppError(
          409,
          "REQUEST_NOT_ACTIONABLE",
          "Only queued requests can be cancelled"
        );
      }

      const clearedSpotlight = room.spotlight_request_id === target.id;

      await tx.speakerRequest.update({
        where: { id: target.id },
        data: {
          status: "CANCELLED",
          resolvedAt: now,
        },
      });

      await tx.room.update({
        where: { id: params.roomId },
        data: {
          ...(clearedSpotlight ? { spotlightRequestId: null } : {}),
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: params.roomId,
          actorType: "PARTICIPANT",
          actorId: params.participantId,
          action: "QUEUE_REQUEST_CANCELLED",
          subjectId: target.id,
          metadata: { requestType: target.requestType },
        },
      });

      return { changed: true, clearedSpotlight };
    });

    const snapshot = await this.getSnapshot(params.roomId);
    if (outcome.changed) {
      this.broadcaster?.emitQueueUpdated(params.roomId, snapshot.version, snapshot.queue);
      if (outcome.clearedSpotlight) {
        this.broadcaster?.emitSpotlightUpdated(params.roomId, snapshot.version, null);
      }
    }
    return snapshot;
  }

  async rejectRequest(params: {
    roomId: string;
    requestId: string;
    idempotencyKey: string;
    reason?: string;
  }): Promise<RoomSnapshot> {
    const now = this.now();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, params.roomId);
      if (room.status === "ENDED") {
        throw new AppError(409, "ROOM_ENDED", "Room has already ended");
      }

      const target = await tx.speakerRequest.findFirst({
        where: { id: params.requestId, roomId: params.roomId },
      });
      if (!target) {
        throw new AppError(404, "REQUEST_NOT_FOUND", "Queue request not found");
      }
      if (target.status === "REJECTED") {
        return { changed: false, clearedSpotlight: false };
      }
      if (target.status !== "QUEUED") {
        throw new AppError(
          409,
          "REQUEST_NOT_ACTIONABLE",
          "Only queued requests can be rejected"
        );
      }

      const clearedSpotlight = room.spotlight_request_id === target.id;

      await tx.speakerRequest.update({
        where: { id: target.id },
        data: {
          status: "REJECTED",
          rejectionReason: params.reason ?? null,
          resolvedAt: now,
        },
      });

      await tx.room.update({
        where: { id: params.roomId },
        data: {
          ...(clearedSpotlight ? { spotlightRequestId: null } : {}),
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: params.roomId,
          actorType: "HOST",
          actorId: null,
          action: "QUEUE_REQUEST_REJECTED",
          subjectId: target.id,
          metadata: {
            idempotencyKey: params.idempotencyKey,
            ...(params.reason ? { reason: params.reason } : {}),
          },
        },
      });

      return { changed: true, clearedSpotlight };
    });

    const snapshot = await this.getSnapshot(params.roomId);
    if (outcome.changed) {
      this.broadcaster?.emitQueueUpdated(params.roomId, snapshot.version, snapshot.queue);
      if (outcome.clearedSpotlight) {
        this.broadcaster?.emitSpotlightUpdated(params.roomId, snapshot.version, null);
      }
    }
    return snapshot;
  }

  async completeTextRequest(params: {
    roomId: string;
    requestId: string;
    idempotencyKey: string;
  }): Promise<RoomSnapshot> {
    const now = this.now();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, params.roomId);
      if (room.status === "ENDED") {
        throw new AppError(409, "ROOM_ENDED", "Room has already ended");
      }

      const target = await tx.speakerRequest.findFirst({
        where: { id: params.requestId, roomId: params.roomId },
      });
      if (!target) {
        throw new AppError(404, "REQUEST_NOT_FOUND", "Queue request not found");
      }
      if (target.requestType !== "TEXT") {
        throw new AppError(
          409,
          "REQUEST_NOT_ACTIONABLE",
          "Only text questions can be marked completed via this endpoint"
        );
      }
      if (target.status === "COMPLETED") {
        return { changed: false, clearedSpotlight: false };
      }
      if (target.status !== "QUEUED") {
        throw new AppError(
          409,
          "REQUEST_NOT_ACTIONABLE",
          "Only queued text questions can be marked completed"
        );
      }

      const clearedSpotlight = room.spotlight_request_id === target.id;

      await tx.speakerRequest.update({
        where: { id: target.id },
        data: {
          status: "COMPLETED",
          resolvedAt: now,
        },
      });

      await tx.room.update({
        where: { id: params.roomId },
        data: {
          ...(clearedSpotlight ? { spotlightRequestId: null } : {}),
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: params.roomId,
          actorType: "HOST",
          actorId: null,
          action: "TEXT_QUESTION_COMPLETED",
          subjectId: target.id,
          metadata: { idempotencyKey: params.idempotencyKey },
        },
      });

      return { changed: true, clearedSpotlight };
    });

    const snapshot = await this.getSnapshot(params.roomId);
    if (outcome.changed) {
      this.broadcaster?.emitQueueUpdated(params.roomId, snapshot.version, snapshot.queue);
      if (outcome.clearedSpotlight) {
        this.broadcaster?.emitSpotlightUpdated(params.roomId, snapshot.version, null);
      }
    }
    return snapshot;
  }
}
