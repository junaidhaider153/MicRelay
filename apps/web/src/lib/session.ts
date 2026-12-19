/**
 * Client session token persistence & URL-fragment recovery (docs/TDD.md §2.7, ADR-025).
 * SECURITY:
 * - Never place tokens in query strings.
 * - Immediately strip `#ht=` / `#pt=` / `#t=` fragments after ingesting them into storage.
 */

export interface StoredHostSession {
  hostToken: string;
  projectorToken?: string;
  inviteUrl?: string;
  publicCode?: string;
}

export interface StoredParticipantSession {
  participantId: string;
  participantToken: string;
  displayName: string;
}

export function hostStorageKey(roomId: string): string {
  return `micrelay:host:${roomId}`;
}

export function participantStorageKey(roomId: string): string {
  return `micrelay:p:${roomId}`;
}

export function projectorStorageKey(roomId: string): string {
  return `micrelay:projector:${roomId}`;
}

export function saveHostSession(roomId: string, session: StoredHostSession): void {
  try {
    window.localStorage.setItem(hostStorageKey(roomId), JSON.stringify(session));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function loadHostSession(roomId: string): StoredHostSession | null {
  try {
    const raw = window.localStorage.getItem(hostStorageKey(roomId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredHostSession>;
    if (typeof parsed.hostToken !== "string" || parsed.hostToken.length === 0) {
      return null;
    }
    return {
      hostToken: parsed.hostToken,
      ...(typeof parsed.projectorToken === "string"
        ? { projectorToken: parsed.projectorToken }
        : {}),
      ...(typeof parsed.inviteUrl === "string" ? { inviteUrl: parsed.inviteUrl } : {}),
      ...(typeof parsed.publicCode === "string" ? { publicCode: parsed.publicCode } : {}),
    };
  } catch {
    return null;
  }
}

export function parseHashParam(hash: string, key: string): string | null {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!clean) return null;
  const params = new URLSearchParams(clean);
  const value = params.get(key);
  return value && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Ingests `#ht=<hostToken>` (and optional `#pt=<projectorToken>`) from the current URL fragment,
 * persists it to `localStorage`, strips the hash from the browser URL, and returns the session.
 */
export function resolveHostSession(roomId: string): StoredHostSession | null {
  const existing = loadHostSession(roomId);
  if (typeof window === "undefined") {
    return existing;
  }

  const hashHostToken = parseHashParam(window.location.hash, "ht");
  const hashProjectorToken = parseHashParam(window.location.hash, "pt");

  if (hashHostToken) {
    const merged: StoredHostSession = {
      ...existing,
      hostToken: hashHostToken,
      ...(hashProjectorToken ? { projectorToken: hashProjectorToken } : {}),
    };
    saveHostSession(roomId, merged);

    // Strip fragment from address bar so the token does not linger in history/screenshots.
    try {
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(null, "", cleanUrl);
    } catch {
      // Ignore history API restrictions in embedded environments.
    }
    return merged;
  }

  return existing;
}

export function buildHostRecoveryUrl(roomId: string, hostToken: string, origin?: string): string {
  const base = origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  return `${base}/host/${roomId}#ht=${encodeURIComponent(hostToken)}`;
}

export function buildProjectorUrl(
  roomId: string,
  projectorToken: string,
  origin?: string
): string {
  const base = origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  return `${base}/projector/${roomId}#pt=${encodeURIComponent(projectorToken)}`;
}

export function saveParticipantSession(roomId: string, session: StoredParticipantSession): void {
  try {
    window.localStorage.setItem(participantStorageKey(roomId), JSON.stringify(session));
  } catch {
    // Ignore storage failures.
  }
}

export function loadParticipantSession(roomId: string): StoredParticipantSession | null {
  try {
    const raw = window.localStorage.getItem(participantStorageKey(roomId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredParticipantSession>;
    if (
      typeof parsed.participantId !== "string" ||
      typeof parsed.participantToken !== "string" ||
      typeof parsed.displayName !== "string"
    ) {
      return null;
    }
    return {
      participantId: parsed.participantId,
      participantToken: parsed.participantToken,
      displayName: parsed.displayName,
    };
  } catch {
    return null;
  }
}

export function clearParticipantSession(roomId: string): void {
  try {
    window.localStorage.removeItem(participantStorageKey(roomId));
  } catch {
    // Ignore.
  }
}

/**
 * Resolves the read-only projector token from URL fragment `#pt=<token>` (moving it into
 * `sessionStorage` and stripping the hash immediately) or falls back to `sessionStorage` on reload.
 */
export function resolveProjectorToken(roomId: string): string | null {
  if (typeof window === "undefined" || !roomId) {
    return null;
  }

  const hashToken = parseHashParam(window.location.hash, "pt");
  if (hashToken) {
    try {
      window.sessionStorage.setItem(projectorStorageKey(roomId), hashToken);
    } catch {
      // Ignore sessionStorage restrictions.
    }
    try {
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(null, "", cleanUrl);
    } catch {
      // Ignore history API restrictions.
    }
    return hashToken;
  }

  try {
    const stored = window.sessionStorage.getItem(projectorStorageKey(roomId));
    return stored && stored.trim().length > 0 ? stored.trim() : null;
  } catch {
    return null;
  }
}

export function clearProjectorToken(roomId: string): void {
  try {
    window.sessionStorage.removeItem(projectorStorageKey(roomId));
  } catch {
    // Ignore.
  }
}

/**
 * Extracts `#t=<inviteToken>` from the current URL fragment and immediately strips
 * the hash from the browser URL so the invite token does not linger in history/screenshots.
 */
export function consumeInviteTokenFromHash(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const token = parseHashParam(window.location.hash, "t");
  if (!token) {
    return null;
  }
  try {
    const cleanUrl = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState(null, "", cleanUrl);
  } catch {
    // Ignore history API restrictions.
  }
  return token;
}
