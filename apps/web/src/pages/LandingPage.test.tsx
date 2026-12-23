import type { CreateRoomResponse } from "@micrelay/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../lib/apiClient.js";
import { loadHostSession } from "../lib/session.js";
import { LandingPage, normalizeJoinCode } from "./LandingPage.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";

function HostRouteProbe() {
  const { roomId } = useParams<{ roomId: string }>();
  return <div data-testid="host-route-probe">HOST:{roomId}</div>;
}

function JoinRouteProbe() {
  const { code } = useParams<{ code: string }>();
  return <div data-testid="join-route-probe">JOIN:{code}</div>;
}

function makeCreatedRoom(): CreateRoomResponse {
  return {
    roomId: ROOM_ID,
    title: "Seminar Q&A",
    publicCode: "K7M4P9",
    inviteUrl: "https://micrelay.test/join/K7M4P9#t=inv123",
    hostToken: "host-jwt-1",
    projectorToken: "proj-jwt-1",
    hostMedia: {
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-host-jwt",
      expiresAt: "2026-12-20T12:00:00.000Z",
    },
    snapshot: {
      roomId: ROOM_ID,
      title: "Seminar Q&A",
      publicCode: "K7M4P9",
      status: "OPEN",
      locked: false,
      version: 1,
      maxSlotSeconds: 60,
      participantCount: 0,
      activeSpeaker: null,
      queue: [],
      spotlightQuestion: null,
      serverTime: "2026-12-20T10:00:00.000Z",
    },
  };
}

function createMockApiClient(): ApiClient {
  return {
    createRoom: vi.fn<ApiClient["createRoom"]>().mockResolvedValue(makeCreatedRoom()),
    lookupRoom: vi.fn(),
    joinRoom: vi.fn(),
    getRoomSnapshot: vi.fn(),
    issueHostMediaToken: vi.fn(),
    setRoomLocked: vi.fn(),
    setSpotlight: vi.fn(),
    endRoom: vi.fn(),
    createRequest: vi.fn(),
    cancelRequest: vi.fn(),
    approveRequest: vi.fn(),
    rejectRequest: vi.fn(),
    completeTextRequest: vi.fn(),
    cutActiveSpeaker: vi.fn(),
    finishSpeaking: vi.fn(),
    ackTrackLive: vi.fn(),
    removeParticipant: vi.fn(),
  };
}

describe("LandingPage & 15-Second Solo Self-Test (T2.4)", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("normalizes 6-char Join Code by stripping whitespace & hyphens before uppercasing and navigating", () => {
    expect(normalizeJoinCode(" k7m-4p9 ")).toBe("K7M4P9");
    expect(normalizeJoinCode("ab - 23 cd")).toBe("AB23CD");

    const api = createMockApiClient();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<LandingPage apiClient={api} />} />
          <Route path="/join/:code" element={<JoinRouteProbe />} />
        </Routes>
      </MemoryRouter>
    );

    const codeInput = screen.getByLabelText<HTMLInputElement>(/6-Char Room Code/i);
    const joinBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Join Room/i });
    expect(joinBtn.disabled).toBe(true);

    fireEvent.change(codeInput, { target: { value: " k7m-4p9 " } });
    expect(joinBtn.disabled).toBe(false);

    fireEvent.click(joinBtn);
    expect(screen.getByTestId("join-route-probe").textContent).toBe("JOIN:K7M4P9");
  });

  it("disables room creation while createRoom is in flight, persists host session, navigates to /host/:roomId, and shows inline error on failure", async () => {
    const api = createMockApiClient();
    let resolveCreate: ((value: CreateRoomResponse) => void) | null = null;
    vi.mocked(api.createRoom)
      .mockRejectedValueOnce(new Error("Service temporarily unavailable"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCreate = resolve;
          })
      );

    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<LandingPage apiClient={api} />} />
          <Route path="/host/:roomId" element={<HostRouteProbe />} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.change(screen.getByLabelText(/Room Title/i), {
      target: { value: "Seminar Q&A" },
    });

    const submitBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: /Create Room & Open Host Console/i,
    });

    // First attempt fails -> inline error shown
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Service temporarily unavailable");
    });

    // Second attempt in flight -> submit disabled until resolved
    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);
    expect(api.createRoom).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveCreate?.(makeCreatedRoom());
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId("host-route-probe").textContent).toBe(`HOST:${ROOM_ID}`);
    });
    expect(loadHostSession(ROOM_ID)).toMatchObject({
      hostToken: "host-jwt-1",
      projectorToken: "proj-jwt-1",
      publicCode: "K7M4P9",
    });
  });

  it("opens 15-Second Solo Self-Test modal, closes on Escape and backdrop click, runs clearly badged DEMO walkthrough without API calls, and launches live self-test room", async () => {
    const api = createMockApiClient();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<LandingPage apiClient={api} />} />
          <Route path="/host/:roomId" element={<HostRouteProbe />} />
        </Routes>
      </MemoryRouter>
    );

    // Open modal
    fireEvent.click(screen.getByRole("button", { name: /^15-Second Solo Self-Test$/i }));
    const dialog = screen.getByRole("dialog", { name: /15-Second Solo Self-Test/i });
    expect(dialog).toBeTruthy();

    // Escape closes modal cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /15-Second Solo Self-Test/i })).toBeNull();

    // Re-open and verify backdrop click closes modal
    fireEvent.click(screen.getByRole("button", { name: /Open 15-Second Solo Self-Test/i }));
    const backdrop = screen.getByRole("dialog", { name: /15-Second Solo Self-Test/i });
    fireEvent.click(backdrop);
    expect(screen.queryByRole("dialog", { name: /15-Second Solo Self-Test/i })).toBeNull();

    // Re-open and step through the clearly badged DEMO queue walkthrough (zero API calls)
    fireEvent.click(screen.getByRole("button", { name: /^15-Second Solo Self-Test$/i }));
    const demoSection = screen.getByRole("region", { name: /DEMO Queue Walkthrough/i });
    expect(within(demoSection).getByText("DEMO")).toBeTruthy();
    expect(within(demoSection).getByText(/Simulated Queue Walkthrough \(No Real Audio\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Demo: Raise Hand/i }));
    expect(screen.getByTestId("demo-stage-status").textContent).toContain("Queued #1");

    fireEvent.click(screen.getByRole("button", { name: /Demo: Host Approve/i }));
    expect(screen.getByTestId("demo-stage-status").textContent).toContain("Host Approved");

    fireEvent.click(screen.getByRole("button", { name: /Demo: Enable Mic/i }));
    expect(screen.getByTestId("demo-stage-status").textContent).toContain("Mic Armed");

    fireEvent.click(screen.getByRole("button", { name: /Demo: Hold to Talk/i }));
    expect(screen.getByTestId("demo-stage-status").textContent).toContain("DEMO ON AIR");

    fireEvent.click(screen.getByRole("button", { name: /Demo: Mute Mic/i }));
    expect(screen.getByTestId("demo-stage-status").textContent).toContain("Step 1");
    expect(api.createRoom).not.toHaveBeenCalled();

    // Launch live self-test room creates real room via API
    fireEvent.click(screen.getByRole("button", { name: /Launch Live Self-Test Room/i }));
    await waitFor(() => {
      expect(api.createRoom).toHaveBeenCalledWith({
        title: "Solo Self-Test",
        maxSlotSeconds: 60,
      });
      expect(screen.getByTestId("host-route-probe").textContent).toBe(`HOST:${ROOM_ID}`);
    });
  });

  it("aligns Capabilities nav label, smooth-scrolls without cluttering URL hash, clears initial hash via replaceState, and links /privacy", () => {
    const api = createMockApiClient();
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    window.history.replaceState(null, "", "/#host-room-card");

    render(
      <MemoryRouter initialEntries={["/#host-room-card"]}>
        <Routes>
          <Route path="/" element={<LandingPage apiClient={api} />} />
          <Route path="/privacy" element={<div data-testid="privacy-route-probe">PRIVACY</div>} />
        </Routes>
      </MemoryRouter>
    );

    // Initial-load hash scrolls to target and settles address bar cleanly on `/`
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe("");

    // Nav label matches Capabilities section heading and scrolls cleanly without pushing #how-it-works
    const capabilitiesLink = screen.getByRole("link", { name: /^Capabilities$/i });
    expect(capabilitiesLink).toBeTruthy();
    fireEvent.click(capabilitiesLink);
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(2);
    expect(window.location.hash).toBe("");

    // Footer links to /privacy
    const privacyLink = screen.getByRole("link", { name: /^Privacy$/i });
    expect(privacyLink.getAttribute("href")).toBe("/privacy");
  });
});
