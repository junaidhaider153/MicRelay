import crypto from "node:crypto";
import { TOKEN_AUDIENCES } from "@micrelay/contracts";
import { SignJWT, jwtVerify } from "jose";
import { AppError } from "../lib/errors.js";

export type TokenAudience = (typeof TOKEN_AUDIENCES)[keyof typeof TOKEN_AUDIENCES];

export interface AuthServiceConfig {
  sessionJwtSecret: string;
  inviteHmacSecret: string;
  hostSessionTtlHours: number;
  projectorSessionTtlHours: number;
  participantSessionTtlHours: number;
  nowMs?: () => number;
}

export type VerifiedActor =
  | {
      role: "HOST";
      roomId: string;
    }
  | {
      role: "PROJECTOR";
      roomId: string;
    }
  | {
      role: "PARTICIPANT";
      roomId: string;
      participantId: string;
    };

const MIN_SECRET_LENGTH = 32;

export class AuthService {
  private readonly jwtSecretKey: Uint8Array;
  private readonly inviteHmacSecret: string;
  private readonly hostSessionTtlHours: number;
  private readonly projectorSessionTtlHours: number;
  private readonly participantSessionTtlHours: number;
  private readonly nowMs: () => number;

  constructor(config: AuthServiceConfig) {
    if (config.sessionJwtSecret.trim().length < MIN_SECRET_LENGTH) {
      throw new Error(`SESSION_JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
    }
    if (config.inviteHmacSecret.trim().length < MIN_SECRET_LENGTH) {
      throw new Error(`INVITE_HMAC_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
    }

    this.jwtSecretKey = new TextEncoder().encode(config.sessionJwtSecret);
    this.inviteHmacSecret = config.inviteHmacSecret;
    this.hostSessionTtlHours = config.hostSessionTtlHours;
    this.projectorSessionTtlHours = config.projectorSessionTtlHours;
    this.participantSessionTtlHours = config.participantSessionTtlHours;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  private computeClampedExpSeconds(ttlHours: number, roomExpiresAt: Date): number {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const maxExpSec = nowSec + ttlHours * 3600;
    const roomExpSec = Math.floor(roomExpiresAt.getTime() / 1000);
    return Math.min(maxExpSec, roomExpSec);
  }

  async signHostToken(roomId: string, roomExpiresAt: Date): Promise<string> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const exp = this.computeClampedExpSeconds(this.hostSessionTtlHours, roomExpiresAt);
    if (exp <= nowSec) {
      throw new AppError(409, "ROOM_ENDED", "Room has already expired");
    }

    return new SignJWT({})
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(roomId)
      .setAudience(TOKEN_AUDIENCES.HOST)
      .setIssuedAt(nowSec)
      .setExpirationTime(exp)
      .sign(this.jwtSecretKey);
  }

  async signProjectorToken(roomId: string, roomExpiresAt: Date): Promise<string> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const exp = this.computeClampedExpSeconds(this.projectorSessionTtlHours, roomExpiresAt);
    if (exp <= nowSec) {
      throw new AppError(409, "ROOM_ENDED", "Room has already expired");
    }

    return new SignJWT({})
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(roomId)
      .setAudience(TOKEN_AUDIENCES.PROJECTOR)
      .setIssuedAt(nowSec)
      .setExpirationTime(exp)
      .sign(this.jwtSecretKey);
  }

  async signParticipantToken(
    participantId: string,
    roomId: string,
    roomExpiresAt: Date
  ): Promise<string> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const exp = this.computeClampedExpSeconds(this.participantSessionTtlHours, roomExpiresAt);
    if (exp <= nowSec) {
      throw new AppError(409, "ROOM_ENDED", "Room has already expired");
    }

    return new SignJWT({ roomId })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(participantId)
      .setAudience(TOKEN_AUDIENCES.PARTICIPANT)
      .setIssuedAt(nowSec)
      .setExpirationTime(exp)
      .sign(this.jwtSecretKey);
  }

  /**
   * Verifies a JWT signature and expiration, then enforces allowed audience(s).
   * Returns 401 UNAUTHORIZED for invalid/expired signatures and 403 FORBIDDEN for valid tokens
   * carrying a disallowed audience (e.g., projector token sent to a host-only moderation route).
   */
  async verifyToken(
    token: string,
    allowedAudiences: readonly TokenAudience[]
  ): Promise<VerifiedActor> {
    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.jwtSecretKey, {
        algorithms: ["HS256"],
        currentDate: new Date(this.nowMs()),
      });
      payload = verified.payload;
    } catch {
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired authentication token");
    }

    const aud = typeof payload.aud === "string" ? payload.aud : null;
    const sub = typeof payload.sub === "string" ? payload.sub : null;

    if (!aud || !sub) {
      throw new AppError(401, "UNAUTHORIZED", "Malformed authentication token");
    }

    if (!allowedAudiences.includes(aud as TokenAudience)) {
      throw new AppError(403, "FORBIDDEN", "Token role is not permitted for this action");
    }

    if (aud === TOKEN_AUDIENCES.HOST) {
      return { role: "HOST", roomId: sub };
    }

    if (aud === TOKEN_AUDIENCES.PROJECTOR) {
      return { role: "PROJECTOR", roomId: sub };
    }

    if (aud === TOKEN_AUDIENCES.PARTICIPANT) {
      const roomId = typeof payload.roomId === "string" ? payload.roomId : null;
      if (!roomId) {
        throw new AppError(401, "UNAUTHORIZED", "Malformed participant authentication token");
      }
      return { role: "PARTICIPANT", roomId, participantId: sub };
    }

    throw new AppError(403, "FORBIDDEN", "Unknown token audience");
  }

  generateInviteToken(byteLength: number): string {
    return crypto.randomBytes(byteLength).toString("base64url");
  }

  hashInviteToken(rawToken: string): string {
    return crypto.createHmac("sha256", this.inviteHmacSecret).update(rawToken).digest("hex");
  }

  /**
   * Constant-time HMAC verification with explicit buffer length guard so mismatched
   * input lengths never throw RangeError.
   */
  verifyInviteToken(rawToken: string, expectedHashHex: string): boolean {
    if (!rawToken || !expectedHashHex) {
      return false;
    }
    const actualHex = this.hashInviteToken(rawToken);
    const bufA = Buffer.from(actualHex, "utf8");
    const bufB = Buffer.from(expectedHashHex, "utf8");
    if (bufA.length !== bufB.length) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  }
}
