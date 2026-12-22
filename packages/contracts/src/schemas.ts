import { z } from "zod";

/** Shared limits (mirrors configs/room_policy.yaml; `check_consistency.mjs` verifies they agree). */
export const LIMITS = {
  displayNameMax: 40,
  seatLabelMax: 32,
  textQuestionMax: 500,
  titleMin: 2,
  titleMax: 160,
  maxSlotSecondsMin: 15,
  maxSlotSecondsMax: 300,
  publicCodeLength: 6,
} as const;

/** JWT audiences (distinct trust levels, ADR-015). Never accept role/actor from request bodies. */
export const TOKEN_AUDIENCES = {
  HOST: "micrelay:host",
  PROJECTOR: "micrelay:projector",
  PARTICIPANT: "micrelay:participant",
} as const;

/** Shared LiveKit identity prefixes so API token grants and Web subscriber filters never drift. */
export const MEDIA_IDENTITY_PREFIXES = {
  HOST: "host_",
  LISTENER: "listener_",
} as const;

// Strip control chars, zero-width chars and bidi override/isolate marks (anti-spoofing), normalize to NFC.
const INLINE_JUNK = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const MULTILINE_JUNK = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const cleanInline = (v: string) => v.normalize("NFC").replace(INLINE_JUNK, "").replace(/\s+/g, " ").trim();
const cleanMultiline = (v: string) => v.normalize("NFC").replace(MULTILINE_JUNK, "").trim();

/** Unicode-friendly (Urdu, Arabic, CJK...) display text. Render with dir="auto" in the UI. */
export const DisplayNameSchema = z.string().transform(cleanInline).pipe(z.string().min(1).max(LIMITS.displayNameMax));
export const SeatLabelSchema = z.string().transform(cleanInline).pipe(z.string().max(LIMITS.seatLabelMax));
export const TextQuestionSchema = z.string().transform(cleanMultiline).pipe(z.string().min(1).max(LIMITS.textQuestionMax));

// `locked` is a separate boolean on the room (not a status) so REVOKING never loses lock state.
export const RoomStatusSchema = z.enum(["OPEN", "REVOKING", "ENDED"]);
export const RequestTypeSchema = z.enum(["VOICE", "TEXT"]);
export const RequestStatusSchema = z.enum([
  "QUEUED",
  "APPROVED",
  "SPEAKING",
  "COMPLETED",
  "REJECTED",
  "CANCELLED",
  "REMOVED",
]);
export const SessionEndReasonSchema = z.enum([
  "HOST_CUT",
  "PARTICIPANT_FINISHED",
  "TIMEOUT",
  "DISCONNECT",
  "ROOM_ENDED",
  "MEDIA_GRANT_FAILED",
  "GRACE_EXPIRED",
  "PARTICIPANT_REMOVED",
  "SERVER_RECOVERY",
]);
export const ParticipantConnectionStateSchema = z.enum([
  "CONNECTED",
  "DISCONNECTED",
  "REMOVED",
  "BANNED",
]);

export const ErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "ROOM_NOT_FOUND",
  "ROOM_LOCKED",
  "ROOM_REVOKING",
  "ROOM_ENDED",
  "ACTIVE_SPEAKER_EXISTS",
  "REQUEST_NOT_FOUND",
  "REQUEST_NOT_ACTIONABLE",
  "PARTICIPANT_NOT_CONNECTED",
  "PARTICIPANT_REMOVED",
  "NOT_ACTIVE_SPEAKER",
  "RATE_LIMITED",
  "MEDIA_UNAVAILABLE",
  "INTERNAL_ERROR",
]);

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const MediaGrantSchema = z.object({
  livekitUrl: z.string().url(),
  token: z.string().min(1),
  expiresAt: z.string().datetime(),
});

/** Phase 0 dev-only PoC token schemas (route is disabled when NODE_ENV === "production"). */
export const PocTokenRoleSchema = z.enum(["host", "speaker"]);

export const PocTokenRequestSchema = z.object({
  role: PocTokenRoleSchema,
  roomName: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{2,64}$/, "roomName must be 2-64 alphanumeric, underscore, or hyphen characters")
    .default("micrelay-poc"),
  identity: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{2,64}$/, "identity must be 2-64 alphanumeric, dot, underscore, or hyphen characters")
    .optional(),
});

export const PocTokenResponseSchema = MediaGrantSchema.extend({
  roomName: z.string().min(2).max(64),
  identity: z.string().min(2).max(120),
  role: PocTokenRoleSchema,
});

// --- Request Bodies ---

export const CreateRoomBodySchema = z.object({
  title: z.string().transform(cleanInline).pipe(z.string().min(LIMITS.titleMin).max(LIMITS.titleMax)),
  maxSlotSeconds: z.number().int().min(LIMITS.maxSlotSecondsMin).max(LIMITS.maxSlotSecondsMax).default(60),
});

export const JoinRoomBodySchema = z
  .object({
    inviteToken: z.string().min(16).max(128).optional(),
    publicCode: z.string().trim().toUpperCase().length(LIMITS.publicCodeLength).optional(),
    displayName: DisplayNameSchema,
    seatLabel: SeatLabelSchema.optional(),
  })
  .refine((v) => Boolean(v.inviteToken || v.publicCode), {
    message: "Either inviteToken or publicCode is required",
  });

/** `idempotencyKey` = client-generated UUID for safe retries. The server returns its own row `id` (= `requestId` in routes). */
export const CreateRequestBodySchema = z
  .object({
    idempotencyKey: z.string().uuid(),
    requestType: RequestTypeSchema,
    textBody: TextQuestionSchema.optional(),
  })
  .refine(
    (v) => v.requestType === "VOICE" || (v.requestType === "TEXT" && Boolean(v.textBody)),
    { message: "textBody is required when requestType is TEXT" }
  )
  .refine((v) => v.requestType !== "VOICE" || v.textBody === undefined, {
    message: "textBody must be omitted when requestType is VOICE",
  });

/** approve / reject / complete a queue item (target = `:requestId` route param). */
export const ModerationActionBodySchema = z.object({
  idempotencyKey: z.string().uuid(),
  reason: z.string().transform(cleanInline).pipe(z.string().max(160)).optional(),
});

/** POST /speaker/cut (host) and POST /speaker/finish (the active speaker). */
export const SpeakerActionBodySchema = z.object({
  idempotencyKey: z.string().uuid(),
});

/** POST /speaker/ack-live (host-only primary "mic armed" confirmation, ADR-024; always enabled). */
export const AckLiveBodySchema = z.object({
  sessionId: z.string().uuid(),
});

export const RemoveParticipantBodySchema = z.object({
  idempotencyKey: z.string().uuid(),
  ban: z.boolean().default(false),
});

export const LockRoomBodySchema = z.object({
  locked: z.boolean(),
});

export const SpotlightTextBodySchema = z.object({
  requestId: z.string().uuid().nullable(), // null clears spotlight from Projector Mode
});

// --- Domain Snapshots & Responses ---

export const ParticipantSummarySchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  seatLabel: z.string().nullable(),
  connectionState: ParticipantConnectionStateSchema,
});

export const QueueItemSchema = z.object({
  id: z.string().uuid(),
  participantId: z.string().uuid(),
  displayName: z.string(),
  seatLabel: z.string().nullable(),
  connectionState: ParticipantConnectionStateSchema,
  requestType: RequestTypeSchema,
  textBody: z.string().nullable(),
  status: RequestStatusSchema,
  sequenceNo: z.number().int().positive(),
  requestedAt: z.string().datetime(),
});

export const ActiveSpeakerSchema = z.object({
  sessionId: z.string().uuid(),
  participantId: z.string().uuid(),
  displayName: z.string(),
  seatLabel: z.string().nullable(),
  startedAt: z.string().datetime(),
  armDeadlineAt: z.string().datetime(), // speaker must arm mic before this (approval grace)
  trackLiveAt: z.string().datetime().nullable(), // mic armed -> slot clock starts
  slotDeadlineAt: z.string().datetime().nullable(),
});

export const RoomSnapshotSchema = z.object({
  roomId: z.string().uuid(),
  title: z.string(),
  publicCode: z.string(),
  status: RoomStatusSchema,
  locked: z.boolean(),
  version: z.number().int().positive(),
  maxSlotSeconds: z.number().int().positive(),
  participantCount: z.number().int().nonnegative(),
  activeSpeaker: ActiveSpeakerSchema.nullable(),
  spotlightQuestion: QueueItemSchema.nullable(),
  queue: z.array(QueueItemSchema),
  serverTime: z.string().datetime(),
});

export const CreateRoomResponseSchema = z.object({
  roomId: z.string().uuid(),
  title: z.string(),
  publicCode: z.string().length(LIMITS.publicCodeLength),
  inviteUrl: z.string().url(),
  hostToken: z.string().min(1), // persist in localStorage (key per roomId) so a page refresh never loses the console
  projectorToken: z.string().min(1), // Read-only JWT; pass to /projector/:roomId in the URL FRAGMENT (#pt=...), never the query
  hostMedia: MediaGrantSchema,
  snapshot: RoomSnapshotSchema,
});

export const RoomLookupResponseSchema = z.object({
  roomId: z.string().uuid(),
  title: z.string(),
  publicCode: z.string().length(LIMITS.publicCodeLength),
  status: RoomStatusSchema,
  locked: z.boolean(),
});

export const JoinRoomResponseSchema = z.object({
  participantId: z.string().uuid(),
  participantToken: z.string().min(1), // Control-plane JWT ONLY; zero LiveKit media grant
  snapshot: RoomSnapshotSchema,
});

export type CreateRequestBody = z.infer<typeof CreateRequestBodySchema>;
export type RoomStatus = z.infer<typeof RoomStatusSchema>;
export type RequestType = z.infer<typeof RequestTypeSchema>;
export type RequestStatus = z.infer<typeof RequestStatusSchema>;
export type SessionEndReason = z.infer<typeof SessionEndReasonSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
export type MediaGrant = z.infer<typeof MediaGrantSchema>;
export type PocTokenRole = z.infer<typeof PocTokenRoleSchema>;
export type PocTokenRequest = z.infer<typeof PocTokenRequestSchema>;
export type PocTokenResponse = z.infer<typeof PocTokenResponseSchema>;
export type ParticipantSummary = z.infer<typeof ParticipantSummarySchema>;
export type QueueItem = z.infer<typeof QueueItemSchema>;
export type ActiveSpeaker = z.infer<typeof ActiveSpeakerSchema>;
export type RoomSnapshot = z.infer<typeof RoomSnapshotSchema>;
export type CreateRoomResponse = z.infer<typeof CreateRoomResponseSchema>;
export type RoomLookupResponse = z.infer<typeof RoomLookupResponseSchema>;
export type JoinRoomResponse = z.infer<typeof JoinRoomResponseSchema>;
