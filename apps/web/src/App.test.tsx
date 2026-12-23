import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";

afterEach(() => {
  cleanup();
});

describe("App", () => {
  it("renders the MicRelay scaffold heading and contract limits", () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <App />
      </MemoryRouter>
    );

    const heading = screen.getByRole("heading", { name: "MicRelay" });
    expect(heading).toBeTruthy();
    expect(screen.getByText(/6 characters/i)).toBeTruthy();
  });

  it("renders ProjectorView for /projector/:roomId (never Create Room) and shows required notice without token", async () => {
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/projector/room-proj-1");

    render(
      <MemoryRouter initialEntries={["/projector/room-proj-1"]}>
        <App />
      </MemoryRouter>
    );

    expect(
      await screen.findByRole("heading", { name: /Projector Session Required/i })
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Host a Room/i })).toBeNull();
  });

  it("renders the Neo-Brutalist 404 Not Found catch-all route with Back to Home and Join with Code", async () => {
    render(
      <MemoryRouter initialEntries={["/this-route-does-not-exist"]}>
        <App />
      </MemoryRouter>
    );

    expect(
      await screen.findByRole("heading", { name: /We Couldn’t Find That Page/i })
    ).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /Back to Home/i }).length).toBeGreaterThan(0);

    const codeInput = screen.getByLabelText<HTMLInputElement>(/6-Char Room Code/i);
    const joinBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Join Room/i });
    expect(joinBtn.disabled).toBe(true);
    fireEvent.change(codeInput, { target: { value: "k7m4p9" } });
    expect(joinBtn.disabled).toBe(false);
  });

  it("renders the /privacy page reflecting MicRelay audio and retention contracts", async () => {
    render(
      <MemoryRouter initialEntries={["/privacy"]}>
        <App />
      </MemoryRouter>
    );

    expect(
      await screen.findByRole("heading", { name: /How MicRelay Protects Your Room/i })
    ).toBeTruthy();
    expect(screen.getByText(/Mics Off Until Approved/i)).toBeTruthy();
    expect(screen.getByText(/Zero Audio Storage/i)).toBeTruthy();
    expect(screen.getByText(/Automatic Room Data Purge/i)).toBeTruthy();
  });

  it("renders Neo-Brutalist ErrorBoundary fallback with Reload and Back to Home recovery", () => {
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    function Bomb(): never {
      throw new Error("Simulated render crash");
    }

    try {
      render(
        <MemoryRouter initialEntries={["/"]}>
          <ErrorBoundary>
            <Bomb />
          </ErrorBoundary>
        </MemoryRouter>
      );

      expect(screen.getByRole("heading", { name: /Something Went Wrong/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Reload$/i })).toBeTruthy();
      expect(screen.getByRole("link", { name: /Back to Home/i })).toBeTruthy();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });
});
