import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { parseEnv } from "../config/env.js";
import { createLogger } from "../lib/logger.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("GET /api/v1/health and SPA fallback", () => {
  it("returns ok health status without leaking secrets", async () => {
    const env = parseEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      SERVE_WEB: "false",
      LIVEKIT_URL: "wss://example.livekit.cloud",
      LIVEKIT_API_KEY: "test-key",
      LIVEKIT_API_SECRET: "super-secret-value",
    });
    const app = createApp({ env, logger: createLogger("silent") });

    const res = await request(app).get("/api/v1/health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      env: "test",
      database: { status: "not_connected", configured: false },
      livekit: { configured: true },
    });
    expect(JSON.stringify(res.body)).not.toContain("super-secret-value");
    expect(JSON.stringify(res.body)).not.toContain("test-key");
  });

  it("returns JSON 404 for unknown /api/* routes even when SERVE_WEB=true", async () => {
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), "micrelay-web-dist-"));
    tempDirs.push(webDist);
    fs.writeFileSync(path.join(webDist, "index.html"), "<!doctype html><div id='root'>SPA</div>");

    const env = parseEnv({
      NODE_ENV: "production",
      LOG_LEVEL: "silent",
      SERVE_WEB: "true",
    });
    const app = createApp({ env, logger: createLogger("silent"), webDistDir: webDist });

    const api404 = await request(app).get("/api/v1/does-not-exist");
    expect(api404.status).toBe(404);
    expect(api404.headers["content-type"]).toContain("application/json");
    expect(api404.body).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "API route not found",
      },
    });

    const spaRoute = await request(app).get("/poc/host");
    expect(spaRoute.status).toBe(200);
    expect(spaRoute.headers["content-type"]).toContain("text/html");
    expect(spaRoute.text).toContain("SPA");
  });

  it("reports live DB connected (200) and degraded (503) without leaking DATABASE_URL", async () => {
    const secretDbUrl = "postgresql://micrelay:super_secret_pw@localhost:5432/micrelay";
    const env = parseEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      DATABASE_URL: secretDbUrl,
    });

    const healthyApp = createApp({
      env,
      logger: createLogger("silent"),
      checkDatabaseHealth: async () => Promise.resolve(true),
    });
    const okRes = await request(healthyApp).get("/api/v1/health");
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({
      status: "ok",
      database: { status: "connected", configured: true },
    });
    expect(JSON.stringify(okRes.body)).not.toContain("super_secret_pw");

    const degradedApp = createApp({
      env,
      logger: createLogger("silent"),
      checkDatabaseHealth: async () => Promise.resolve(false),
    });
    const errRes = await request(degradedApp).get("/api/v1/health");
    expect(errRes.status).toBe(503);
    expect(errRes.body).toMatchObject({
      status: "degraded",
      database: { status: "error", configured: true },
    });
    expect(JSON.stringify(errRes.body)).not.toContain("super_secret_pw");
  });
});
