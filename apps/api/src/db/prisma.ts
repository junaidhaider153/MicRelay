import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../generated/prisma/client.js";

export interface DatabaseHandle {
  prisma: PrismaClient;
  pool: Pool;
  checkHealth: (timeoutMs?: number) => Promise<boolean>;
  disconnect: () => Promise<void>;
}

export interface CreateDatabaseOptions {
  connectionString: string;
  maxPoolConnections?: number;
}

/**
 * Instantiates a Prisma 7 client backed by `@prisma/adapter-pg` and a bounded `pg.Pool`.
 * Always call `disconnect()` during shutdown/teardown so no open sockets hang Node or Vitest.
 */
export function createDatabase(
  connectionStringOrOptions: string | CreateDatabaseOptions
): DatabaseHandle {
  const options: CreateDatabaseOptions =
    typeof connectionStringOrOptions === "string"
      ? { connectionString: connectionStringOrOptions }
      : connectionStringOrOptions;

  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.maxPoolConnections ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  const adapter = new PrismaPg(pool, { disposeExternalPool: false });
  const prisma = new PrismaClient({ adapter });

  const checkHealth = async (timeoutMs = 2000): Promise<boolean> => {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error("Database health check timed out"));
        }, timeoutMs);
      });

      await Promise.race([pool.query("SELECT 1"), timeoutPromise]);
      return true;
    } catch {
      return false;
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  };

  let disconnected = false;
  const disconnect = async (): Promise<void> => {
    if (disconnected) return;
    disconnected = true;
    try {
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  };

  return {
    prisma,
    pool,
    checkHealth,
    disconnect,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * Extracts the violated unique index / constraint name from either:
 * - a raw `pg` DatabaseError (`code === "23505"`, `constraint`), or
 * - a Prisma 7 `@prisma/adapter-pg` error (`code === "P2002"`, `meta.driverAdapterError.cause.constraint.index` / `meta.target`).
 */
export function getUniqueConstraintName(err: unknown): string | null {
  const rec = asRecord(err);
  if (!rec) return null;

  // Raw node-postgres (`pg`) error
  if (rec.code === "23505") {
    return typeof rec.constraint === "string" ? rec.constraint : null;
  }

  // Prisma 7 + driver adapter P2002 error
  if (rec.code === "P2002") {
    const meta = asRecord(rec.meta);
    if (meta) {
      const driverAdapterError = asRecord(meta.driverAdapterError);
      const cause = asRecord(driverAdapterError?.cause);
      const constraint = asRecord(cause?.constraint);
      if (typeof constraint?.index === "string") {
        return constraint.index;
      }
      if (typeof meta.target === "string") {
        return meta.target;
      }
    }
  }

  return null;
}

/**
 * Checks whether an error is a PostgreSQL unique violation (`23505`) or Prisma `P2002`.
 * When `constraintName` is supplied, matches the exact index/constraint name.
 */
export function isUniqueConstraintError(err: unknown, constraintName?: string): boolean {
  const rec = asRecord(err);
  if (!rec) return false;

  const isUnique = rec.code === "23505" || rec.code === "P2002";
  if (!isUnique) return false;

  if (!constraintName) {
    return true;
  }

  const detectedName = getUniqueConstraintName(err);
  if (detectedName !== null) {
    return detectedName === constraintName;
  }

  // Fallback for Prisma `meta.target` array or error message containing the exact index name
  if (rec.code === "P2002") {
    const meta = asRecord(rec.meta);
    if (Array.isArray(meta?.target) && meta.target.includes(constraintName)) {
      return true;
    }
    if (typeof rec.message === "string" && rec.message.includes(constraintName)) {
      return true;
    }
  }

  return false;
}
