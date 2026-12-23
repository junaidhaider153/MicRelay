import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const RoomPolicySchema = z.object({
  version: z.string(),
  room: z
    .object({
      short_code_length: z.number().int().min(4).max(12),
      short_code_alphabet: z.string().min(16),
      invite_token_bytes: z.number().int().min(16).max(64),
      default_inactivity_ttl_minutes: z.number().int().min(5).max(1440),
      max_lifetime_minutes: z.number().int().min(60).max(2880),
      max_participants_control_target: z.number().int().positive(),
      max_active_speakers: z.literal(1),
      max_display_name_length: z.number().int().positive(),
      max_text_question_length: z.number().int().positive(),
    })
    .refine((r) => r.max_lifetime_minutes >= r.default_inactivity_ttl_minutes, {
      message: "room.max_lifetime_minutes must be >= room.default_inactivity_ttl_minutes",
    }),
  speaking: z.object({
    default_max_slot_seconds: z.number().int().min(15).max(300),
    approval_grace_seconds: z.number().int().min(5).max(120),
    disconnect_cut_seconds: z.number().int().min(1).max(60),
    reaper_interval_ms: z.number().int().min(200).max(10_000),
    cut_reconciliation_timeout_ms: z.number().int().min(500).max(10_000),
    media_token_ttl_seconds: z.number().int().min(1).max(180),
    host_media_token_ttl_seconds: z.number().int().min(60).max(3600),
  }),
  auth: z.object({
    host_session_ttl_hours: z.number().int().min(1).max(48),
    projector_session_ttl_hours: z.number().int().min(1).max(48),
    participant_session_ttl_hours: z.number().int().min(1).max(48),
  }),
  rate_limits: z.object({
    join_per_ip_per_minute: z.number().int().positive(),
    code_lookup_per_ip_per_minute: z.number().int().positive(),
    raise_hand_per_participant_per_minute: z.number().int().positive(),
    text_question_per_participant_per_minute: z.number().int().positive(),
    moderation_actions_per_host_per_minute: z.number().int().positive(),
    socket_queue_events_per_10s: z.number().int().positive(),
    socket_cut_events_per_10s: z.number().int().positive(),
    socket_level_events_per_second: z.number().int().positive(),
  }),
  reconnect: z.object({
    initial_backoff_ms: z.number().int().positive(),
    max_backoff_ms: z.number().int().positive(),
    jitter_ratio: z.number().min(0).max(1),
    disconnect_grace_seconds: z.number().int().positive(),
  }),
});

export type RoomPolicy = z.infer<typeof RoomPolicySchema>;

function resolvePolicyPath(explicitPath?: string): string {
  if (explicitPath) return explicitPath;

  const candidates = [
    path.resolve(import.meta.dirname, "../../../../configs/room_policy.yaml"), // apps/api/src/config -> repo root
    path.resolve(import.meta.dirname, "../../../configs/room_policy.yaml"), // apps/api/dist -> repo root
    path.resolve(process.cwd(), "configs/room_policy.yaml"),
    path.resolve(process.cwd(), "../../configs/room_policy.yaml"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not locate configs/room_policy.yaml (checked: ${candidates.join(", ")})`
  );
}

export function loadRoomPolicy(explicitPath?: string): RoomPolicy {
  const filePath = resolvePolicyPath(explicitPath);
  const rawYaml = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = parseYaml(rawYaml);
  return RoomPolicySchema.parse(parsed);
}
