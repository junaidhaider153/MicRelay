/**
 * Pure audio capture constraints, track diagnostics, ICE stats parsing, and
 * single-flight PTT mute/unmute controller (mirrors configs/audio_dsp.yaml & ADR-020).
 */

export const CAPTURE_DEFAULTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  opusTargetBitrateBps: 32_000,
} as const;

export interface SafeAudioCaptureConstraints {
  channelCount?: { ideal: number };
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

export interface TrackSettingsDiagnostics {
  sampleRate: number | null;
  channelCount: number | null;
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
}

export type IceCandidateKind = "host" | "srflx" | "prflx" | "relay" | "unknown";

export interface IceDiagnostics {
  localCandidateType: IceCandidateKind;
  remoteCandidateType: IceCandidateKind;
  protocol: string | null;
  /** ICE transport RTT only (ms) — NOT end-to-end phone-to-PA latency (AGENTS.md §1.6). */
  currentRoundTripTimeMs: number | null;
}

export interface HostAudioTelemetry {
  localCandidateType: IceCandidateKind;
  remoteCandidateType: IceCandidateKind;
  protocol: string | null;
  /** ICE transport RTT only (ms) — NOT end-to-end phone-to-PA latency (AGENTS.md §1.6). */
  iceRttMs: number | null;
  jitterMs: number | null;
  packetsLost: number | null;
  packetsReceived: number | null;
  packetLossPct: number | null;
}

export const EMPTY_HOST_TELEMETRY: Readonly<HostAudioTelemetry> = {
  localCandidateType: "unknown",
  remoteCandidateType: "unknown",
  protocol: null,
  iceRttMs: null,
  jitterMs: null,
  packetsLost: null,
  packetsReceived: null,
  packetLossPct: null,
};

/**
 * Builds getUserMedia / LiveKit AudioCaptureOptions while feature-detecting
 * supported constraints so restricted mobile browsers never throw OverconstrainedError.
 */
export function buildSafeAudioConstraints(
  supported?: MediaTrackSupportedConstraints
): SafeAudioCaptureConstraints {
  const constraints: SafeAudioCaptureConstraints = {};
  const flags =
    supported ??
    (typeof navigator !== "undefined" &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.getSupportedConstraints === "function"
      ? navigator.mediaDevices.getSupportedConstraints()
      : undefined);

  if (!flags || flags.channelCount !== false) {
    constraints.channelCount = { ideal: CAPTURE_DEFAULTS.channelCount };
  }
  if (!flags || flags.echoCancellation !== false) {
    constraints.echoCancellation = CAPTURE_DEFAULTS.echoCancellation;
  }
  if (!flags || flags.noiseSuppression !== false) {
    constraints.noiseSuppression = CAPTURE_DEFAULTS.noiseSuppression;
  }
  if (!flags || flags.autoGainControl !== false) {
    constraints.autoGainControl = CAPTURE_DEFAULTS.autoGainControl;
  }

  return constraints;
}

/**
 * Extracts strictly non-PII audio settings from MediaStreamTrack.getSettings().
 * Intentionally omits deviceId/groupId.
 */
export function extractTrackSettings(
  track: Pick<MediaStreamTrack, "getSettings">
): TrackSettingsDiagnostics {
  const s = track.getSettings();
  return {
    sampleRate: typeof s.sampleRate === "number" ? s.sampleRate : null,
    channelCount: typeof s.channelCount === "number" ? s.channelCount : null,
    echoCancellation: typeof s.echoCancellation === "boolean" ? s.echoCancellation : null,
    noiseSuppression: typeof s.noiseSuppression === "boolean" ? s.noiseSuppression : null,
    autoGainControl: typeof s.autoGainControl === "boolean" ? s.autoGainControl : null,
  };
}

function normalizeCandidateType(value: unknown): IceCandidateKind {
  if (value === "host" || value === "srflx" || value === "prflx" || value === "relay") {
    return value;
  }
  return "unknown";
}

interface GenericStatRecord {
  id?: string;
  type?: string;
  state?: string;
  nominated?: boolean;
  selected?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
  protocol?: string;
  currentRoundTripTime?: number;
}

/**
 * Extracts active ICE candidate pair diagnostics from an RTCStatsReport.
 */
export function parseIceDiagnostics(
  report: Iterable<[string, unknown]> | RTCStatsReport | undefined | null
): IceDiagnostics {
  const empty: IceDiagnostics = {
    localCandidateType: "unknown",
    remoteCandidateType: "unknown",
    protocol: null,
    currentRoundTripTimeMs: null,
  };

  if (!report) {
    return empty;
  }

  const localCandidates = new Map<string, GenericStatRecord>();
  const remoteCandidates = new Map<string, GenericStatRecord>();
  const candidatePairs: GenericStatRecord[] = [];
  let selectedPairId: string | undefined;

  for (const [, raw] of report) {
    if (typeof raw !== "object" || raw === null) continue;
    const stat = raw as GenericStatRecord & { selectedCandidatePairId?: string };

    if (stat.type === "transport" && typeof stat.selectedCandidatePairId === "string") {
      selectedPairId = stat.selectedCandidatePairId;
    } else if (stat.type === "local-candidate" && typeof stat.id === "string") {
      localCandidates.set(stat.id, stat);
    } else if (stat.type === "remote-candidate" && typeof stat.id === "string") {
      remoteCandidates.set(stat.id, stat);
    } else if (stat.type === "candidate-pair") {
      candidatePairs.push(stat);
    }
  }

  const activePair =
    (selectedPairId ? candidatePairs.find((p) => p.id === selectedPairId) : undefined) ??
    candidatePairs.find((p) => p.state === "succeeded" && (p.nominated === true || p.selected === true)) ??
    candidatePairs.find((p) => p.state === "succeeded");

  if (!activePair) {
    return empty;
  }

  const local = activePair.localCandidateId
    ? localCandidates.get(activePair.localCandidateId)
    : undefined;
  const remote = activePair.remoteCandidateId
    ? remoteCandidates.get(activePair.remoteCandidateId)
    : undefined;

  return {
    localCandidateType: normalizeCandidateType(local?.candidateType),
    remoteCandidateType: normalizeCandidateType(remote?.candidateType),
    protocol: typeof local?.protocol === "string" ? local.protocol : null,
    currentRoundTripTimeMs:
      typeof activePair.currentRoundTripTime === "number" &&
      Number.isFinite(activePair.currentRoundTripTime)
        ? Math.round(activePair.currentRoundTripTime * 1000)
        : null,
  };
}

/**
 * Parses host receive-only WebRTC telemetry from an RTCStatsReport (Ticket T2.5).
 * Combines active ICE candidate pair diagnostics with inbound audio RTP jitter & packet loss.
 */
export function parseHostAudioTelemetry(
  report: Iterable<[string, unknown]> | RTCStatsReport | undefined | null
): HostAudioTelemetry {
  if (!report) {
    return { ...EMPTY_HOST_TELEMETRY };
  }

  const entries: Array<[string, unknown]> = Array.from(report);
  const ice = parseIceDiagnostics(entries);

  let jitterMs: number | null = null;
  let packetsLost: number | null = null;
  let packetsReceived: number | null = null;

  for (const [, raw] of entries) {
    if (typeof raw !== "object" || raw === null) continue;
    const stat = raw as {
      type?: unknown;
      kind?: unknown;
      mediaType?: unknown;
      jitter?: unknown;
      packetsLost?: unknown;
      packetsReceived?: unknown;
    };

    const isInboundAudio =
      stat.type === "inbound-rtp" && (stat.kind === "audio" || stat.mediaType === "audio");
    if (!isInboundAudio) continue;

    if (typeof stat.jitter === "number" && Number.isFinite(stat.jitter) && stat.jitter >= 0) {
      jitterMs = Math.round(stat.jitter * 1000 * 10) / 10;
    }
    if (typeof stat.packetsLost === "number" && Number.isFinite(stat.packetsLost)) {
      packetsLost = Math.max(0, Math.round(stat.packetsLost));
    }
    if (typeof stat.packetsReceived === "number" && Number.isFinite(stat.packetsReceived)) {
      packetsReceived = Math.max(0, Math.round(stat.packetsReceived));
    }
    break;
  }

  let packetLossPct: number | null = null;
  if (packetsLost !== null && packetsReceived !== null) {
    const total = packetsLost + packetsReceived;
    packetLossPct = total > 0 ? Math.round((packetsLost / total) * 1000) / 10 : 0;
  }

  return {
    localCandidateType: ice.localCandidateType,
    remoteCandidateType: ice.remoteCandidateType,
    protocol: ice.protocol,
    iceRttMs: ice.currentRoundTripTimeMs,
    jitterMs,
    packetsLost,
    packetsReceived,
    packetLossPct,
  };
}

export interface MutableAudioTrackLike {
  mute(): Promise<unknown>;
  unmute(): Promise<unknown>;
}

export interface TransmitController {
  setTransmitting: (active: boolean) => Promise<void>;
  markDisconnected: () => void;
  getDesiredState: () => boolean;
}

/**
 * Serializes PTT mute/unmute transitions against a single `desiredTransmitting` target
 * so a rapid press-and-release while `unmute()` is still in flight can never leave
 * the microphone stuck unmuted.
 */
export function createTransmitController(track: MutableAudioTrackLike): TransmitController {
  let desiredTransmitting = false;
  let appliedTransmitting = false;
  let disconnected = false;
  let inFlight: Promise<void> | null = null;

  const reconcile = async (): Promise<void> => {
    while (true) {
      const target = disconnected ? false : desiredTransmitting;
      if (target === appliedTransmitting) {
        return;
      }

      if (target) {
        await track.unmute();
        appliedTransmitting = true;
      } else {
        await track.mute();
        appliedTransmitting = false;
      }
    }
  };

  return {
    setTransmitting: (active: boolean) => {
      desiredTransmitting = disconnected ? false : active;
      if (!inFlight) {
        inFlight = reconcile().finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
    markDisconnected: () => {
      disconnected = true;
      desiredTransmitting = false;
    },
    getDesiredState: () => desiredTransmitting,
  };
}
