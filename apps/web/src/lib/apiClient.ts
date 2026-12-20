import {
  ActiveSpeakerSchema,
  CreateRoomResponseSchema,
  ErrorEnvelopeSchema,
  JoinRoomResponseSchema,
  MediaGrantSchema,
  QueueItemSchema,
  RoomLookupResponseSchema,
  RoomSnapshotSchema,
  type ActiveSpeaker,
  type CreateRoomResponse,
  type ErrorCode,
  type JoinRoomResponse,
  type MediaGrant,
  type QueueItem,
  type RoomLookupResponse,
  type RoomSnapshot,
} from "@micrelay/contracts";

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: ErrorCode | "NETWORK_ERROR";

  constructor(status: number, code: ErrorCode | "NETWORK_ERROR", message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
  }
}

export interface ApiClient {
  createRoom: (input: { title: string; maxSlotSeconds?: number }) => Promise<CreateRoomResponse>;
  lookupRoom: (publicCode: string) => Promise<RoomLookupResponse>;
  joinRoom: (
    roomId: string,
    input: { inviteToken?: string; publicCode?: string; displayName: string; seatLabel?: string }
  ) => Promise<JoinRoomResponse>;
  getRoomSnapshot: (roomId: string, token: string) => Promise<RoomSnapshot>;
  issueHostMediaToken: (roomId: string, hostToken: string) => Promise<MediaGrant>;
  issueListenerMediaToken?: (roomId: string, participantToken: string) => Promise<MediaGrant>;
  setRoomLocked: (roomId: string, hostToken: string, locked: boolean) => Promise<RoomSnapshot>;
  setSpotlight: (
    roomId: string,
    hostToken: string,
    requestId: string | null
  ) => Promise<RoomSnapshot>;
  endRoom: (roomId: string, hostToken: string) => Promise<RoomSnapshot>;
  createRequest: (
    roomId: string,
    participantToken: string,
    input: { idempotencyKey: string; requestType: "VOICE" | "TEXT"; textBody?: string }
  ) => Promise<{ request: QueueItem; snapshot: RoomSnapshot }>;
  cancelRequest: (
    roomId: string,
    participantToken: string,
    requestId: string
  ) => Promise<RoomSnapshot>;
  approveRequest: (
    roomId: string,
    hostToken: string,
    requestId: string,
    idempotencyKey: string
  ) => Promise<{ session: ActiveSpeaker; snapshot: RoomSnapshot }>;
  rejectRequest: (
    roomId: string,
    hostToken: string,
    requestId: string,
    idempotencyKey: string,
    reason?: string
  ) => Promise<RoomSnapshot>;
  completeTextRequest: (
    roomId: string,
    hostToken: string,
    requestId: string,
    idempotencyKey: string
  ) => Promise<RoomSnapshot>;
  cutActiveSpeaker: (
    roomId: string,
    hostToken: string,
    idempotencyKey: string
  ) => Promise<RoomSnapshot>;
  finishSpeaking: (
    roomId: string,
    participantToken: string,
    idempotencyKey: string
  ) => Promise<RoomSnapshot>;
  ackTrackLive: (roomId: string, hostToken: string, sessionId: string) => Promise<RoomSnapshot>;
  removeParticipant: (
    roomId: string,
    hostToken: string,
    participantId: string,
    idempotencyKey: string,
    ban?: boolean
  ) => Promise<RoomSnapshot>;
}

export function createApiClient(fetchImpl: typeof fetch = fetch): ApiClient {
  async function requestJson(
    path: string,
    init: { method?: string; token?: string; body?: unknown } = {}
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (init.token) {
      headers.Authorization = `Bearer ${init.token}`;
    }

    let response: Response;
    try {
      response = await fetchImpl(path, {
        method: init.method ?? "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    } catch {
      throw new ApiClientError(0, "NETWORK_ERROR", "Unable to reach MicRelay server");
    }

    const rawBody: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const parsedErr = ErrorEnvelopeSchema.safeParse(rawBody);
      if (parsedErr.success) {
        throw new ApiClientError(
          response.status,
          parsedErr.data.error.code,
          parsedErr.data.error.message
        );
      }
      throw new ApiClientError(
        response.status,
        "INTERNAL_ERROR",
        `Request failed (${response.status})`
      );
    }

    return rawBody;
  }

  function parseSnapshotWrapper(data: unknown): RoomSnapshot {
    if (typeof data === "object" && data !== null && "snapshot" in data) {
      return RoomSnapshotSchema.parse(data.snapshot);
    }
    return RoomSnapshotSchema.parse(data);
  }

  return {
    async createRoom(input) {
      const data = await requestJson("/api/v1/rooms", { method: "POST", body: input });
      return CreateRoomResponseSchema.parse(data);
    },

    async lookupRoom(publicCode) {
      const data = await requestJson(
        `/api/v1/rooms/lookup/${encodeURIComponent(publicCode.trim().toUpperCase())}`
      );
      return RoomLookupResponseSchema.parse(data);
    },

    async joinRoom(roomId, input) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/join`, {
        method: "POST",
        body: input,
      });
      return JoinRoomResponseSchema.parse(data);
    },

    async getRoomSnapshot(roomId, token) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/snapshot`, { token });
      return RoomSnapshotSchema.parse(data);
    },

    async issueHostMediaToken(roomId, hostToken) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/media/host-token`, {
        method: "POST",
        token: hostToken,
      });
      return MediaGrantSchema.parse(data);
    },

    async issueListenerMediaToken(roomId, participantToken) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/media/listener-token`, {
        method: "POST",
        token: participantToken,
      });
      return MediaGrantSchema.parse(data);
    },

    async setRoomLocked(roomId, hostToken, locked) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/lock`, {
        method: "POST",
        token: hostToken,
        body: { locked },
      });
      return parseSnapshotWrapper(data);
    },

    async setSpotlight(roomId, hostToken, requestId) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/spotlight`, {
        method: "POST",
        token: hostToken,
        body: { requestId },
      });
      return parseSnapshotWrapper(data);
    },

    async endRoom(roomId, hostToken) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/end`, {
        method: "POST",
        token: hostToken,
      });
      return parseSnapshotWrapper(data);
    },

    async createRequest(roomId, participantToken, input) {
      const data = (await requestJson(`/api/v1/rooms/${roomId}/requests`, {
        method: "POST",
        token: participantToken,
        body: input,
      })) as { request: unknown; snapshot: unknown };
      return {
        request: QueueItemSchema.parse(data.request),
        snapshot: RoomSnapshotSchema.parse(data.snapshot),
      };
    },

    async cancelRequest(roomId, participantToken, requestId) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/requests/${requestId}`, {
        method: "DELETE",
        token: participantToken,
      });
      return parseSnapshotWrapper(data);
    },

    async approveRequest(roomId, hostToken, requestId, idempotencyKey) {
      const data = (await requestJson(`/api/v1/rooms/${roomId}/requests/${requestId}/approve`, {
        method: "POST",
        token: hostToken,
        body: { idempotencyKey },
      })) as { session: unknown; snapshot: unknown };
      return {
        session: ActiveSpeakerSchema.parse(data.session),
        snapshot: RoomSnapshotSchema.parse(data.snapshot),
      };
    },

    async rejectRequest(roomId, hostToken, requestId, idempotencyKey, reason) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/requests/${requestId}/reject`, {
        method: "POST",
        token: hostToken,
        body: { idempotencyKey, ...(reason ? { reason } : {}) },
      });
      return parseSnapshotWrapper(data);
    },

    async completeTextRequest(roomId, hostToken, requestId, idempotencyKey) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/requests/${requestId}/complete`, {
        method: "POST",
        token: hostToken,
        body: { idempotencyKey },
      });
      return parseSnapshotWrapper(data);
    },

    async cutActiveSpeaker(roomId, hostToken, idempotencyKey) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/speaker/cut`, {
        method: "POST",
        token: hostToken,
        body: { idempotencyKey },
      });
      return parseSnapshotWrapper(data);
    },

    async finishSpeaking(roomId, participantToken, idempotencyKey) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/speaker/finish`, {
        method: "POST",
        token: participantToken,
        body: { idempotencyKey },
      });
      return parseSnapshotWrapper(data);
    },

    async ackTrackLive(roomId, hostToken, sessionId) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/speaker/ack-live`, {
        method: "POST",
        token: hostToken,
        body: { sessionId },
      });
      return parseSnapshotWrapper(data);
    },

    async removeParticipant(roomId, hostToken, participantId, idempotencyKey, ban = false) {
      const data = await requestJson(`/api/v1/rooms/${roomId}/participants/${participantId}/remove`, {
        method: "POST",
        token: hostToken,
        body: { idempotencyKey, ban },
      });
      return parseSnapshotWrapper(data);
    },
  };
}

export const defaultApiClient: ApiClient = createApiClient();
