import pino, { type Logger } from "pino";

export function createLogger(level: string): Logger {
  return pino({
    level,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "*.token",
        "*.hostToken",
        "*.projectorToken",
        "*.participantToken",
        "*.livekitToken",
        "*.inviteToken",
        "*.secret",
        "*.LIVEKIT_API_SECRET",
        "*.SESSION_JWT_SECRET",
        "*.INVITE_HMAC_SECRET",
        "*.DATABASE_URL",
      ],
      censor: "[REDACTED]",
    },
  });
}
