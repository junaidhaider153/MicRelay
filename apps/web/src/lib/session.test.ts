import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildHostRecoveryUrl,
  buildProjectorUrl,
  clearParticipantSession,
  clearProjectorToken,
  consumeInviteTokenFromHash,
  loadHostSession,
  loadParticipantSession,
  parseHashParam,
  resolveHostSession,
  resolveProjectorToken,
  saveHostSession,
  saveParticipantSession,
} from "./session.js";

describe("session storage & URL-fragment recovery", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("persists and reloads host sessions under micrelay:host:<roomId>", () => {
    saveHostSession("room-123", {
      hostToken: "host-jwt-abc",
      projectorToken: "proj-jwt-xyz",
      inviteUrl: "https://example.test/join/K7M4P9#t=inv",
      publicCode: "K7M4P9",
    });

    const loaded = loadHostSession("room-123");
    expect(loaded).toEqual({
      hostToken: "host-jwt-abc",
      projectorToken: "proj-jwt-xyz",
      inviteUrl: "https://example.test/join/K7M4P9#t=inv",
      publicCode: "K7M4P9",
    });
    expect(window.localStorage.getItem("micrelay:host:room-123")).toContain("host-jwt-abc");
  });

  it("extracts #ht= and #pt= from URL hash, persists them, and strips the fragment while preserving query params", () => {
    window.history.replaceState(null, "", "/host/room-456?view=compact#ht=recovered-host-jwt&pt=proj-jwt");

    const resolved = resolveHostSession("room-456");
    expect(resolved).toEqual({
      hostToken: "recovered-host-jwt",
      projectorToken: "proj-jwt",
    });
    expect(loadHostSession("room-456")).toEqual({
      hostToken: "recovered-host-jwt",
      projectorToken: "proj-jwt",
    });
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/host/room-456");
    expect(window.location.search).toBe("?view=compact");
  });

  it("builds recovery and projector URLs using fragments (#ht= / #pt=), never query strings", () => {
    const recovery = buildHostRecoveryUrl("room-789", "secret.host.jwt", "https://micrelay.test");
    const projector = buildProjectorUrl("room-789", "secret.proj.jwt", "https://micrelay.test");

    expect(recovery).toBe("https://micrelay.test/host/room-789#ht=secret.host.jwt");
    expect(recovery).not.toContain("?ht=");
    expect(projector).toBe("https://micrelay.test/projector/room-789#pt=secret.proj.jwt");
    expect(projector).not.toContain("?pt=");
    expect(parseHashParam("#ht=abc&pt=def", "ht")).toBe("abc");
    expect(parseHashParam("#ht=abc&pt=def", "pt")).toBe("def");
    expect(parseHashParam("", "ht")).toBeNull();
  });

  it("saves, loads, and clears participant sessions", () => {
    saveParticipantSession("room-p1", {
      participantId: "p-1",
      participantToken: "part-jwt",
      displayName: "Zainab",
    });
    expect(loadParticipantSession("room-p1")).toEqual({
      participantId: "p-1",
      participantToken: "part-jwt",
      displayName: "Zainab",
    });

    clearParticipantSession("room-p1");
    expect(loadParticipantSession("room-p1")).toBeNull();
  });

  it("extracts #t= invite token from hash and strips the fragment immediately", () => {
    window.history.replaceState(null, "", "/join/K7M4P9#t=invite-secret-123");
    const token = consumeInviteTokenFromHash();
    expect(token).toBe("invite-secret-123");
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/join/K7M4P9");
    expect(consumeInviteTokenFromHash()).toBeNull();
  });

  it("extracts #pt= projector token into sessionStorage, strips hash, reloads from sessionStorage, and clears cleanly", () => {
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/projector/room-proj-2#pt=proj-jwt-999");

    expect(resolveProjectorToken("room-proj-2")).toBe("proj-jwt-999");
    expect(window.location.hash).toBe("");
    expect(window.sessionStorage.getItem("micrelay:projector:room-proj-2")).toBe("proj-jwt-999");

    // Subsequent reload without hash still resolves from sessionStorage
    expect(resolveProjectorToken("room-proj-2")).toBe("proj-jwt-999");

    clearProjectorToken("room-proj-2");
    expect(resolveProjectorToken("room-proj-2")).toBeNull();
  });
});
