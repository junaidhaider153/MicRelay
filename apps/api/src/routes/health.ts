import { Router } from "express";
import { getServiceReadiness, type ApiEnv } from "../config/env.js";

export const APP_VERSION = "1.4.0";

export type DatabaseHealthCheck = () => Promise<boolean>;

export function createHealthRouter(
  env: ApiEnv,
  checkDatabaseHealth?: DatabaseHealthCheck
): Router {
  const router = Router();

  router.get("/health", async (_req, res) => {
    const readiness = getServiceReadiness(env);

    let dbStatus: "connected" | "not_connected" | "error" = "not_connected";
    let httpStatus = 200;
    let overallStatus: "ok" | "degraded" = "ok";

    if (checkDatabaseHealth) {
      let healthy = false;
      try {
        healthy = await checkDatabaseHealth();
      } catch {
        healthy = false;
      }
      if (healthy) {
        dbStatus = "connected";
      } else {
        dbStatus = "error";
        httpStatus = 503;
        overallStatus = "degraded";
      }
    }

    res.status(httpStatus).json({
      status: overallStatus,
      version: APP_VERSION,
      env: env.NODE_ENV,
      database: {
        status: dbStatus,
        configured: Boolean(checkDatabaseHealth) || readiness.databaseConfigured,
      },
      livekit: {
        configured: readiness.livekitConfigured,
      },
      serverTime: new Date().toISOString(),
    });
  });

  return router;
}
