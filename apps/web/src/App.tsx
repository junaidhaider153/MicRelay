import { LIMITS } from "@micrelay/contracts";
import { useState } from "react";
import { Route, Routes, useNavigate } from "react-router";
import { defaultApiClient } from "./lib/apiClient.js";
import { saveHostSession } from "./lib/session.js";
import { HostConsole } from "./pages/HostConsole.js";
import { JoinRoom } from "./pages/JoinRoom.js";
import { PocHost } from "./pages/PocHost.js";
import { PocSpeaker } from "./pages/PocSpeaker.js";
import { ProjectorView } from "./pages/ProjectorView.js";

function LandingPage() {
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [maxSlotSeconds, setMaxSlotSeconds] = useState(60);
  const [joinCode, setJoinCode] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    setError(null);

    try {
      const created = await defaultApiClient.createRoom({
        title: title.trim() || "Live Q&A Session",
        maxSlotSeconds,
      });
      saveHostSession(created.roomId, {
        hostToken: created.hostToken,
        projectorToken: created.projectorToken,
        inviteUrl: created.inviteUrl,
        publicCode: created.publicCode,
      });
      void navigate(`/host/${created.roomId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create room");
    } finally {
      setCreating(false);
    }
  };

  const handleJoinCode = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = joinCode.trim().toUpperCase();
    if (cleaned.length === LIMITS.publicCodeLength) {
      void navigate(`/join/${cleaned}`);
    }
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-6 px-6 py-12">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-bold tracking-tight text-white">MicRelay</h1>
        <p className="text-sm text-slate-300">
          Zero-install browser audience microphone platform. Room short codes are{" "}
          {LIMITS.publicCodeLength} characters and display names support up to{" "}
          {LIMITS.displayNameMax} characters.
        </p>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-950/70 px-4 py-2 text-sm text-red-200"
        >
          {error}
        </div>
      )}

      <form
        onSubmit={(e) => void handleCreateRoom(e)}
        className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-900/80 p-5"
      >
        <h2 className="text-lg font-semibold text-white">Host a Room</h2>
        <div className="flex flex-col gap-1">
          <label htmlFor="room-title" className="text-xs font-medium text-slate-300">
            Room Title
          </label>
          <input
            id="room-title"
            type="text"
            required
            minLength={LIMITS.titleMin}
            maxLength={LIMITS.titleMax}
            placeholder="e.g. BSCS Final Year Seminar Q&A"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="max-slot-seconds" className="text-xs font-medium text-slate-300">
            Max Speaker Slot (seconds)
          </label>
          <input
            id="max-slot-seconds"
            type="number"
            min={LIMITS.maxSlotSecondsMin}
            max={LIMITS.maxSlotSecondsMax}
            value={maxSlotSeconds}
            onChange={(e) => setMaxSlotSeconds(Number(e.target.value))}
            className="w-32 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          />
        </div>
        <button
          type="submit"
          disabled={creating}
          className="w-fit rounded-lg bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          {creating ? "Creating Room…" : "Create Room & Open Host Console"}
        </button>
      </form>

      <form
        onSubmit={handleJoinCode}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-800 bg-slate-900/80 p-5"
      >
        <div className="flex flex-col gap-1">
          <label htmlFor="join-code" className="text-xs font-medium text-slate-300">
            Join with {LIMITS.publicCodeLength}-Char Room Code
          </label>
          <input
            id="join-code"
            type="text"
            maxLength={LIMITS.publicCodeLength}
            placeholder="K7M4P9"
            value={joinCode}
            onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
            className="w-40 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm uppercase tracking-widest text-white"
          />
        </div>
        <button
          type="submit"
          disabled={joinCode.trim().length !== LIMITS.publicCodeLength}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-40"
        >
          Join Room
        </button>
      </form>
    </main>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/host/:roomId" element={<HostConsole />} />
      <Route path="/join/:code" element={<JoinRoom />} />
      <Route path="/projector/:roomId" element={<ProjectorView />} />
      {import.meta.env.DEV && <Route path="/poc/host" element={<PocHost />} />}
      {import.meta.env.DEV && <Route path="/poc/speaker" element={<PocSpeaker />} />}
      <Route path="*" element={<LandingPage />} />
    </Routes>
  );
}
