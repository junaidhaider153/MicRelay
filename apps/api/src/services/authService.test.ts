import { TOKEN_AUDIENCES } from "@micrelay/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../lib/errors.js";
import { AuthService } from "./authService.js";

const JWT_SECRET = "test-session-jwt-secret-at-least-32-chars-long";
const HMAC_SECRET = "test-invite-hmac-secret-at-least-32-chars-long";

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("AuthService", () => {
  it("rejects secrets shorter than 32 characters", () => {
    expect(
      () =>
        new AuthService({
          sessionJwtSecret: "too-short",
          inviteHmacSecret: HMAC_SECRET,
          hostSessionTtlHours: 12,
          projectorSessionTtlHours: 12,
          participantSessionTtlHours: 12,
        })
    ).toThrow(/SESSION_JWT_SECRET/);

    expect(
      () =>
        new AuthService({
          sessionJwtSecret: JWT_SECRET,
          inviteHmacSecret: "too-short",
          hostSessionTtlHours: 12,
          projectorSessionTtlHours: 12,
          participantSessionTtlHours: 12,
        })
    ).toThrow(/INVITE_HMAC_SECRET/);
  });

  it("enforces strict audience isolation across host, projector, and participant tokens", async () => {
    const fixedNow = 1_766_150_000_000;
    const roomExpiresAt = new Date(fixedNow + 2 * 3600 * 1000);
    const auth = new AuthService({
      sessionJwtSecret: JWT_SECRET,
      inviteHmacSecret: HMAC_SECRET,
      hostSessionTtlHours: 12,
      projectorSessionTtlHours: 12,
      participantSessionTtlHours: 12,
      nowMs: () => fixedNow,
    });

    const roomId = "6b6e0d2e-9c12-4a28-9a51-20c11b021a77";
    const participantId = "11111111-2222-4333-8444-555555555555";

    const hostToken = await auth.signHostToken(roomId, roomExpiresAt);
    const projectorToken = await auth.signProjectorToken(roomId, roomExpiresAt);
    const participantToken = await auth.signParticipantToken(participantId, roomId, roomExpiresAt);

    // Valid verifications
    expect(await auth.verifyToken(hostToken, [TOKEN_AUDIENCES.HOST])).toEqual({
      role: "HOST",
      roomId,
    });
    expect(await auth.verifyToken(projectorToken, [TOKEN_AUDIENCES.PROJECTOR])).toEqual({
      role: "PROJECTOR",
      roomId,
    });
    expect(await auth.verifyToken(participantToken, [TOKEN_AUDIENCES.PARTICIPANT])).toEqual({
      role: "PARTICIPANT",
      roomId,
      participantId,
    });

    // Cross-audience rejection -> 403 FORBIDDEN
    await expect(auth.verifyToken(projectorToken, [TOKEN_AUDIENCES.HOST])).rejects.toMatchObject({
      httpStatus: 403,
      code: "FORBIDDEN",
    });
    await expect(auth.verifyToken(participantToken, [TOKEN_AUDIENCES.HOST])).rejects.toMatchObject({
      httpStatus: 403,
      code: "FORBIDDEN",
    });

    // Tampered token -> 401 UNAUTHORIZED
    await expect(
      auth.verifyToken(`${hostToken}tampered`, [TOKEN_AUDIENCES.HOST])
    ).rejects.toMatchObject({
      httpStatus: 401,
      code: "UNAUTHORIZED",
    });
  });

  it("clamps token expiration to room.expiresAt", async () => {
    const fixedNow = 1_766_150_000_000;
    const roomExpiresAt = new Date(fixedNow + 30 * 60 * 1000); // 30 minutes (< 12h)
    const auth = new AuthService({
      sessionJwtSecret: JWT_SECRET,
      inviteHmacSecret: HMAC_SECRET,
      hostSessionTtlHours: 12,
      projectorSessionTtlHours: 12,
      participantSessionTtlHours: 12,
      nowMs: () => fixedNow,
    });

    const token = await auth.signHostToken("6b6e0d2e-9c12-4a28-9a51-20c11b021a77", roomExpiresAt);
    const payload = decodeJwtPayload(token);

    expect(payload.exp).toBe(Math.floor(roomExpiresAt.getTime() / 1000));
    expect(payload.aud).toBe(TOKEN_AUDIENCES.HOST);

    // Expired room throws 409 ROOM_ENDED
    await expect(
      auth.signHostToken("6b6e0d2e-9c12-4a28-9a51-20c11b021a77", new Date(fixedNow - 1000))
    ).rejects.toBeInstanceOf(AppError);
  });

  it("verifies HMAC invite tokens in constant time without throwing RangeError on length mismatch", () => {
    const auth = new AuthService({
      sessionJwtSecret: JWT_SECRET,
      inviteHmacSecret: HMAC_SECRET,
      hostSessionTtlHours: 12,
      projectorSessionTtlHours: 12,
      participantSessionTtlHours: 12,
    });

    const invite = auth.generateInviteToken(24);
    const hash = auth.hashInviteToken(invite);

    expect(auth.verifyInviteToken(invite, hash)).toBe(true);
    expect(auth.verifyInviteToken("wrong-token", hash)).toBe(false);
    // Mismatched hash length must return false cleanly (never throw RangeError)
    expect(auth.verifyInviteToken(invite, "short")).toBe(false);
    expect(auth.verifyInviteToken("", hash)).toBe(false);
  });
});
