import type { Logger } from "pino";
import type { PrismaClient } from "../generated/prisma/client.js";

export const DEFAULT_PURGE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_INACTIVITY_TTL_MINUTES = 120;

export interface PurgeServiceDeps {
  prisma: PrismaClient;
  logger: Logger;
  inactivityTtlMinutes?: number;
  purgeIntervalMsOverride?: number;
  nowMs?: () => number;
  onRoomPurged?: (roomId: string) => void;
}

/**
 * Data-retention purge job (MR-09 / MS-01 / T4.2):
 * Deletes rooms at boot and then hourly while the server is awake when either:
 * 1. Maximum room lifetime has passed (`expires_at <= now`, default 720m), OR
 * 2. The room has been inactive past `inactivityTtlMinutes` (default 120m) AND has zero
 *    `CONNECTED` participants.
 * PostgreSQL `ON DELETE CASCADE` removes all associated participants (names/seats), text questions,
 * speaking sessions, and audit logs for purged rooms.
 *
 * Safety invariant (ADR-019): NEVER deletes a room that is fail-closed in `REVOKING` or still has
 * an unclosed `speaking_sessions` row (`ended_at IS NULL`).
 */
export class PurgeService {
  private readonly prisma: PrismaClient;
  private readonly logger: Logger;
  private readonly inactivityTtlMinutes: number;
  private readonly purgeIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly onRoomPurged?: (roomId: string) => void;

  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private inFlightPurge: Promise<number> | null = null;
  private stopped = false;

  constructor(deps: PurgeServiceDeps) {
    this.prisma = deps.prisma;
    this.logger = deps.logger;
    this.inactivityTtlMinutes = deps.inactivityTtlMinutes ?? DEFAULT_INACTIVITY_TTL_MINUTES;
    this.purgeIntervalMs = deps.purgeIntervalMsOverride ?? DEFAULT_PURGE_INTERVAL_MS;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.onRoomPurged = deps.onRoomPurged;
  }

  get isRunning(): boolean {
    return this.intervalHandle !== null;
  }

  /**
   * Runs one immediate purge pass (intended for server boot after `ReaperService.boot()`),
   * then schedules recurring hourly sweeps while the server stays awake.
   */
  async start(): Promise<number> {
    this.stopped = false;
    const deletedAtBoot = await this.purgeExpiredRooms();

    if (!this.stopped && this.intervalHandle === null) {
      this.intervalHandle = setInterval(() => {
        void this.purgeExpiredRooms();
      }, this.purgeIntervalMs);
      this.intervalHandle.unref?.();
    }

    return deletedAtBoot;
  }

  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  async purgeExpiredRooms(): Promise<number> {
    if (this.stopped) return 0;
    if (this.inFlightPurge) {
      return this.inFlightPurge;
    }

    const run = this.executePurge().finally(() => {
      this.inFlightPurge = null;
    });
    this.inFlightPurge = run;
    return run;
  }

  private async executePurge(): Promise<number> {
    try {
      const now = new Date(this.nowMs());
      const inactivityCutoff = new Date(
        now.getTime() - this.inactivityTtlMinutes * 60 * 1000
      );
      const safeExpiredWhere = {
        status: { not: "REVOKING" as const },
        speakingSessions: {
          none: { endedAt: null },
        },
        OR: [
          { expiresAt: { lte: now } },
          {
            lastActivityAt: { lte: inactivityCutoff },
            participants: {
              none: { connectionState: "CONNECTED" as const },
            },
          },
        ],
      };

      const candidates = await this.prisma.room.findMany({
        where: safeExpiredWhere,
        select: { id: true },
      });

      if (candidates.length === 0) {
        return 0;
      }

      const candidateIds = candidates.map((r) => r.id);
      const result = await this.prisma.room.deleteMany({
        where: {
          id: { in: candidateIds },
          ...safeExpiredWhere,
        },
      });

      if (result.count > 0) {
        for (const roomId of candidateIds) {
          this.onRoomPurged?.(roomId);
        }
        this.logger.info(
          { purgedRooms: result.count },
          "Purged expired rooms and cascaded room data"
        );
      }

      return result.count;
    } catch (err) {
      if (!this.stopped) {
        this.logger.error({ err }, "Expired-room purge pass failed");
      }
      return 0;
    }
  }

  /** Stops the hourly schedule and drains any in-flight purge query before shutdown completes. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    this.stop();
    if (this.inFlightPurge) {
      await this.inFlightPurge.catch(() => undefined);
    }
  }
}
