/**
 * MicRelay Control-Plane Load Test (Ticket T3.1, docs/TESTING_STRATEGY.md §1 & §3 row 6, NFR-04).
 *
 * Exercises 50 / 100 / 200 concurrent Socket.IO v4 (Engine.IO v4) control-plane attendees
 * alongside a live host moderation loop (Approve -> brief hold -> Mute Mic).
 *
 * Usage:
 *   k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=50  tests/load/control_plane_200.js
 *   k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=100 tests/load/control_plane_200.js
 *   k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=200 tests/load/control_plane_200.js
 *
 * Local note:
 *   Set TRUST_PROXY=1 on the target local API server when using default SPOOF_CLIENT_IP=true
 *   so each VU sends a distinct synthetic X-Forwarded-For IP (simulating separate attendee phones
 *   without tripping the 30/min/IP join limiter on 127.0.0.1).
 *   Set SPOOF_CLIENT_IP=false against staging/production behind a real reverse proxy.
 */

import { check } from "k6";
import exec from "k6/execution";
import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";
import { WebSocket } from "k6/websockets";

const BASE_URL = (__ENV.BASE_URL || "http://127.0.0.1:4000").replace(/\/+$/, "");
const WS_BASE_URL = BASE_URL.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
const TARGET_VUS = Math.max(1, Number(__ENV.TARGET_VUS || "200"));
const RAMP_SECONDS = Math.max(5, Number(__ENV.RAMP_SECONDS || "20"));
const HOLD_SECONDS = Math.max(15, Number(__ENV.HOLD_SECONDS || "60"));
const SPOOF_CLIENT_IP = String(__ENV.SPOOF_CLIENT_IP || "true").toLowerCase() !== "false";
const VOICE_QUEUE_RATIO = Math.min(1, Math.max(0, Number(__ENV.VOICE_QUEUE_RATIO || "0.35")));
const TEXT_QUESTION_RATIO = Math.min(1, Math.max(0, Number(__ENV.TEXT_QUESTION_RATIO || "0.25")));
const RECONNECT_RATIO = Math.min(1, Math.max(0, Number(__ENV.RECONNECT_RATIO || "0.15")));

// Custom Metrics (recorded strictly from live runs — zero synthetic claims)
const http5xxCount = new Counter("http_5xx_errors");
const http5xxRate = new Rate("http_5xx_rate");
const joinDurationMs = new Trend("join_duration_ms", true);
const queueVoiceDurationMs = new Trend("queue_voice_duration_ms", true);
const queueTextDurationMs = new Trend("queue_text_duration_ms", true);
const approveDurationMs = new Trend("approve_duration_ms", true);
const cutDurationMs = new Trend("cut_duration_ms", true);

const wsConnectSuccess = new Rate("ws_connect_success");
const wsActiveConnected = new Counter("ws_active_connected");
const wsDroppedUnexpected = new Counter("ws_dropped_unexpected");
const wsSnapshotsReceived = new Counter("ws_snapshots_received");
const wsBroadcastsReceived = new Counter("ws_broadcasts_received");
const wsQueuePositionReceived = new Counter("ws_queue_position_received");
const wsFullQueueLeakedToAttendees = new Counter("ws_full_queue_leaked_to_attendees");
const wsPongsSent = new Counter("ws_pongs_sent");
const hostModerationCycles = new Counter("host_moderation_cycles");

export const options = {
  scenarios: {
    attendee_surge: {
      executor: "ramping-vus",
      exec: "attendeeScenario",
      startVUs: 0,
      stages: [
        { duration: `${RAMP_SECONDS}s`, target: TARGET_VUS },
        { duration: `${HOLD_SECONDS}s`, target: TARGET_VUS },
        { duration: "10s", target: 0 },
      ],
      gracefulRampDown: "10s",
      gracefulStop: "15s",
    },
    host_moderation_loop: {
      executor: "per-vu-iterations",
      exec: "hostModerationScenario",
      vus: 1,
      iterations: 1,
      startTime: "2s",
      maxDuration: `${RAMP_SECONDS + HOLD_SECONDS + 25}s`,
    },
  },
  thresholds: {
    http_5xx_errors: ["count==0"],
    http_5xx_rate: ["rate==0"],
    http_req_failed: ["rate<0.02"],
    ws_connect_success: ["rate>=0.98"],
    ws_full_queue_leaked_to_attendees: ["count==0"],
    join_duration_ms: ["p(95)<1000", "p(99)<2000"],
    queue_voice_duration_ms: ["p(95)<500", "p(99)<1000"],
    queue_text_duration_ms: ["p(95)<500", "p(99)<1000"],
    approve_duration_ms: ["p(95)<1500"],
    cut_duration_ms: ["p(95)<2500"],
  },
};

function randomUuidV4() {
  const hex = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      out += "-";
    } else if (i === 14) {
      out += "4";
    } else if (i === 19) {
      out += hex[(Math.floor(Math.random() * 16) & 0x3) | 0x8];
    } else {
      out += hex[Math.floor(Math.random() * 16)];
    }
  }
  return out;
}

function vuClientIpHeaders(vuId) {
  if (!SPOOF_CLIENT_IP) return {};
  const octet3 = Math.floor(vuId / 250) % 250;
  const octet4 = (vuId % 250) + 1;
  return { "X-Forwarded-For": `10.200.${octet3}.${octet4}` };
}

function recordHttpStatus(res) {
  const is5xx = res.status >= 500 || res.status === 0;
  http5xxRate.add(is5xx);
  if (is5xx) {
    http5xxCount.add(1);
  }
}

function extractInviteToken(inviteUrl) {
  if (typeof inviteUrl !== "string") return undefined;
  const hashIdx = inviteUrl.indexOf("#");
  if (hashIdx === -1) return undefined;
  const fragment = inviteUrl.slice(hashIdx + 1);
  for (const part of fragment.split("&")) {
    const [k, v] = part.split("=");
    if (k === "t" && v) {
      return decodeURIComponent(v);
    }
  }
  return undefined;
}

function parseSocketIoEvent(raw) {
  if (typeof raw !== "string" || !raw.startsWith("42")) return null;
  try {
    const parsed = JSON.parse(raw.slice(2));
    if (Array.isArray(parsed) && typeof parsed[0] === "string") {
      return { event: parsed[0], payload: parsed[1] };
    }
  } catch {
    // Ignore malformed test frame
  }
  return null;
}

export function setup() {
  const createRes = http.post(
    `${BASE_URL}/api/v1/rooms`,
    JSON.stringify({
      title: `k6 Control Plane Load (${TARGET_VUS} VUs)`,
      maxSlotSeconds: 60,
    }),
    {
      headers: { "Content-Type": "application/json" },
      tags: { endpoint: "create_room" },
    }
  );
  recordHttpStatus(createRes);

  const ok = check(createRes, {
    "setup: room created (201)": (r) => r.status === 201,
  });
  if (!ok) {
    throw new Error(`setup() failed to create room: status=${createRes.status} body=${createRes.body}`);
  }

  const body = createRes.json();
  return {
    roomId: body.roomId,
    publicCode: body.publicCode,
    hostToken: body.hostToken,
    inviteToken: extractInviteToken(body.inviteUrl),
  };
}

/**
 * Attendee VU:
 * - Joins room via REST (control plane only)
 * - Connects Engine.IO v4 / Socket.IO v4 WebSocket with non-blocking timers
 * - Replies 3 (PONG) to every 2 (PING) without ever blocking the VU event loop
 * - Submits optional VOICE hand-raise / TEXT question and optional reconnect check
 * - Closes socket & clears all timers cleanly on HOLD_SECONDS expiry or room:ended
 */
export function attendeeScenario(data) {
  const vuId = exec.vu.idInTest;
  const ipHeaders = vuClientIpHeaders(vuId);

  const joinPayload = {
    publicCode: data.publicCode,
    displayName: `Attendee ${vuId}`,
    seatLabel: `Row ${(vuId % 20) + 1}`,
  };
  if (data.inviteToken) {
    joinPayload.inviteToken = data.inviteToken;
  }

  const joinRes = http.post(
    `${BASE_URL}/api/v1/rooms/${data.roomId}/join`,
    JSON.stringify(joinPayload),
    {
      headers: { "Content-Type": "application/json", ...ipHeaders },
      tags: { endpoint: "join_room" },
    }
  );
  recordHttpStatus(joinRes);
  joinDurationMs.add(joinRes.timings.duration);

  const joinedOk = check(joinRes, {
    "attendee join returns 201": (r) => r.status === 201,
  });
  if (!joinedOk) {
    wsConnectSuccess.add(false);
    return;
  }

  const joined = joinRes.json();
  const participantToken = joined.participantToken;

  const shouldRaiseHand = (vuId % 100) / 100 < VOICE_QUEUE_RATIO;
  const shouldAskText = ((vuId * 7) % 100) / 100 < TEXT_QUESTION_RATIO;
  const shouldReconnectOnce = ((vuId * 13) % 100) / 100 < RECONNECT_RATIO;

  const timers = [];
  let activeWs = null;
  let closingIntentionally = false;
  let reconnectedAlready = false;
  let actionsScheduled = false;

  const scheduleTimer = (fn, delayMs) => {
    const id = setTimeout(() => {
      fn();
    }, delayMs);
    timers.push(id);
    return id;
  };

  const clearAllTimers = () => {
    while (timers.length > 0) {
      clearTimeout(timers.pop());
    }
  };

  const shutdownCleanly = (reason) => {
    if (closingIntentionally) return;
    closingIntentionally = true;
    clearAllTimers();
    if (activeWs) {
      try {
        activeWs.close(1000, reason);
      } catch {
        // Ignore already-closed socket
      }
      activeWs = null;
    }
  };

  const openSocket = (isReconnect) => {
    if (closingIntentionally) return;

    const ws = new WebSocket(`${WS_BASE_URL}/socket.io/?EIO=4&transport=websocket`);
    activeWs = ws;
    let sawConnectAck = false;

    ws.addEventListener("message", (evt) => {
      const msg = typeof evt.data === "string" ? evt.data : "";

      // Engine.IO v4 OPEN -> send Socket.IO v4 CONNECT with verified JWT auth
      if (msg.startsWith("0")) {
        ws.send(`40${JSON.stringify({ token: participantToken, roomId: data.roomId })}`);
        return;
      }

      // Engine.IO v4 PING -> reply PONG immediately
      if (msg === "2") {
        ws.send("3");
        wsPongsSent.add(1);
        return;
      }

      // Socket.IO v4 CONNECT ACK
      if (msg.startsWith("40")) {
        if (!sawConnectAck) {
          sawConnectAck = true;
          wsConnectSuccess.add(true);
          wsActiveConnected.add(1);

          if (!actionsScheduled) {
            actionsScheduled = true;

            if (shouldRaiseHand) {
              scheduleTimer(() => {
                if (closingIntentionally) return;
                const reqRes = http.post(
                  `${BASE_URL}/api/v1/rooms/${data.roomId}/requests`,
                  JSON.stringify({
                    idempotencyKey: randomUuidV4(),
                    requestType: "VOICE",
                  }),
                  {
                    headers: {
                      "Content-Type": "application/json",
                      Authorization: `Bearer ${participantToken}`,
                      ...ipHeaders,
                    },
                    tags: { endpoint: "raise_hand" },
                  }
                );
                recordHttpStatus(reqRes);
                queueVoiceDurationMs.add(reqRes.timings.duration);
                check(reqRes, {
                  "raise-hand returns 201 or 200": (r) => r.status === 201 || r.status === 200,
                });
              }, 1000 + (vuId % 15) * 350);
            }

            if (shouldAskText) {
              scheduleTimer(() => {
                if (closingIntentionally) return;
                const textRes = http.post(
                  `${BASE_URL}/api/v1/rooms/${data.roomId}/requests`,
                  JSON.stringify({
                    idempotencyKey: randomUuidV4(),
                    requestType: "TEXT",
                    textBody: `Load test question from attendee #${vuId}`,
                  }),
                  {
                    headers: {
                      "Content-Type": "application/json",
                      Authorization: `Bearer ${participantToken}`,
                      ...ipHeaders,
                    },
                    tags: { endpoint: "submit_text" },
                  }
                );
                recordHttpStatus(textRes);
                queueTextDurationMs.add(textRes.timings.duration);
                check(textRes, {
                  "text-question returns 201 or 200": (r) => r.status === 201 || r.status === 200,
                });
              }, 2000 + (vuId % 12) * 400);
            }

            if (shouldReconnectOnce && !reconnectedAlready) {
              scheduleTimer(() => {
                if (closingIntentionally || reconnectedAlready) return;
                reconnectedAlready = true;
                try {
                  ws.close(1000, "planned-reconnect-test");
                } catch {
                  // Ignore
                }
                scheduleTimer(() => openSocket(true), 600);
              }, Math.floor((HOLD_SECONDS * 1000) / 2));
            }
          }
        }
        return;
      }

      // Socket.IO v4 CONNECT_ERROR
      if (msg.startsWith("44")) {
        wsConnectSuccess.add(false);
        shutdownCleanly("socket-connect-error");
        return;
      }

      // Socket.IO v4 EVENT packet
      const parsed = parseSocketIoEvent(msg);
      if (!parsed) return;

      if (parsed.event === "room:snapshot") {
        wsSnapshotsReceived.add(1);
        if (parsed.payload?.snapshot?.status === "ENDED") {
          shutdownCleanly("room-ended-snapshot");
        }
      } else if (parsed.event === "queue:position") {
        wsQueuePositionReceived.add(1);
        wsBroadcastsReceived.add(1);
      } else if (parsed.event === "queue:updated") {
        // MR-08 invariant: attendees must NEVER receive full room queue:updated broadcasts.
        wsFullQueueLeakedToAttendees.add(1);
        wsBroadcastsReceived.add(1);
      } else if (parsed.event === "room:ended") {
        wsBroadcastsReceived.add(1);
        shutdownCleanly("room-ended");
      } else {
        wsBroadcastsReceived.add(1);
      }
    });

    ws.addEventListener("error", () => {
      if (!sawConnectAck) {
        wsConnectSuccess.add(false);
      }
      if (!closingIntentionally && !isReconnect) {
        wsDroppedUnexpected.add(1);
      }
    });

    ws.addEventListener("close", (evt) => {
      if (!closingIntentionally && evt.reason !== "planned-reconnect-test") {
        wsDroppedUnexpected.add(1);
      }
    });
  };

  // Non-blocking HOLD_SECONDS expiry timer ensures VUs exit cleanly with zero leaked timers.
  scheduleTimer(() => {
    shutdownCleanly("hold-window-complete");
  }, HOLD_SECONDS * 1000);

  openSocket(false);
}

/**
 * Host Moderation Loop VU:
 * - Connects live Host Socket.IO WebSocket and tracks pending VOICE requests from
 *   `room:snapshot` and `queue:updated` frames.
 * - Repeatedly runs Approve -> short hold -> Mute Mic cycles using non-blocking timers,
 *   skipping cleanly whenever the voice queue is empty during ramp-up.
 */
export function hostModerationScenario(data) {
  const totalRuntimeMs = (RAMP_SECONDS + HOLD_SECONDS) * 1000;
  let queuedVoiceIds = [];
  let activeSpeakerPresent = false;
  let cycleInFlight = false;
  let closingIntentionally = false;

  const timers = [];
  let pollIntervalId = null;

  const scheduleTimer = (fn, delayMs) => {
    const id = setTimeout(() => {
      fn();
    }, delayMs);
    timers.push(id);
    return id;
  };

  const updateQueueFromItems = (queue) => {
    if (!Array.isArray(queue)) return;
    queuedVoiceIds = queue
      .filter((item) => item && item.requestType === "VOICE" && item.status === "QUEUED")
      .map((item) => item.id);
  };

  const ws = new WebSocket(`${WS_BASE_URL}/socket.io/?EIO=4&transport=websocket`);

  const shutdownHost = (reason) => {
    if (closingIntentionally) return;
    closingIntentionally = true;
    if (pollIntervalId !== null) {
      clearInterval(pollIntervalId);
      pollIntervalId = null;
    }
    while (timers.length > 0) {
      clearTimeout(timers.pop());
    }
    try {
      ws.close(1000, reason);
    } catch {
      // Ignore
    }
  };

  const runModerationCycle = () => {
    if (closingIntentionally || cycleInFlight || activeSpeakerPresent) return;
    const nextRequestId = queuedVoiceIds.shift();
    if (!nextRequestId) {
      // Queue is empty (e.g., during ramp-up) — skip cleanly.
      return;
    }

    cycleInFlight = true;
    const approveRes = http.post(
      `${BASE_URL}/api/v1/rooms/${data.roomId}/requests/${nextRequestId}/approve`,
      JSON.stringify({ idempotencyKey: randomUuidV4() }),
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${data.hostToken}`,
        },
        tags: { endpoint: "host_approve" },
      }
    );
    recordHttpStatus(approveRes);
    approveDurationMs.add(approveRes.timings.duration);

    if (approveRes.status !== 200) {
      cycleInFlight = false;
      return;
    }

    activeSpeakerPresent = true;

    // Hold floor briefly, then perform fail-closed Mute Mic (cut)
    scheduleTimer(() => {
      if (closingIntentionally) return;
      const cutRes = http.post(
        `${BASE_URL}/api/v1/rooms/${data.roomId}/speaker/cut`,
        JSON.stringify({ idempotencyKey: randomUuidV4() }),
        {
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${data.hostToken}`,
          },
          tags: { endpoint: "host_cut" },
        }
      );
      recordHttpStatus(cutRes);
      cutDurationMs.add(cutRes.timings.duration);
      check(cutRes, {
        "host mute/cut returns 200": (r) => r.status === 200,
      });
      activeSpeakerPresent = false;
      cycleInFlight = false;
      hostModerationCycles.add(1);
    }, 1200);
  };

  ws.addEventListener("message", (evt) => {
    const msg = typeof evt.data === "string" ? evt.data : "";

    if (msg.startsWith("0")) {
      ws.send(`40${JSON.stringify({ token: data.hostToken, roomId: data.roomId })}`);
      return;
    }
    if (msg === "2") {
      ws.send("3");
      wsPongsSent.add(1);
      return;
    }
    if (msg.startsWith("40")) {
      if (pollIntervalId === null) {
        pollIntervalId = setInterval(runModerationCycle, 2500);
      }
      return;
    }

    const parsed = parseSocketIoEvent(msg);
    if (!parsed) return;

    if (parsed.event === "room:snapshot" && parsed.payload?.snapshot) {
      const snap = parsed.payload.snapshot;
      activeSpeakerPresent = Boolean(snap.activeSpeaker);
      updateQueueFromItems(snap.queue);
      if (snap.status === "ENDED") {
        shutdownHost("room-ended");
      }
    } else if (parsed.event === "queue:updated") {
      updateQueueFromItems(parsed.payload?.queue);
    } else if (parsed.event === "speaker:approved") {
      activeSpeakerPresent = true;
    } else if (parsed.event === "speaker:ended") {
      activeSpeakerPresent = false;
    } else if (parsed.event === "room:ended") {
      shutdownHost("room-ended");
    }
  });

  scheduleTimer(() => {
    shutdownHost("host-loop-complete");
  }, totalRuntimeMs);
}

export function teardown(data) {
  if (!data?.roomId || !data?.hostToken) return;
  const endRes = http.post(
    `${BASE_URL}/api/v1/rooms/${data.roomId}/end`,
    null,
    {
      headers: { Authorization: `Bearer ${data.hostToken}` },
      tags: { endpoint: "end_room" },
    }
  );
  recordHttpStatus(endRes);
}
