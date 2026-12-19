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
    ? "bg-red-500"
    : percent > 75
      ? "bg-amber-400"
      : "bg-emerald-400";

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-xs text-slate-300">
        <span>{label}</span>
        <span className="flex items-center gap-2 font-mono">
          {isClipping && (
            <span className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
              CLIP
            </span>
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
        className="h-3 w-full overflow-hidden rounded-full bg-slate-800"
      >
        <div
          className={`h-full ${barColor} motion-safe:transition-[width] motion-safe:duration-75`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
