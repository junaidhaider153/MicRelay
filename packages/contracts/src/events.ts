import { z } from "zod";
import {
  ErrorCodeSchema,
  ParticipantSummarySchema,
  QueueItemSchema,
  RoomSnapshotSchema,
  SessionEndReasonSchema,
  TextQuestionSchema,
} from "./schemas.js";

export const EventEnvelopeMetaSchema = z.object({
  eventId: z.string().uuid(),
  roomId: z.string().uuid(),
  roomStateVersion: z.number().int().positive(),
  serverTimestamp: z.string().datetime(),
});

export const SocketAuthSchema = z.object({
  token: z.string().min(1),
  roomId: z.string().uuid(),
});

// Client -> Server Socket.IO Events
export const ClientToServerEvents = {
  ROOM_JOIN: "room:join",
  ROOM_SNAPSHOT_REQUEST: "room:snapshot:request",
  QUEUE_RAISE_HAND: "queue:raise-hand",
  QUEUE_SUBMIT_TEXT: "queue:submit-text",
  QUEUE_CANCEL: "queue:cancel",
  MODERATION_CUT: "moderation:cut",
  HOST_LEVEL: "host:level", // P1 optional: numeric meter only, never audio
} as const;

// Server -> Client Socket.IO Events
export const ServerToClientEvents = {
  ROOM_SNAPSHOT: "room:snapshot",
  PARTICIPANT_JOINED: "participant:joined",
  PARTICIPANT_LEFT: "participant:left",
  QUEUE_UPDATED: "queue:updated",
  QUEUE_POSITION: "queue:position", // Compact per-attendee / projector queue position update (MR-08)
  SPEAKER_APPROVED: "speaker:approved",
  SPEAKER_GRANT: "speaker:grant", // Private socket ONLY — carries short-lived LiveKit token
  SPEAKER_STARTED: "speaker:started",
  SPEAKER_ENDED: "speaker:ended",
  SPOTLIGHT_UPDATED: "spotlight:updated",
  ROOM_LOCKED: "room:locked",
  ROOM_ENDED: "room:ended",
  AUDIO_LEVEL: "audio:level", // P1 optional: host-relayed meter for the projector
  ERROR: "control:error",
} as const;

// --- Client -> Server Payloads ---

export const RoomJoinPayloadSchema = z.object({
  roomId: z.string().uuid(),
});

export const QueueRaiseHandPayloadSchema = z.object({
  idempotencyKey: z.string().uuid(),
});

export const QueueSubmitTextPayloadSchema = z.object({
  idempotencyKey: z.string().uuid(),
  textBody: TextQuestionSchema,
});

export const QueueCancelPayloadSchema = z.object({
  requestId: z.string().uuid(),
});

export const ModerationCutPayloadSchema = z.object({
  idempotencyKey: z.string().uuid(),
});

// --- Server -> Client Payloads ---

export const RoomSnapshotEventSchema = EventEnvelopeMetaSchema.extend({
  snapshot: RoomSnapshotSchema,
});

export const ParticipantJoinedPayloadSchema = EventEnvelopeMetaSchema.extend({
  participant: ParticipantSummarySchema,
  participantCount: z.number().int().nonnegative(),
});

export const ParticipantLeftPayloadSchema = EventEnvelopeMetaSchema.extend({
  participantId: z.string().uuid(),
  participantCount: z.number().int().nonnegative(),
});

export const QueueUpdatedPayloadSchema = EventEnvelopeMetaSchema.extend({
  queue: z.array(QueueItemSchema),
});

/**
 * Compact attendee/projector queue update (MR-08):
 * - Sent to `participant:<id>` ONLY when that attendee's own `(voiceRank, myRequests)` changes.
 * - Sent to `projector:<roomId>` (`voiceRank: 0, myRequests: []`) ONLY when `totalVoiceQueued` changes.
 */
export const QueuePositionPayloadSchema = EventEnvelopeMetaSchema.extend({
  voiceRank: z.number().int().nonnegative(),
  totalVoiceQueued: z.number().int().nonnegative(),
  myRequests: z.array(QueueItemSchema),
});

/**
 * Broadcast to room:<roomId> when a speaker is approved.
 * SECURITY INVARIANT: NEVER includes livekitToken or media credentials.
 */
export const SpeakerApprovedPublicPayloadSchema = EventEnvelopeMetaSchema.extend({
  sessionId: z.string().uuid(),
  participantId: z.string().uuid(),
  displayName: z.string(),
  seatLabel: z.string().nullable(),
  maxSlotSeconds: z.number().int().positive(),
  armDeadlineAt: z.string().datetime(),
});

/**
 * Emitted EXCLUSIVELY to participant:<participantId> private socket via `speaker:grant`.
 * Carries the short-lived (<=180s) LiveKit publish token.
 */
export const SpeakerApprovedPrivatePayloadSchema = SpeakerApprovedPublicPayloadSchema.extend({
  livekitToken: z.string().min(1),
  livekitUrl: z.string().url(),
  tokenExpiresAt: z.string().datetime(),
});

/** "Mic armed": the speaker's track is published (muted PTT-ready). The slot clock starts here. */
export const SpeakerStartedPayloadSchema = EventEnvelopeMetaSchema.extend({
  sessionId: z.string().uuid(),
  participantId: z.string().uuid(),
  trackLiveAt: z.string().datetime(),
  slotDeadlineAt: z.string().datetime(),
});

export const SpeakerEndedPayloadSchema = EventEnvelopeMetaSchema.extend({
  sessionId: z.string().uuid(),
  participantId: z.string().uuid(),
  endReason: SessionEndReasonSchema,
});

export const SpotlightUpdatedPayloadSchema = EventEnvelopeMetaSchema.extend({
  spotlightQuestion: QueueItemSchema.nullable(),
});

export const RoomLockedPayloadSchema = EventEnvelopeMetaSchema.extend({
  locked: z.boolean(),
});

export const RoomEndedPayloadSchema = EventEnvelopeMetaSchema;

export const ControlErrorPayloadSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  idempotencyKey: z.string().uuid().optional(),
});

/** P1 optional: numeric level (0..1) emitted by the host console and relayed to projector sockets only. */
export const AudioLevelPayloadSchema = z.object({
  level: z.number().min(0).max(1),
});

// --- Typed Socket.IO Maps ---

export interface ClientToServerEventMap {
  [ClientToServerEvents.ROOM_JOIN]: (payload: z.infer<typeof RoomJoinPayloadSchema>) => void;
  [ClientToServerEvents.ROOM_SNAPSHOT_REQUEST]: (
    payload: z.infer<typeof RoomJoinPayloadSchema>
  ) => void;
  [ClientToServerEvents.QUEUE_RAISE_HAND]: (
    payload: z.infer<typeof QueueRaiseHandPayloadSchema>
  ) => void;
  [ClientToServerEvents.QUEUE_SUBMIT_TEXT]: (
    payload: z.infer<typeof QueueSubmitTextPayloadSchema>
  ) => void;
  [ClientToServerEvents.QUEUE_CANCEL]: (
    payload: z.infer<typeof QueueCancelPayloadSchema>
  ) => void;
  [ClientToServerEvents.MODERATION_CUT]: (
    payload: z.infer<typeof ModerationCutPayloadSchema>
  ) => void;
  [ClientToServerEvents.HOST_LEVEL]: (payload: z.infer<typeof AudioLevelPayloadSchema>) => void;
}

export interface ServerToClientEventMap {
  [ServerToClientEvents.ROOM_SNAPSHOT]: (payload: z.infer<typeof RoomSnapshotEventSchema>) => void;
  [ServerToClientEvents.PARTICIPANT_JOINED]: (
    payload: z.infer<typeof ParticipantJoinedPayloadSchema>
  ) => void;
  [ServerToClientEvents.PARTICIPANT_LEFT]: (
    payload: z.infer<typeof ParticipantLeftPayloadSchema>
  ) => void;
  [ServerToClientEvents.QUEUE_UPDATED]: (payload: z.infer<typeof QueueUpdatedPayloadSchema>) => void;
  [ServerToClientEvents.QUEUE_POSITION]: (
    payload: z.infer<typeof QueuePositionPayloadSchema>
  ) => void;
  [ServerToClientEvents.SPEAKER_APPROVED]: (
    payload: z.infer<typeof SpeakerApprovedPublicPayloadSchema>
  ) => void;
  [ServerToClientEvents.SPEAKER_GRANT]: (
    payload: z.infer<typeof SpeakerApprovedPrivatePayloadSchema>
  ) => void;
  [ServerToClientEvents.SPEAKER_STARTED]: (
    payload: z.infer<typeof SpeakerStartedPayloadSchema>
  ) => void;
  [ServerToClientEvents.SPEAKER_ENDED]: (payload: z.infer<typeof SpeakerEndedPayloadSchema>) => void;
  [ServerToClientEvents.SPOTLIGHT_UPDATED]: (
    payload: z.infer<typeof SpotlightUpdatedPayloadSchema>
  ) => void;
  [ServerToClientEvents.ROOM_LOCKED]: (payload: z.infer<typeof RoomLockedPayloadSchema>) => void;
  [ServerToClientEvents.ROOM_ENDED]: (payload: z.infer<typeof RoomEndedPayloadSchema>) => void;
  [ServerToClientEvents.AUDIO_LEVEL]: (payload: z.infer<typeof AudioLevelPayloadSchema>) => void;
  [ServerToClientEvents.ERROR]: (payload: z.infer<typeof ControlErrorPayloadSchema>) => void;
}
