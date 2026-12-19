import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./App.js";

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

  it("renders ProjectorView for /projector/:roomId (never Create Room) and shows required notice without token", () => {
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/projector/room-proj-1");

    render(
      <MemoryRouter initialEntries={["/projector/room-proj-1"]}>
        <App />
      </MemoryRouter>
    );

    expect(screen.getByRole("heading", { name: /Projector Session Required/i })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Host a Room/i })).toBeNull();
  });
});
