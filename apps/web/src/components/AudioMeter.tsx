import type { AudioMeterReading } from "../lib/hostAudioEngine.js";

export interface AudioMeterProps {
  reading: AudioMeterReading;
  muted?: boolean;
  label?: string;
}

/**
 * Horizontal RMS / Peak VU Meter with > -1 dBFS clipping indicator (docs/UI_SPEC.md).
 */
export function AudioMeter({
  reading,
  muted = false,
  label = "Host Output Level",
}: AudioMeterProps) {
  const effectiveRms = muted ? 0 : Math.min(1, Math.max(0, reading.rms));
  const percent = Math.round(effectiveRms * 100);
  const isClipping = !muted && reading.peakDbfs > -1;
  const barColor = isClipping
    ? "bg-[#FF8066]"
    : percent > 75
      ? "bg-[#1E2A5E]"
      : "bg-[#6FA8FF]";

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-[#4A5070]">
        <span className="uppercase tracking-wider">{label}</span>
        <span className="flex items-center gap-2 font-mono text-[#161A2E]">
          {isClipping && (
            <span className="mr-pill mr-pill-coral !px-2 !py-0.5 !text-[10px]">CLIP</span>
          )}
          <span>
            {percent}% ({muted ? "-60.0" : reading.peakDbfs.toFixed(1)} dBFS)
          </span>
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mr-lvl w-full"
      >
        <div
          className={`h-full ${barColor} motion-safe:transition-[width] motion-safe:duration-75`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
