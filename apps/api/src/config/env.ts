import { z } from "zod";

const BooleanStringSchema = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => {
    if (typeof value === "boolean") return value;
    if (typeof value !== "string") return false;
    return value.toLowerCase() === "true" || value === "1";
  });

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    PORT: z.coerce.number().int().min(1).max(65535).optional(),
    API_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    PUBLIC_APP_URL: z.string().url().default("http://localhost:5173"),
    SERVE_WEB: BooleanStringSchema,
    TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
    LIVEKIT_WEBHOOKS_ENABLED: BooleanStringSchema,
    MAX_REMOTE_LISTENERS_PER_ROOM: z.coerce.number().int().min(0).max(100).default(25),
    SESSION_JWT_SECRET: z.string().optional(),
    INVITE_HMAC_SECRET: z.string().optional(),
    DATABASE_URL: z.string().optional(),
    LIVEKIT_URL: z.string().optional(),
    LIVEKIT_API_KEY: z.string().optional(),
    LIVEKIT_API_SECRET: z.string().optional(),
  })
  .transform((parsed) => ({
    ...parsed,
    // Managed hosts (Render/Railway/Fly) inject PORT; local dev uses API_PORT (default 4000).
    API_PORT: parsed.PORT ?? parsed.API_PORT ?? 4000,
  }));

export type ApiEnv = z.infer<typeof EnvSchema>;

export function parseEnv(rawEnv: NodeJS.ProcessEnv = process.env): ApiEnv {
  return EnvSchema.parse(rawEnv);
}

export interface ServiceReadiness {
  databaseConfigured: boolean;
  livekitConfigured: boolean;
}

export function getServiceReadiness(env: ApiEnv): ServiceReadiness {
  return {
    databaseConfigured: Boolean(env.DATABASE_URL && env.DATABASE_URL.trim().length > 0),
    livekitConfigured: Boolean(
      env.LIVEKIT_URL &&
        env.LIVEKIT_URL.trim().length > 0 &&
        env.LIVEKIT_API_KEY &&
        env.LIVEKIT_API_KEY.trim().length > 0 &&
        env.LIVEKIT_API_SECRET &&
        env.LIVEKIT_API_SECRET.trim().length > 0
    ),
  };
}
