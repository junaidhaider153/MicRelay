import type { ActiveSpeaker, RoomSnapshot, SessionEndReason } from "@micrelay/contracts";
import type { Logger } from "pino";
import type { RoomPolicy } from "../config/policy.js";
import { isUniqueConstraintError } from "../db/prisma.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import type { RoomBroadcaster } from "../realtime/socketGateway.js";
import {
  MediaServiceError,
  listenerMediaIdentity,
  speakerIdentity,
  type IMediaService,
  type MediaGrantResult,
} from "./media/MediaService.js";

export interface ModerationServiceDeps {
  prisma: PrismaClient;
  mediaService: IMediaService;
  policy: RoomPolicy;
  getSnapshot: (roomId: string) => Promise<RoomSnapshot>;
  logger?: Logger;
  broadcaster?: RoomBroadcaster;
  onSessionActivated?: (roomId: string, sessionId: string) => void;
  onRevokeFailed?: (roomId: string, reason: SessionEndReason) => void;
  onParticipantRemoved?: (roomId: string, participantId: string) => void;
  onRoomEnded?: (roomId: string) => void;
  nowMs?: () => number;
  /** Test-only hook (TESTING_STRATEGY.md §2.6): skips FOR UPDATE to prove Layer 2 DB index alone enforces mutex. */
  skipRowLockForTest?: boolean;
}

export interface ApproveRequestInput {
  roomId: string;
  requestId: string;
  idempotencyKey: string;
}

export interface ApproveRequestResult {
  session: ActiveSpeaker;
  snapshot: RoomSnapshot;
}

export interface EndActiveSessionInput {
  roomId: string;
  reason: SessionEndReason;
  actorType: "HOST" | "PARTICIPANT" | "SYSTEM";
  actorId?: string | null;
  expectedParticipantId?: string;
  expectedSessionId?: string;
  idempotencyKey?: string;
}

export interface RemoveParticipantInput {
  roomId: string;
  participantId: string;
  idempotencyKey: string;
  ban: boolean;
}

function auditActionForEndReason(reason: SessionEndReason): string {
  switch (reason) {
    case "HOST_CUT":
      return "SPEAKER_CUT";
    case "PARTICIPANT_FINISHED":
      return "SPEAKER_FINISHED";
    case "PARTICIPANT_REMOVED":
      return "SPEAKER_REMOVED";
    case "ROOM_ENDED":
      return "ROOM_ENDED";
    case "TIMEOUT":
      return "SPEAKER_TIMEOUT";
    case "GRACE_EXPIRED":
      return "SPEAKER_GRACE_EXPIRED";
    case "DISCONNECT":
      return "SPEAKER_DISCONNECTED";
    case "SERVER_RECOVERY":
      return "SPEAKER_SERVER_RECOVERY";
    case "MEDIA_GRANT_FAILED":
    default:
      return "SPEAKER_MEDIA_GRANT_FAILED";
  }
}

async function runWithTimeout<T>(fn: () => Promise<T>, timeoutMs: number): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      handle = setTimeout(() => {
        reject(new Error(`SFU revocation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return await Promise.race([fn(), timeoutPromise]);
  } finally {
    if (handle !== undefined) {
      clearTimeout(handle);
    }
  }
}

interface LockedRoomRow {
  id: string;
  status: "OPEN" | "REVOKING" | "ENDED";
  locked: boolean;
  active_speaker_id: string | null;
  livekit_room_name: string;
  max_slot_seconds: number;
  version: number;
  expires_at: Date;
}

interface LockedRequestRow {
  id: string;
  room_id: string;
  participant_id: string;
  request_type: "VOICE" | "TEXT";
  status:
    | "QUEUED"
    | "APPROVED"
    | "SPEAKING"
    | "COMPLETED"
    | "REJECTED"
    | "CANCELLED"
    | "REMOVED";
}

export class ModerationService {
  private readonly prisma: PrismaClient;
  private readonly mediaService: IMediaService;
  private readonly policy: RoomPolicy;
  private readonly getSnapshot: (roomId: string) => Promise<RoomSnapshot>;
  private readonly logger?: Logger;
  private broadcaster?: RoomBroadcaster;
  private onSessionActivated?: (roomId: string, sessionId: string) => void;
  private onRevokeFailed?: (roomId: string, reason: SessionEndReason) => void;
  private readonly onParticipantRemoved?: (roomId: string, participantId: string) => void;
  private readonly onRoomEnded?: (roomId: string) => void;
  private readonly nowMs: () => number;
  private readonly skipRowLockForTest: boolean;

  private readonly inFlightEnds = new Map<string, Promise<RoomSnapshot>>();

  constructor(deps: ModerationServiceDeps) {
    this.prisma = deps.prisma;
    this.mediaService = deps.mediaService;
    this.policy = deps.policy;
    this.getSnapshot = deps.getSnapshot;
    this.logger = deps.logger;
    this.broadcaster = deps.broadcaster;
    this.onSessionActivated = deps.onSessionActivated;
    this.onRevokeFailed = deps.onRevokeFailed;
    this.onParticipantRemoved = deps.onParticipantRemoved;
    this.onRoomEnded = deps.onRoomEnded;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.skipRowLockForTest = deps.skipRowLockForTest ?? false;
  }

  setBroadcaster(broadcaster: RoomBroadcaster): void {
    this.broadcaster = broadcaster;
  }

  setOnSessionActivated(callback: (roomId: string, sessionId: string) => void): void {
    this.onSessionActivated = callback;
  }

  setOnRevokeFailed(callback: (roomId: string, reason: SessionEndReason) => void): void {
    this.onRevokeFailed = callback;
  }

  /** Drains any in-flight per-room end flows before server shutdown/teardown completes. */
  async waitForIdle(): Promise<void> {
    while (this.inFlightEnds.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightEnds.values()));
    }
  }

  private now(): Date {
    return new Date(this.nowMs());
  }

  private async lockRoom(
    tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
    roomId: string
  ): Promise<LockedRoomRow> {
    const rows = this.skipRowLockForTest
      ? await tx.$queryRaw<LockedRoomRow[]>`
          SELECT id, status, locked, active_speaker_id, livekit_room_name, max_slot_seconds, version, expires_at
          FROM rooms
          WHERE id = ${roomId}::uuid
        `
      : await tx.$queryRaw<LockedRoomRow[]>`
          SELECT id, status, locked, active_speaker_id, livekit_room_name, max_slot_seconds, version, expires_at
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

  private async lockRequest(
    tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
    roomId: string,
    requestId: string
  ): Promise<LockedRequestRow> {
    const rows = this.skipRowLockForTest
      ? await tx.$queryRaw<LockedRequestRow[]>`
          SELECT id, room_id, participant_id, request_type, status
          FROM speaker_requests
          WHERE id = ${requestId}::uuid AND room_id = ${roomId}::uuid
        `
      : await tx.$queryRaw<LockedRequestRow[]>`
          SELECT id, room_id, participant_id, request_type, status
          FROM speaker_requests
          WHERE id = ${requestId}::uuid AND room_id = ${roomId}::uuid
          FOR UPDATE
        `;

    const reqRow = rows[0];
    if (!reqRow) {
      throw new AppError(404, "REQUEST_NOT_FOUND", "Speaker request not found in this room");
    }
    return reqRow;
  }

  /**
   * Atomic three-layer single-speaker mutex approval flow (ADR-004, TDD §2.2):
   * 1. `rooms FOR UPDATE` + `(roomId, idempotencyKey)` replay check BEFORE active-speaker check.
   * 2. Partial unique index `one_active_speaker_per_room` mapped `23505`/`P2002` -> `409 ACTIVE_SPEAKER_EXISTS`.
   * 3. Post-commit `MediaService.createSpeakerPublishToken()` with compensating tx on fresh-grant failure.
   * 4. Private `speaker:grant` ONLY to `participant:<id>` + public `speaker:approved` (zero token fields) to `room:<id>`.
   */
  async approveRequest(input: ApproveRequestInput): Promise<ApproveRequestResult> {
    const now = this.now();

    const txResult = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, input.roomId);

      // Idempotency check INSIDE rooms FOR UPDATE before checking active_speaker_id.
      const existing = await tx.speakingSession.findUnique({
        where: {
          roomId_idempotencyKey: {
            roomId: input.roomId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: {
          participant: {
            select: {
              id: true,
              displayName: true,
              seatLabel: true,
              livekitIdentity: true,
              connectionState: true,
            },
          },
        },
      });

      if (existing) {
        if (existing.requestId !== input.requestId) {
          throw new AppError(
            409,
            "REQUEST_NOT_ACTIONABLE",
            "idempotencyKey was already used for a different speaker request"
          );
        }
        if (existing.endedAt !== null) {
          throw new AppError(
            409,
            "REQUEST_NOT_ACTIONABLE",
            "Speaking session for this idempotencyKey has already ended"
          );
        }
        if (
          existing.participant.connectionState === "REMOVED" ||
          existing.participant.connectionState === "BANNED"
        ) {
          throw new AppError(
            403,
            "PARTICIPANT_REMOVED",
            "Participant has been removed from this room"
          );
        }
        if (room.status !== "OPEN") {
          throw new AppError(
            409,
            room.status === "REVOKING" ? "ROOM_REVOKING" : "ROOM_ENDED",
            room.status === "REVOKING"
              ? "Room is currently revoking the active speaker"
              : "Room has ended"
          );
        }

        return {
          isReplay: true,
          sessionId: existing.id,
          startedAt: existing.startedAt,
          armDeadlineAt: existing.armDeadlineAt,
          trackLiveAt: existing.trackLiveAt,
          slotDeadlineAt: existing.slotDeadlineAt,
          livekitRoomName: room.livekit_room_name,
          maxSlotSeconds: room.max_slot_seconds,
          roomVersion: room.version,
          participant: existing.participant,
        };
      }

      if (room.status === "REVOKING") {
        throw new AppError(409, "ROOM_REVOKING", "Room is currently revoking the active speaker");
      }
      if (room.status === "ENDED" || room.expires_at.getTime() <= now.getTime()) {
        throw new AppError(409, "ROOM_ENDED", "Room has ended");
      }
      // Note: `room.locked` pauses new joins/requests only; queued requests may still be approved.

      if (!this.skipRowLockForTest && room.active_speaker_id !== null) {
        throw new AppError(
          409,
          "ACTIVE_SPEAKER_EXISTS",
          "Another participant is already authorized to speak in this room"
        );
      }

      const requestRow = await this.lockRequest(tx, input.roomId, input.requestId);
      if (requestRow.request_type !== "VOICE" || requestRow.status !== "QUEUED") {
        throw new AppError(
          409,
          "REQUEST_NOT_ACTIONABLE",
          "Only queued voice requests can be approved to speak"
        );
      }

      const participant = await tx.participant.findUnique({
        where: { id: requestRow.participant_id },
        select: {
          id: true,
          roomId: true,
          displayName: true,
          seatLabel: true,
          livekitIdentity: true,
          connectionState: true,
        },
      });
      if (!participant || participant.roomId !== input.roomId) {
        throw new AppError(404, "REQUEST_NOT_FOUND", "Request participant not found");
      }
      if (
        participant.connectionState === "REMOVED" ||
        participant.connectionState === "BANNED"
      ) {
        throw new AppError(
          403,
          "PARTICIPANT_REMOVED",
          "Participant has been removed from this room"
        );
      }
      if (participant.connectionState !== "CONNECTED") {
        throw new AppError(
          409,
          "PARTICIPANT_NOT_CONNECTED",
          "Participant must be connected before being approved to speak"
        );
      }

      const armDeadlineAt = new Date(
        now.getTime() + this.policy.speaking.approval_grace_seconds * 1000
      );

      let createdSession;
      try {
        createdSession = await tx.speakingSession.create({
          data: {
            roomId: input.roomId,
            participantId: participant.id,
            requestId: requestRow.id,
            idempotencyKey: input.idempotencyKey,
            startedAt: now,
            armDeadlineAt,
            endedAt: null,
          },
        });
      } catch (err) {
        if (isUniqueConstraintError(err, "one_active_speaker_per_room")) {
          throw new AppError(
            409,
            "ACTIVE_SPEAKER_EXISTS",
            "Another participant is already authorized to speak in this room"
          );
        }
        throw err;
      }

      await tx.speakerRequest.update({
        where: { id: requestRow.id },
        data: { status: "APPROVED" },
      });

      const updatedRoom = await tx.room.update({
        where: { id: input.roomId },
        data: {
          activeSpeakerId: participant.id,
          version: { increment: 1 },
          lastActivityAt: now,
        },
        select: { version: true },
      });

      await tx.auditLog.create({
        data: {
          roomId: input.roomId,
          actorType: "HOST",
          actorId: null,
          action: "SPEAKER_APPROVED",
          subjectId: participant.id,
          metadata: {
            sessionId: createdSession.id,
            requestId: requestRow.id,
            idempotencyKey: input.idempotencyKey,
            armDeadlineAt: armDeadlineAt.toISOString(),
          },
        },
      });

      return {
        isReplay: false,
        sessionId: createdSession.id,
        startedAt: createdSession.startedAt,
        armDeadlineAt: createdSession.armDeadlineAt,
        trackLiveAt: createdSession.trackLiveAt,
        slotDeadlineAt: createdSession.slotDeadlineAt,
        livekitRoomName: room.livekit_room_name,
        maxSlotSeconds: room.max_slot_seconds,
        roomVersion: updatedRoom.version,
        participant: {
          id: participant.id,
          displayName: participant.displayName,
          seatLabel: participant.seatLabel,
          livekitIdentity: participant.livekitIdentity,
        },
      };
    });

    // Post-commit LiveKit speaker publish token grant (per-session identity per ADR-023).
    const lkIdentity = speakerIdentity(txResult.participant.livekitIdentity, txResult.sessionId);
    let mediaGrant: MediaGrantResult;
    try {
      mediaGrant = await this.mediaService.createSpeakerPublishToken(
        txResult.livekitRoomName,
        lkIdentity,
        this.policy.speaking.media_token_ttl_seconds
      );
    } catch (err) {
      // On idempotent replay of an ALREADY-ACTIVE session, NEVER tear down the active speaker!
      if (!txResult.isReplay) {
        await this.compensateMediaGrantFailure({
          roomId: input.roomId,
          sessionId: txResult.sessionId,
          requestId: input.requestId,
          participantId: txResult.participant.id,
        });
      }
      if (err instanceof MediaServiceError) {
        throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
      }
      throw new AppError(503, "MEDIA_UNAVAILABLE", "Media service unavailable");
    }

    const snapshot = await this.getSnapshot(input.roomId);

    this.broadcaster?.emitSpeakerApproved({
      roomId: input.roomId,
      roomStateVersion: snapshot.version,
      sessionId: txResult.sessionId,
      participantId: txResult.participant.id,
      displayName: txResult.participant.displayName,
      seatLabel: txResult.participant.seatLabel,
      maxSlotSeconds: txResult.maxSlotSeconds,
      armDeadlineAt: txResult.armDeadlineAt.toISOString(),
      livekitToken: mediaGrant.token,
      livekitUrl: mediaGrant.livekitUrl,
      tokenExpiresAt: mediaGrant.expiresAt,
    });

    if (!txResult.isReplay) {
      this.broadcaster?.emitQueueUpdated(input.roomId, snapshot.version, snapshot.queue);
      this.onSessionActivated?.(input.roomId, txResult.sessionId);
    }

    const session: ActiveSpeaker = {
      sessionId: txResult.sessionId,
      participantId: txResult.participant.id,
      displayName: txResult.participant.displayName,
      seatLabel: txResult.participant.seatLabel,
      startedAt: txResult.startedAt.toISOString(),
      armDeadlineAt: txResult.armDeadlineAt.toISOString(),
      trackLiveAt: txResult.trackLiveAt ? txResult.trackLiveAt.toISOString() : null,
      slotDeadlineAt: txResult.slotDeadlineAt ? txResult.slotDeadlineAt.toISOString() : null,
    };

    return { session, snapshot };
  }

  private async compensateMediaGrantFailure(params: {
    roomId: string;
    sessionId: string;
    requestId: string;
    participantId: string;
  }): Promise<void> {
    const now = this.now();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM rooms WHERE id = ${params.roomId}::uuid FOR UPDATE
      `;

      await tx.speakingSession.updateMany({
        where: { id: params.sessionId, endedAt: null },
        data: {
          endedAt: now,
          endReason: "MEDIA_GRANT_FAILED",
        },
      });

      await tx.speakerRequest.updateMany({
        where: { id: params.requestId, status: "APPROVED" },
        data: { status: "QUEUED" },
      });

      await tx.room.updateMany({
        where: { id: params.roomId, activeSpeakerId: params.participantId },
        data: {
          activeSpeakerId: null,
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: params.roomId,
          actorType: "SYSTEM",
          actorId: null,
          action: "SPEAKER_MEDIA_GRANT_FAILED",
          subjectId: params.participantId,
          metadata: {
            sessionId: params.sessionId,
            requestId: params.requestId,
          },
        },
      });
    });
  }

  /**
   * Bounded SFU revocation with 1 fast retry within `cut_reconciliation_timeout_ms`.
   * Every timeout handle is cleared in `finally`.
   */
  private async revokeAtSfuWithRetry(livekitRoomName: string, lkIdentity: string): Promise<void> {
    const totalBudgetMs = Math.max(100, this.policy.speaking.cut_reconciliation_timeout_ms);
    const deadlineMs = Date.now() + totalBudgetMs;
    const firstBudgetMs = Math.max(50, Math.floor(totalBudgetMs * 0.65));

    try {
      await runWithTimeout(
        () => this.mediaService.revokeSpeakerPublish(livekitRoomName, lkIdentity),
        firstBudgetMs
      );
      return;
    } catch (firstErr) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 20) {
        throw firstErr;
      }
      await runWithTimeout(
        () => this.mediaService.revokeSpeakerPublish(livekitRoomName, lkIdentity),
        remainingMs
      );
    }
  }

  private sanitizeSfuErrorForLog(err: unknown): Record<string, unknown> {
    if (err instanceof MediaServiceError) {
      return {
        code: err.code,
        operation: err.operation,
        status: err.status,
        upstreamCode: err.upstreamCode,
        message: err.message,
      };
    }
    if (err instanceof Error) {
      return {
        name: err.name,
        message: err.message,
      };
    }
    return { message: "Unknown SFU revocation error" };
  }

  /**
   * Unified fail-closed speaker-end flow (TDD §2.3, ADR-019):
   * Used by host cut, speaker finish, participant remove, room end, and (in T1.7) reaper/boot recovery.
   * - TX 1: `rooms FOR UPDATE` -> set `status = 'REVOKING'` (`locked` untouched).
   * - SFU: `MediaService.revokeSpeakerPublish` (404 = already revoked) with bounded timeout + 1 retry.
   *   On failure: STAY in `REVOKING` (fail closed), log `SPEAKER_REVOKE_FAILED`, alert host, throw 503.
   * - TX 2: close `speaking_sessions`, resolve `speaker_requests`, return room to `OPEN` (or `ENDED`),
   *   clear `active_speaker_id`, write `audit_logs`, commit, then broadcast `speaker:ended` + `queue:updated`.
   */
  async endActiveSession(input: EndActiveSessionInput): Promise<RoomSnapshot> {
    const running = this.inFlightEnds.get(input.roomId);
    if (running) {
      // Cut / timeout / reaper calls join the flow already running; room end, kick and finish run after it.
      const mustRunAfter =
        input.reason === "ROOM_ENDED" ||
        input.reason === "PARTICIPANT_REMOVED" ||
        input.expectedParticipantId !== undefined ||
        input.expectedSessionId !== undefined;
      if (!mustRunAfter) return running;
      await running.catch(() => undefined);
      return this.endActiveSession(input);
    }
    const run = this.runEndActiveSession(input).finally(() => {
      this.inFlightEnds.delete(input.roomId);
    });
    this.inFlightEnds.set(input.roomId, run);
    return run;
  }

  private async runEndActiveSession(input: EndActiveSessionInput): Promise<RoomSnapshot> {
    const now = this.now();

    const tx1 = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, input.roomId);

      const activeSession = await tx.speakingSession.findFirst({
        where: { roomId: input.roomId, endedAt: null },
        include: {
          participant: {
            select: { id: true, livekitIdentity: true },
          },
        },
      });

      if (input.expectedParticipantId) {
        if (!activeSession || activeSession.participantId !== input.expectedParticipantId) {
          throw new AppError(
            403,
            "NOT_ACTIVE_SPEAKER",
            "Only the currently active speaker may finish this speaking turn"
          );
        }
      }

      // MS-08: When scoped to a specific speaking session (e.g., removeParticipant),
      // no-op cleanly if that turn already ended or a different speaker is now active.
      if (input.expectedSessionId) {
        if (!activeSession || activeSession.id !== input.expectedSessionId) {
          return { kind: "NO_OP" as const };
        }
      }

      // Idempotent no-op when no active session and room is already OPEN or ENDED.
      if (!activeSession && room.status !== "REVOKING") {
        if (input.reason === "ROOM_ENDED" && room.status !== "ENDED") {
          await tx.room.update({
            where: { id: input.roomId },
            data: {
              status: "ENDED",
              activeSpeakerId: null,
              spotlightRequestId: null,
              endedAt: now,
              version: { increment: 1 },
              lastActivityAt: now,
            },
          });
          await tx.auditLog.create({
            data: {
              roomId: input.roomId,
              actorType: input.actorType,
              actorId: input.actorId ?? null,
              action: "ROOM_ENDED",
              subjectId: input.roomId,
              metadata: input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {},
            },
          });
          return {
            kind: "ENDED_NO_SPEAKER" as const,
            livekitRoomName: room.livekit_room_name,
          };
        }

        return { kind: "NO_OP" as const };
      }

      // Heal orphaned REVOKING room when no open speaking_session remains.
      if (!activeSession && room.status === "REVOKING") {
        const nextStatus = input.reason === "ROOM_ENDED" ? "ENDED" : "OPEN";
        await tx.room.update({
          where: { id: input.roomId },
          data: {
            status: nextStatus,
            activeSpeakerId: null,
            ...(nextStatus === "ENDED" ? { endedAt: now, spotlightRequestId: null } : {}),
            version: { increment: 1 },
            lastActivityAt: now,
          },
        });
        await tx.auditLog.create({
          data: {
            roomId: input.roomId,
            actorType: input.actorType,
            actorId: input.actorId ?? null,
            action: nextStatus === "ENDED" ? "ROOM_ENDED" : "ROOM_REVOKING_HEALED",
            subjectId: input.roomId,
            metadata: {
              reason: input.reason,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            },
          },
        });
        return nextStatus === "ENDED"
          ? { kind: "ENDED_NO_SPEAKER" as const, livekitRoomName: room.livekit_room_name }
          : { kind: "HEALED" as const };
      }

      // Active session exists: ensure room is in REVOKING (`locked` flag untouched!).
      if (room.status !== "REVOKING") {
        await tx.room.update({
          where: { id: input.roomId },
          data: {
            status: "REVOKING",
            version: { increment: 1 },
            lastActivityAt: now,
          },
        });
      }

      return {
        kind: "REVOKE_ACTIVE" as const,
        livekitRoomName: room.livekit_room_name,
        sessionId: activeSession!.id,
        participantId: activeSession!.participantId,
        participantLivekitIdentity: activeSession!.participant.livekitIdentity,
        requestId: activeSession!.requestId,
      };
    });

    if (tx1.kind === "NO_OP" || tx1.kind === "HEALED") {
      return this.getSnapshot(input.roomId);
    }

    if (tx1.kind === "ENDED_NO_SPEAKER") {
      try {
        await this.mediaService.closeRoom(tx1.livekitRoomName);
      } catch (err) {
        this.logger?.warn(
          { roomId: input.roomId, sfuError: this.sanitizeSfuErrorForLog(err) },
          "LiveKit closeRoom failed after room was marked ENDED; proceeding with room:ended broadcast"
        );
      }
      const snapshot = await this.getSnapshot(input.roomId);
      this.broadcaster?.emitRoomEnded(input.roomId, snapshot.version);
      return snapshot;
    }

    // Step 2: Fail-closed SFU revocation outside transaction.
    const lkIdentity = speakerIdentity(tx1.participantLivekitIdentity, tx1.sessionId);
    try {
      await this.revokeAtSfuWithRetry(tx1.livekitRoomName, lkIdentity);
    } catch (revokeErr) {
      this.logger?.error(
        {
          roomId: input.roomId,
          sessionId: tx1.sessionId,
          reason: input.reason,
          sfuError: this.sanitizeSfuErrorForLog(revokeErr),
        },
        "SFU speaker revocation failed; room remains fail-closed in REVOKING"
      );

      await this.prisma.auditLog
        .create({
          data: {
            roomId: input.roomId,
            actorType: "SYSTEM",
            actorId: null,
            action: "SPEAKER_REVOKE_FAILED",
            subjectId: tx1.participantId,
            metadata: {
              sessionId: tx1.sessionId,
              reason: input.reason,
              ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            },
          },
        })
        .catch(() => undefined);

      this.broadcaster?.emitHostError(
        input.roomId,
        "MEDIA_UNAVAILABLE",
        "CRITICAL: SFU revocation failed. Mute the physical mixer channel, then retry Cut."
      );
      this.onRevokeFailed?.(input.roomId, input.reason);

      throw new AppError(
        503,
        "MEDIA_UNAVAILABLE",
        "Failed to confirm speaker revocation at SFU; room remains fail-closed in REVOKING"
      );
    }

    // Step 3 (TX 2): Close session and return room to OPEN (or ENDED) ONLY after SFU confirmation.
    const endTime = this.now();
    const closedSession = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockRoom(tx, input.roomId);

      const updatedSession = await tx.speakingSession.updateMany({
        where: { id: tx1.sessionId, endedAt: null },
        data: {
          endedAt: endTime,
          endReason: input.reason,
        },
      });

      // Another flow already closed this session: never overwrite newer room state.
      if (updatedSession.count === 0 && input.reason !== "ROOM_ENDED") return false;

      if (tx1.requestId) {
        await tx.speakerRequest.updateMany({
          where: {
            id: tx1.requestId,
            status: { in: ["APPROVED", "SPEAKING", "QUEUED"] },
          },
          data: {
            status: input.reason === "PARTICIPANT_REMOVED" ? "REMOVED" : "COMPLETED",
            resolvedAt: endTime,
          },
        });
      }

      const nextStatus =
        input.reason === "ROOM_ENDED" || current.status === "ENDED" ? "ENDED" : "OPEN";
      await tx.room.update({
        where: { id: input.roomId },
        data: {
          status: nextStatus,
          activeSpeakerId: null,
          ...(nextStatus === "ENDED" ? { endedAt: endTime, spotlightRequestId: null } : {}),
          version: { increment: 1 },
          lastActivityAt: endTime,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: input.roomId,
          actorType: input.actorType,
          actorId: input.actorId ?? null,
          action: auditActionForEndReason(input.reason),
          subjectId: tx1.participantId,
          metadata: {
            sessionId: tx1.sessionId,
            reason: input.reason,
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          },
        },
      });

      return updatedSession.count > 0;
    });

    const snapshot = await this.getSnapshot(input.roomId);

    if (closedSession) {
      this.broadcaster?.emitSpeakerEnded({
        roomId: input.roomId,
        roomStateVersion: snapshot.version,
        sessionId: tx1.sessionId,
        participantId: tx1.participantId,
        endReason: input.reason,
      });
      this.broadcaster?.emitQueueUpdated(input.roomId, snapshot.version, snapshot.queue);
    }

    if (input.reason === "ROOM_ENDED") {
      try {
        await this.mediaService.closeRoom(tx1.livekitRoomName);
      } catch (err) {
        this.logger?.warn(
          { roomId: input.roomId, sfuError: this.sanitizeSfuErrorForLog(err) },
          "LiveKit closeRoom failed after speaker revocation and room ENDED; proceeding with room:ended broadcast"
        );
      }
      this.broadcaster?.emitRoomEnded(input.roomId, snapshot.version);
    }

    return snapshot;
  }

  async cutActiveSpeaker(params: {
    roomId: string;
    idempotencyKey: string;
  }): Promise<RoomSnapshot> {
    return this.endActiveSession({
      roomId: params.roomId,
      reason: "HOST_CUT",
      actorType: "HOST",
      actorId: null,
      idempotencyKey: params.idempotencyKey,
    });
  }

  async finishSpeaking(params: {
    roomId: string;
    participantId: string;
    idempotencyKey: string;
  }): Promise<RoomSnapshot> {
    return this.endActiveSession({
      roomId: params.roomId,
      reason: "PARTICIPANT_FINISHED",
      actorType: "PARTICIPANT",
      actorId: params.participantId,
      expectedParticipantId: params.participantId,
      idempotencyKey: params.idempotencyKey,
    });
  }

  async removeParticipant(input: RemoveParticipantInput): Promise<RoomSnapshot> {
    const target = await this.prisma.participant.findFirst({
      where: { id: input.participantId, roomId: input.roomId },
      include: {
        room: { select: { id: true, livekitRoomName: true, status: true } },
      },
    });

    if (!target) {
      throw new AppError(404, "REQUEST_NOT_FOUND", "Participant not found in this room");
    }
    if (target.room.status === "ENDED") {
      throw new AppError(409, "ROOM_ENDED", "Room has already ended");
    }

    // If target has an active speaking session, fail-closed revoke them FIRST.
    const activeForTarget = await this.prisma.speakingSession.findFirst({
      where: { roomId: input.roomId, participantId: input.participantId, endedAt: null },
      select: { id: true },
    });
    if (activeForTarget) {
      await this.endActiveSession({
        roomId: input.roomId,
        reason: "PARTICIPANT_REMOVED",
        actorType: "HOST",
        actorId: null,
        expectedSessionId: activeForTarget.id,
        idempotencyKey: input.idempotencyKey,
      });
    }

    const now = this.now();
    const nextState = input.ban ? "BANNED" : "REMOVED";

    const txOutcome = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, input.roomId);
      if (room.status === "ENDED") {
        throw new AppError(409, "ROOM_ENDED", "Room has already ended");
      }

      await tx.participant.update({
        where: { id: input.participantId },
        data: {
          connectionState: nextState,
          lastSeenAt: now,
        },
      });

      const participantRequests = await tx.speakerRequest.findMany({
        where: {
          roomId: input.roomId,
          participantId: input.participantId,
          status: { in: ["QUEUED", "APPROVED", "SPEAKING"] },
        },
        select: { id: true },
      });

      if (participantRequests.length > 0) {
        await tx.speakerRequest.updateMany({
          where: {
            roomId: input.roomId,
            participantId: input.participantId,
            status: { in: ["QUEUED", "APPROVED", "SPEAKING"] },
          },
          data: {
            status: "REMOVED",
            resolvedAt: now,
          },
        });
      }

      const roomRow = await tx.room.findUnique({
        where: { id: input.roomId },
        select: { spotlightRequestId: true },
      });
      let clearedSpotlight = false;
      if (roomRow?.spotlightRequestId) {
        const spotOwner = await tx.speakerRequest.findUnique({
          where: { id: roomRow.spotlightRequestId },
          select: { participantId: true },
        });
        if (spotOwner?.participantId === input.participantId) {
          clearedSpotlight = true;
        }
      }

      await tx.room.update({
        where: { id: input.roomId },
        data: {
          ...(clearedSpotlight ? { spotlightRequestId: null } : {}),
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: input.roomId,
          actorType: "HOST",
          actorId: null,
          action: input.ban ? "PARTICIPANT_BANNED" : "PARTICIPANT_REMOVED",
          subjectId: input.participantId,
          metadata: {
            ban: input.ban,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });

      return { clearedSpotlight };
    });

    // Best-effort base-identity + opt-in listener-identity removal
    // (active speaker session identity was already revoked fail-closed above).
    await Promise.all([
      this.mediaService
        .removeParticipant(target.room.livekitRoomName, target.livekitIdentity, {
          revokeToken: true,
        })
        .catch(() => undefined),
      this.mediaService
        .removeParticipant(
          target.room.livekitRoomName,
          listenerMediaIdentity(target.livekitIdentity),
          { revokeToken: true }
        )
        .catch(() => undefined),
    ]);

    // Immediately evict control sockets (suppressing duplicate participant:left & grace timer).
    this.broadcaster?.disconnectParticipant(input.participantId);
    this.onParticipantRemoved?.(input.roomId, input.participantId);

    const snapshot = await this.getSnapshot(input.roomId);
    this.broadcaster?.emitParticipantLeft(
      input.roomId,
      snapshot.version,
      input.participantId,
      snapshot.participantCount
    );
    this.broadcaster?.emitQueueUpdated(input.roomId, snapshot.version, snapshot.queue);
    if (txOutcome.clearedSpotlight) {
      this.broadcaster?.emitSpotlightUpdated(input.roomId, snapshot.version, null);
    }

    return snapshot;
  }

  async endRoom(roomId: string): Promise<RoomSnapshot> {
    const snapshot = await this.endActiveSession({
      roomId,
      reason: "ROOM_ENDED",
      actorType: "HOST",
      actorId: null,
    });
    this.onRoomEnded?.(roomId);
    return snapshot;
  }

  /**
   * Primary "mic armed" confirmation (ADR-024, TDD §2.3b):
   * Called by the authenticated Host Console as soon as `TrackSubscribed` fires for the
   * speaker's audio track. Sets `track_live_at`, starts the slot clock (`slot_deadline_at`),
   * moves request `APPROVED -> SPEAKING`, and broadcasts `speaker:started` + `queue:updated`.
   * Idempotent: duplicate calls return the current snapshot without version bump.
   */
  async ackTrackLive(params: { roomId: string; sessionId: string }): Promise<RoomSnapshot> {
    const now = this.now();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const room = await this.lockRoom(tx, params.roomId);
      if (room.status === "REVOKING") {
        throw new AppError(409, "ROOM_REVOKING", "Room is currently revoking the active speaker");
      }
      if (room.status === "ENDED" || room.expires_at.getTime() <= now.getTime()) {
        throw new AppError(409, "ROOM_ENDED", "Room has ended");
      }

      const session = await tx.speakingSession.findFirst({
        where: { id: params.sessionId, roomId: params.roomId },
      });
      if (!session) {
        throw new AppError(404, "REQUEST_NOT_FOUND", "Speaking session not found in this room");
      }
      if (session.endedAt !== null) {
        throw new AppError(409, "REQUEST_NOT_ACTIONABLE", "Speaking session has already ended");
      }
      if (session.trackLiveAt !== null) {
        return { newlyLive: false as const };
      }

      const slotDeadlineAt = new Date(now.getTime() + room.max_slot_seconds * 1000);

      await tx.speakingSession.update({
        where: { id: session.id },
        data: {
          trackLiveAt: now,
          slotDeadlineAt,
        },
      });

      if (session.requestId) {
        await tx.speakerRequest.updateMany({
          where: { id: session.requestId, status: "APPROVED" },
          data: { status: "SPEAKING" },
        });
      }

      await tx.room.update({
        where: { id: params.roomId },
        data: {
          version: { increment: 1 },
          lastActivityAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          roomId: params.roomId,
          actorType: "HOST",
          actorId: null,
          action: "SPEAKER_TRACK_LIVE",
          subjectId: session.participantId,
          metadata: {
            sessionId: session.id,
            trackLiveAt: now.toISOString(),
            slotDeadlineAt: slotDeadlineAt.toISOString(),
          },
        },
      });

      return {
        newlyLive: true as const,
        sessionId: session.id,
        participantId: session.participantId,
        trackLiveAt: now.toISOString(),
        slotDeadlineAt: slotDeadlineAt.toISOString(),
      };
    });

    const snapshot = await this.getSnapshot(params.roomId);
    if (outcome.newlyLive) {
      this.broadcaster?.emitSpeakerStarted({
        roomId: params.roomId,
        roomStateVersion: snapshot.version,
        sessionId: outcome.sessionId,
        participantId: outcome.participantId,
        trackLiveAt: outcome.trackLiveAt,
        slotDeadlineAt: outcome.slotDeadlineAt,
      });
      this.broadcaster?.emitQueueUpdated(params.roomId, snapshot.version, snapshot.queue);
    }

    return snapshot;
  }
}
