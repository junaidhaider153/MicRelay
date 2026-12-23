import { MEDIA_IDENTITY_PREFIXES } from "@micrelay/contracts";
import {
  AccessToken,
  RoomServiceClient,
  TrackSource,
  WebhookReceiver,
  type CreateOptions,
  type RemoveParticipantOptions,
  type UpdateParticipantOptions,
} from "livekit-server-sdk";

/** Hard ceiling for speaker publish token TTL (mirrors configs/room_policy.yaml & ADR-013). */
export const MAX_SPEAKER_TOKEN_TTL_SECONDS = 180;

/** Default initial-connect TTL for host receive-only tokens (mirrors configs/room_policy.yaml). */
export const DEFAULT_HOST_TOKEN_TTL_SECONDS = 900;

export interface MediaGrantResult {
  livekitUrl: string;
  token: string;
  expiresAt: string;
}

export interface RemoveParticipantOpts {
  revokeToken?: boolean;
}

export interface VerifiedWebhookEvent {
  event: string;
  roomName: string | null;
  participantIdentity: string | null;
}

/**
 * Provider-agnostic Media SFU boundary (ADR-002).
 * Only this module may import `livekit-server-sdk`.
 */
export interface IMediaService {
  ensureRoom(livekitRoomName: string): Promise<void>;
  createHostReceiveToken(livekitRoomName: string, hostIdentity: string): Promise<MediaGrantResult>;
  createListenerReceiveToken?(
    livekitRoomName: string,
    listenerIdentity: string
  ): Promise<MediaGrantResult>;
  listListenerIdentities?(livekitRoomName: string): Promise<string[]>;
  createSpeakerPublishToken(
    livekitRoomName: string,
    participantIdentity: string,
    ttlSeconds?: number
  ): Promise<MediaGrantResult>;
  revokeSpeakerPublish(livekitRoomName: string, participantIdentity: string): Promise<void>;
  removeParticipant(
    livekitRoomName: string,
    participantIdentity: string,
    opts?: RemoveParticipantOpts
  ): Promise<void>;
  closeRoom(livekitRoomName: string): Promise<void>;
  verifyWebhook?(rawBody: string, authHeader?: string): Promise<VerifiedWebhookEvent>;
}

export type MediaServiceErrorCode = "INVALID_CONFIG" | "INVALID_ARGUMENT" | "SFU_ERROR";

export interface MediaServiceErrorMetadata {
  code: MediaServiceErrorCode;
  operation: string;
  status?: number;
  upstreamCode?: string;
}

/**
 * Sanitized error raised by MediaService.
 * SECURITY: Intentionally omits `cause` so loggers (pino) never serialize raw unscrubbed SDK errors.
 */
export class MediaServiceError extends Error {
  readonly code: MediaServiceErrorCode;
  readonly operation: string;
  readonly status?: number;
  readonly upstreamCode?: string;

  constructor(message: string, metadata: MediaServiceErrorMetadata) {
    super(message);
    this.name = "MediaServiceError";
    this.code = metadata.code;
    this.operation = metadata.operation;
    if (metadata.status !== undefined) {
      this.status = metadata.status;
    }
    if (metadata.upstreamCode !== undefined) {
      this.upstreamCode = metadata.upstreamCode;
    }
  }
}

/**
 * Minimal subset of RoomServiceClient used by LiveKitMediaService (allows typed DI in unit tests
 * without leaking `livekit-server-sdk` imports outside this file).
 */
export interface IRoomServiceClientLike {
  createRoom(options: CreateOptions): Promise<unknown>;
  deleteRoom(room: string): Promise<void>;
  listParticipants?(room: string): Promise<Array<{ identity: string }>>;
  updateParticipant(
    room: string,
    identity: string,
    options: UpdateParticipantOptions
  ): Promise<unknown>;
  removeParticipant(
    room: string,
    identity: string,
    options?: RemoveParticipantOptions
  ): Promise<void>;
}

export interface LiveKitMediaServiceConfig {
  livekitUrl: string;
  apiKey: string;
  apiSecret: string;
  hostTokenTtlSeconds?: number;
  isLiveKitCloud?: boolean;
  roomServiceClient?: IRoomServiceClientLike;
  nowMs?: () => number;
}

/**
 * Derives the deterministic LiveKit identity for a room's host.
 */
export function hostMediaIdentity(roomId: string): string {
  return `${MEDIA_IDENTITY_PREFIXES.HOST}${roomId.replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Derives the deterministic receive-only LiveKit identity for an opt-in hybrid listener attendee.
 * Separate from per-session speaker identities (`<livekitIdentity>.<sessionHex>`).
 */
export function listenerMediaIdentity(participantLivekitIdentity: string): string {
  const cleanIdentity = participantLivekitIdentity.trim();
  if (cleanIdentity.length === 0 || /\s/.test(cleanIdentity)) {
    throw new MediaServiceError(
      "participantLivekitIdentity must be a non-empty token without whitespace",
      {
        code: "INVALID_ARGUMENT",
        operation: "listenerMediaIdentity",
      }
    );
  }
  return `${MEDIA_IDENTITY_PREFIXES.LISTENER}${cleanIdentity}`;
}

/**
 * Derives a per-session LiveKit speaker identity (ADR-023):
 * `<participant.livekitIdentity>.<first 8 hex of sessionId>`.
 * Prevents Cloud `revokeTokenTs` leeway from rejecting a quick re-approval of the same attendee.
 */
export function speakerIdentity(participantLivekitIdentity: string, sessionId: string): string {
  const cleanIdentity = participantLivekitIdentity.trim();
  if (cleanIdentity.length === 0 || /\s/.test(cleanIdentity)) {
    throw new MediaServiceError("participantLivekitIdentity must be a non-empty token without whitespace", {
      code: "INVALID_ARGUMENT",
      operation: "speakerIdentity",
    });
  }

  const hex = sessionId.trim().replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{8,}$/.test(hex)) {
    throw new MediaServiceError("sessionId must contain at least 8 hexadecimal characters", {
      code: "INVALID_ARGUMENT",
      operation: "speakerIdentity",
    });
  }

  return `${cleanIdentity}.${hex.slice(0, 8)}`;
}

/**
 * Detects LiveKit Cloud endpoints via parsed hostname (`*.livekit.cloud`).
 */
export function isLiveKitCloudUrl(livekitUrl: string): boolean {
  const parsed = new URL(livekitUrl);
  return parsed.hostname.toLowerCase().endsWith(".livekit.cloud");
}

function toRoomServiceHttpUrl(livekitUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(livekitUrl);
  } catch {
    throw new MediaServiceError("LIVEKIT_URL must be a valid ws:// or wss:// URL", {
      code: "INVALID_CONFIG",
      operation: "constructor",
    });
  }

  if (parsed.protocol === "wss:") {
    parsed.protocol = "https:";
    return parsed.toString().replace(/\/$/, "");
  }
  if (parsed.protocol === "ws:") {
    parsed.protocol = "http:";
    return parsed.toString().replace(/\/$/, "");
  }

  throw new MediaServiceError("LIVEKIT_URL must use ws:// or wss:// protocol", {
    code: "INVALID_CONFIG",
    operation: "constructor",
  });
}

function assertNonEmpty(value: string, fieldName: string, operation: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new MediaServiceError(`${fieldName} must be a non-empty string`, {
      code: "INVALID_ARGUMENT",
      operation,
    });
  }
  return trimmed;
}

function extractSafeErrorInfo(err: unknown): {
  message: string;
  status?: number;
  upstreamCode?: string;
} {
  if (typeof err !== "object" || err === null) {
    return { message: typeof err === "string" ? err : "Unknown SFU error" };
  }

  const record = err as Record<string, unknown>;
  const message =
    typeof record.message === "string" && record.message.trim().length > 0
      ? record.message
      : "Unknown SFU error";
  const status = typeof record.status === "number" ? record.status : undefined;
  const upstreamCode =
    typeof record.code === "string" && record.code.trim().length > 0 ? record.code : undefined;

  return { message, status, upstreamCode };
}

function isNotFoundError(err: unknown): boolean {
  const info = extractSafeErrorInfo(err);
  if (info.status === 404) {
    return true;
  }
  if (info.upstreamCode?.toLowerCase() === "not_found") {
    return true;
  }
  if (info.status === undefined && /not\s+found|does\s+not\s+exist/i.test(info.message)) {
    return true;
  }
  return false;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  // Redact Bearer credentials or JWT-shaped tokens if echoed by upstream transport errors.
  result = result.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  result = result.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]");
  return result;
}

export class LiveKitMediaService implements IMediaService {
  private readonly livekitUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly hostTokenTtlSeconds: number;
  private readonly isLiveKitCloud: boolean;
  private readonly roomService: IRoomServiceClientLike;
  private readonly webhookReceiver: WebhookReceiver;
  private readonly nowMs: () => number;

  constructor(config: LiveKitMediaServiceConfig) {
    const rawUrl = config.livekitUrl.trim();
    const httpUrl = toRoomServiceHttpUrl(rawUrl);

    const apiKey = config.apiKey.trim();
    const apiSecret = config.apiSecret.trim();
    if (apiKey.length === 0 || apiSecret.length === 0) {
      throw new MediaServiceError("LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be non-empty", {
        code: "INVALID_CONFIG",
        operation: "constructor",
      });
    }

    const hostTtl = config.hostTokenTtlSeconds ?? DEFAULT_HOST_TOKEN_TTL_SECONDS;
    if (!Number.isInteger(hostTtl) || hostTtl < 1) {
      throw new MediaServiceError("hostTokenTtlSeconds must be a positive integer", {
        code: "INVALID_CONFIG",
        operation: "constructor",
      });
    }

    this.livekitUrl = rawUrl;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.hostTokenTtlSeconds = hostTtl;
    this.isLiveKitCloud = config.isLiveKitCloud ?? isLiveKitCloudUrl(rawUrl);
    this.roomService = config.roomServiceClient ?? new RoomServiceClient(httpUrl, apiKey, apiSecret);
    this.webhookReceiver = new WebhookReceiver(apiKey, apiSecret);
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  private toSanitizedError(operation: string, err: unknown): MediaServiceError {
    if (err instanceof MediaServiceError) {
      return err;
    }
    const info = extractSafeErrorInfo(err);
    const safeMessage = redactSecrets(info.message, [this.apiSecret, this.apiKey]);
    return new MediaServiceError(`LiveKit ${operation} failed: ${safeMessage}`, {
      code: "SFU_ERROR",
      operation,
      status: info.status,
      upstreamCode: info.upstreamCode,
    });
  }

  async ensureRoom(livekitRoomName: string): Promise<void> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "ensureRoom");
    try {
      await this.roomService.createRoom({ name: room });
    } catch (err) {
      throw this.toSanitizedError("ensureRoom", err);
    }
  }

  async createHostReceiveToken(
    livekitRoomName: string,
    hostIdentity: string
  ): Promise<MediaGrantResult> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "createHostReceiveToken");
    const identity = assertNonEmpty(hostIdentity, "hostIdentity", "createHostReceiveToken");

    try {
      const accessToken = new AccessToken(this.apiKey, this.apiSecret, {
        identity,
        ttl: this.hostTokenTtlSeconds,
      });
      // Host receives active speaker audio and may optionally publish microphone audio
      // when explicitly holding Talkback (Hold to Reply). Host UI never calls getUserMedia()
      // until the host opts into Talkback.
      accessToken.addGrant({
        roomJoin: true,
        room,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
        canPublishSources: [TrackSource.MICROPHONE],
      });

      const token = await accessToken.toJwt();
      const expiresAt = new Date(this.nowMs() + this.hostTokenTtlSeconds * 1000).toISOString();

      return {
        livekitUrl: this.livekitUrl,
        token,
        expiresAt,
      };
    } catch (err) {
      throw this.toSanitizedError("createHostReceiveToken", err);
    }
  }

  /**
   * Issues a strict receive-only LiveKit token (`canPublish: false, canSubscribe: true`)
   * for opt-in hybrid/remote attendees to hear Host Talkback without any publish authority.
   */
  async createListenerReceiveToken(
    livekitRoomName: string,
    listenerIdentity: string
  ): Promise<MediaGrantResult> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "createListenerReceiveToken");
    const identity = assertNonEmpty(
      listenerIdentity,
      "listenerIdentity",
      "createListenerReceiveToken"
    );

    try {
      const accessToken = new AccessToken(this.apiKey, this.apiSecret, {
        identity,
        ttl: this.hostTokenTtlSeconds,
      });
      accessToken.addGrant({
        roomJoin: true,
        room,
        canPublish: false,
        canSubscribe: true,
        canPublishData: false,
      });

      const token = await accessToken.toJwt();
      const expiresAt = new Date(this.nowMs() + this.hostTokenTtlSeconds * 1000).toISOString();

      return {
        livekitUrl: this.livekitUrl,
        token,
        expiresAt,
      };
    } catch (err) {
      throw this.toSanitizedError("createListenerReceiveToken", err);
    }
  }

  async createSpeakerPublishToken(
    livekitRoomName: string,
    participantIdentity: string,
    ttlSeconds: number = MAX_SPEAKER_TOKEN_TTL_SECONDS
  ): Promise<MediaGrantResult> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "createSpeakerPublishToken");
    const identity = assertNonEmpty(
      participantIdentity,
      "participantIdentity",
      "createSpeakerPublishToken"
    );

    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < 1 ||
      ttlSeconds > MAX_SPEAKER_TOKEN_TTL_SECONDS
    ) {
      throw new MediaServiceError(
        `Speaker token TTL must be an integer between 1 and ${MAX_SPEAKER_TOKEN_TTL_SECONDS} seconds`,
        {
          code: "INVALID_ARGUMENT",
          operation: "createSpeakerPublishToken",
        }
      );
    }

    try {
      const accessToken = new AccessToken(this.apiKey, this.apiSecret, {
        identity,
        ttl: ttlSeconds,
      });
      accessToken.addGrant({
        roomJoin: true,
        room,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
        canPublishSources: [TrackSource.MICROPHONE],
      });

      const token = await accessToken.toJwt();
      const expiresAt = new Date(this.nowMs() + ttlSeconds * 1000).toISOString();

      return {
        livekitUrl: this.livekitUrl,
        token,
        expiresAt,
      };
    } catch (err) {
      throw this.toSanitizedError("createSpeakerPublishToken", err);
    }
  }

  /**
   * Fail-closed speaker publish revocation (ADR-004, ADR-019):
   * Dispatches both calls concurrently to halve WAN latency on LiveKit Cloud while remaining fail-closed:
   * 1. Drop publish/subscribe/data permissions on the SFU (404 treated as idempotent).
   * 2. Remove participant with Cloud `revokeTokenTs` (404 treated as idempotent).
   * Both calls must succeed (or 404) for revocation to be confirmed.
   */
  async revokeSpeakerPublish(livekitRoomName: string, participantIdentity: string): Promise<void> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "revokeSpeakerPublish");
    const identity = assertNonEmpty(
      participantIdentity,
      "participantIdentity",
      "revokeSpeakerPublish"
    );

    const dropPermissions = async (): Promise<void> => {
      try {
        await this.roomService.updateParticipant(room, identity, {
          permission: {
            canPublish: false,
            canSubscribe: false,
            canPublishData: false,
          },
        });
      } catch (err) {
        if (!isNotFoundError(err)) {
          throw this.toSanitizedError("revokeSpeakerPublish", err);
        }
        // 404 is idempotent: participant may not have connected yet or already disconnected.
      }
    };

    const updateStep = dropPermissions();
    const removeStep = this.removeParticipant(room, identity, { revokeToken: true });
    await Promise.all([updateStep, removeStep]);
  }

  async removeParticipant(
    livekitRoomName: string,
    participantIdentity: string,
    opts?: RemoveParticipantOpts
  ): Promise<void> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "removeParticipant");
    const identity = assertNonEmpty(
      participantIdentity,
      "participantIdentity",
      "removeParticipant"
    );

    try {
      if (opts?.revokeToken === true && this.isLiveKitCloud) {
        const revokeTokenTs = BigInt(Math.floor(this.nowMs() / 1000));
        await this.roomService.removeParticipant(room, identity, { revokeTokenTs });
      } else {
        await this.roomService.removeParticipant(room, identity);
      }
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw this.toSanitizedError("removeParticipant", err);
    }
  }

  async closeRoom(livekitRoomName: string): Promise<void> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "closeRoom");
    try {
      await this.roomService.deleteRoom(room);
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw this.toSanitizedError("closeRoom", err);
    }
  }

  /**
   * Returns the LiveKit identities of currently connected receive-only remote listeners
   * (`listener_*`) in the room (MS-05). Treats 404/not-found as an empty room.
   */
  async listListenerIdentities(livekitRoomName: string): Promise<string[]> {
    const room = assertNonEmpty(livekitRoomName, "livekitRoomName", "listListenerIdentities");
    if (!this.roomService.listParticipants) {
      return [];
    }
    try {
      const participants = await this.roomService.listParticipants(room);
      return participants
        .map((p) => p.identity)
        .filter((id) => id.startsWith(MEDIA_IDENTITY_PREFIXES.LISTENER));
    } catch (err) {
      if (isNotFoundError(err)) {
        return [];
      }
      throw this.toSanitizedError("listListenerIdentities", err);
    }
  }

  async verifyWebhook(rawBody: string, authHeader?: string): Promise<VerifiedWebhookEvent> {
    if (!authHeader || authHeader.trim().length === 0) {
      throw new MediaServiceError("Missing LiveKit webhook authorization header", {
        code: "INVALID_ARGUMENT",
        operation: "verifyWebhook",
        status: 401,
      });
    }
    try {
      const event = await this.webhookReceiver.receive(rawBody, authHeader);
      return {
        event: event.event,
        roomName: event.room?.name ?? null,
        participantIdentity: event.participant?.identity ?? null,
      };
    } catch (err) {
      const info = extractSafeErrorInfo(err);
      const safeMessage = redactSecrets(info.message, [this.apiSecret, this.apiKey]);
      throw new MediaServiceError(`LiveKit webhook verification failed: ${safeMessage}`, {
        code: "INVALID_ARGUMENT",
        operation: "verifyWebhook",
        status: 401,
      });
    }
  }
}
