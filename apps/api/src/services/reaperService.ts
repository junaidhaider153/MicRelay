import type { SessionEndReason } from "@micrelay/contracts";
import type { Logger } from "pino";
import type { RoomPolicy } from "../config/policy.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import type { ModerationService } from "./moderationService.js";

export interface ReaperServiceDeps {
  prisma: PrismaClient;
  moderationService: ModerationService;
  policy: RoomPolicy;
  logger: Logger;
  isParticipantConnected: (participantId: string) => boolean;
  reaperIntervalMsOverride?: number;
  disconnectCutMsOverride?: number;
  nowMs?: () => number;
}

interface DisconnectRecord {
  roomId: string;
  sinceMs: number;
}

async function waitBounded(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    const timer = new Promise<void>((resolve) => {
      handle = setTimeout(() => resolve(), timeoutMs);
    });
    await Promise.race([promise.catch(() => undefined), timer]);
  } finally {
    if (handle !== undefined) {
      clearTimeout(handle);
    }
  }
}

/**
 * Enforces persisted speaker deadlines (`arm_deadline_at`, `slot_deadline_at`, disconnect cut),
 * retries fail-closed `REVOKING` rooms preserving their intended `endReason`, reconciles orphaned
 * sessions on boot (`SERVER_RECOVERY`), and runs zero idle queries so serverless Postgres can sleep
 * (docs/TDD.md §2.6, docs/TRD.md §9).
 */
export class ReaperService {
  private readonly prisma: PrismaClient;
  private readonly moderationService: ModerationService;
  private readonly logger: Logger;
  private readonly isParticipantConnected: (participantId: string) => boolean;
  private readonly reaperIntervalMs: number;
  private readonly disconnectCutMs: number;
  private readonly nowMs: () => number;

  private readonly trackedRooms = new Set<string>();
  private readonly revokingEndReasons = new Map<string, SessionEndReason>();
  private readonly disconnectedSince = new Map<string, DisconnectRecord>();

  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private inFlightTick: Promise<void> | null = null;
  private shuttingDown = false;

  constructor(deps: ReaperServiceDeps) {
    this.prisma = deps.prisma;
    this.moderationService = deps.moderationService;
    this.logger = deps.logger;
    this.isParticipantConnected = deps.isParticipantConnected;
    this.reaperIntervalMs = deps.reaperIntervalMsOverride ?? deps.policy.speaking.reaper_interval_ms;
    this.disconnectCutMs =
      deps.disconnectCutMsOverride ?? deps.policy.speaking.disconnect_cut_seconds * 1000;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  get isRunning(): boolean {
    return this.intervalHandle !== null;
  }

  get trackedRoomCount(): number {
    return this.trackedRooms.size;
  }

  trackRoom(roomId: string): void {
    if (this.shuttingDown) return;
    this.trackedRooms.add(roomId);
    if (this.intervalHandle === null) {
      this.intervalHandle = setInterval(() => {
        void this.tick();
      }, this.reaperIntervalMs);
    }
  }

  trackRevokingRoom(roomId: string, reason: SessionEndReason): void {
    if (this.shuttingDown) return;
    this.revokingEndReasons.set(roomId, reason);
    this.trackRoom(roomId);
  }

  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  /**
   * Boot-time reconciliation (TDD §2.6, TRD §9.3):
   * Closes every open speaking_session (`ended_at IS NULL`) and every `REVOKING` room via the
   * fail-closed cut flow with `SERVER_RECOVERY`. Leaves idle `OPEN` and `ENDED` rooms untouched.
   */
  async boot(): Promise<void> {
    const [openSessions, revokingRooms] = await Promise.all([
      this.prisma.speakingSession.findMany({
        where: { endedAt: null },
        select: { roomId: true },
      }),
      this.prisma.room.findMany({
        where: { status: "REVOKING" },
        select: { id: true },
      }),
    ]);

    const affectedRoomIds = new Set<string>();
    for (const s of openSessions) affectedRoomIds.add(s.roomId);
    for (const r of revokingRooms) affectedRoomIds.add(r.id);

    for (const roomId of affectedRoomIds) {
      try {
        await this.moderationService.endActiveSession({
          roomId,
          reason: "SERVER_RECOVERY",
          actorType: "SYSTEM",
          actorId: null,
        });
        this.revokingEndReasons.delete(roomId);
      } catch (err) {
        this.logger.warn(
          { err, roomId },
          "Boot recovery SFU revoke failed; keeping room fail-closed in REVOKING for reaper retry"
        );
        this.trackRevokingRoom(roomId, "SERVER_RECOVERY");
      }
    }
  }

  async tick(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.inFlightTick) {
      return this.inFlightTick;
    }

    const roomIdsToInspect = Array.from(this.trackedRooms);
    if (roomIdsToInspect.length === 0) {
      this.stop();
      return;
    }

    const run = this.executeTick(roomIdsToInspect).finally(() => {
      this.inFlightTick = null;
      if (this.trackedRooms.size === 0) {
        this.stop();
      }
    });

    this.inFlightTick = run;
    return run;
  }

  private async executeTick(roomIdsToInspect: readonly string[]): Promise<void> {
    try {
      const inspectedSet = new Set(roomIdsToInspect);
      const now = this.nowMs();

      const [rooms, openSessions] = await Promise.all([
        this.prisma.room.findMany({
          where: { id: { in: [...roomIdsToInspect] } },
          select: { id: true, status: true },
        }),
        this.prisma.speakingSession.findMany({
          where: { roomId: { in: [...roomIdsToInspect] }, endedAt: null },
          select: {
            id: true,
            roomId: true,
            participantId: true,
            armDeadlineAt: true,
            trackLiveAt: true,
            slotDeadlineAt: true,
          },
        }),
      ]);

      const roomStatusById = new Map(rooms.map((r) => [r.id, r.status]));
      const activeSessionIds = new Set(openSessions.map((s) => s.id));
      const roomsWithOpenSession = new Set(openSessions.map((s) => s.roomId));

      // Prune disconnect timestamps for inspected rooms whose sessions are no longer active.
      for (const [sessionId, rec] of this.disconnectedSince.entries()) {
        if (inspectedSet.has(rec.roomId) && !activeSessionIds.has(sessionId)) {
          this.disconnectedSince.delete(sessionId);
        }
      }

      // 1. Evaluate all open speaking sessions in inspected rooms.
      for (const session of openSessions) {
        if (this.shuttingDown) return;

        const roomStatus = roomStatusById.get(session.roomId);
        let reasonToEnd: SessionEndReason | null = null;

        if (roomStatus === "REVOKING") {
          reasonToEnd = this.revokingEndReasons.get(session.roomId) ?? "SERVER_RECOVERY";
        } else if (session.trackLiveAt === null && now > session.armDeadlineAt.getTime()) {
          reasonToEnd = "GRACE_EXPIRED";
        } else if (session.slotDeadlineAt !== null && now > session.slotDeadlineAt.getTime()) {
          reasonToEnd = "TIMEOUT";
        } else if (!this.isParticipantConnected(session.participantId)) {
          const existing = this.disconnectedSince.get(session.id);
          if (!existing) {
            this.disconnectedSince.set(session.id, { roomId: session.roomId, sinceMs: now });
          } else if (now - existing.sinceMs >= this.disconnectCutMs) {
            reasonToEnd = "DISCONNECT";
          }
        } else {
          this.disconnectedSince.delete(session.id);
        }

        if (reasonToEnd) {
          try {
            await this.moderationService.endActiveSession({
              roomId: session.roomId,
              reason: reasonToEnd,
              actorType: "SYSTEM",
              actorId: null,
            });
            this.disconnectedSince.delete(session.id);
            this.revokingEndReasons.delete(session.roomId);
          } catch (err) {
            this.revokingEndReasons.set(session.roomId, reasonToEnd);
            this.logger.warn(
              { err, roomId: session.roomId, sessionId: session.id, reason: reasonToEnd },
              "Reaper fail-closed endActiveSession failed; will retry on next tick"
            );
          }
        }
      }

      // 2. Retry any inspected REVOKING room with no remaining open session.
      for (const room of rooms) {
        if (this.shuttingDown) return;
        if (room.status === "REVOKING" && !roomsWithOpenSession.has(room.id)) {
          const reason = this.revokingEndReasons.get(room.id) ?? "SERVER_RECOVERY";
          try {
            await this.moderationService.endActiveSession({
              roomId: room.id,
              reason,
              actorType: "SYSTEM",
              actorId: null,
            });
            this.revokingEndReasons.delete(room.id);
          } catch (err) {
            this.logger.warn(
              { err, roomId: room.id, reason },
              "Reaper failed to heal orphaned REVOKING room; will retry"
            );
          }
        }
      }

      // 3. Remove ONLY inspected rooms that now have no open session and are not REVOKING.
      const [stillActiveSessions, stillRevokingRooms] = await Promise.all([
        this.prisma.speakingSession.findMany({
          where: { roomId: { in: [...roomIdsToInspect] }, endedAt: null },
          select: { roomId: true },
        }),
        this.prisma.room.findMany({
          where: { id: { in: [...roomIdsToInspect] }, status: "REVOKING" },
          select: { id: true },
        }),
      ]);

      const stillNeeded = new Set<string>();
      for (const s of stillActiveSessions) stillNeeded.add(s.roomId);
      for (const r of stillRevokingRooms) stillNeeded.add(r.id);

      for (const roomId of roomIdsToInspect) {
        if (!stillNeeded.has(roomId)) {
          this.trackedRooms.delete(roomId);
          this.revokingEndReasons.delete(roomId);
        }
      }
    } catch (err) {
      this.logger.error({ err }, "Reaper tick failed unexpectedly");
    }
  }

  /**
   * Graceful shutdown (TRD §9.4):
   * Stops interval, waits for any in-flight tick, and cuts all open speaking sessions
   * with `SERVER_RECOVERY` inside a bounded deadline so an unreachable SFU never hangs SIGTERM.
   */
  async shutdown(maxWaitMs = 5_000): Promise<void> {
    this.shuttingDown = true;
    this.stop();

    const deadlineMs = Date.now() + Math.max(200, maxWaitMs);

    if (this.inFlightTick) {
      await waitBounded(this.inFlightTick, deadlineMs - Date.now());
    }

    const reconcileAll = async () => {
      try {
        const openSessions = await this.prisma.speakingSession.findMany({
          where: { endedAt: null },
          select: { roomId: true },
        });
        const uniqueRoomIds = new Set(openSessions.map((s) => s.roomId));

        for (const roomId of uniqueRoomIds) {
          if (Date.now() >= deadlineMs) break;
          try {
            await this.moderationService.endActiveSession({
              roomId,
              reason: "SERVER_RECOVERY",
              actorType: "SYSTEM",
              actorId: null,
            });
          } catch (err) {
            this.logger.warn(
              { err, roomId },
              "Shutdown speaker revocation failed; leaving room fail-closed in REVOKING for next boot"
            );
          }
        }
      } catch (err) {
        this.logger.error({ err }, "Error querying open sessions during shutdown");
      }
    };

    await waitBounded(reconcileAll(), deadlineMs - Date.now());

    this.trackedRooms.clear();
    this.revokingEndReasons.clear();
    this.disconnectedSince.clear();
  }
}
