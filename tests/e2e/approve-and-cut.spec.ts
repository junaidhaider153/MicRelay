import { expect, test } from "@playwright/test";
import { startE2eServer, type E2eServerHandle } from "./testServer.js";

let server: E2eServerHandle | undefined;

test.beforeAll(async () => {
  server = await startE2eServer(4180);
});

test.beforeEach(async () => {
  await server?.truncateDatabase();
});

test.afterAll(async () => {
  await server?.stop();
});

test("approve-and-cut: single-speaker channel isolation, Spacebar emergency mute, and End Room terminal teardown", async ({
  browser,
}) => {
  const hostContext = await browser.newContext();
  const attendeeAContext = await browser.newContext();
  const attendeeBContext = await browser.newContext();

  try {
    const hostPage = await hostContext.newPage();
    const pageA = await attendeeAContext.newPage();
    const pageB = await attendeeBContext.newPage();

    // 1. Host creates room
    await hostPage.goto(server.baseUrl);
    await hostPage.getByLabel(/Room Title/i).fill("Approve & Cut Smoke");
    await hostPage.getByRole("button", { name: /Create Room & Open Host Console/i }).click();
    await expect(hostPage.getByTestId("socket-status")).toHaveText("Connected");

    await hostPage.getByRole("button", { name: /Show QR/i }).click();
    const inviteUrl = (await hostPage.locator("p.break-all").textContent())?.trim() ?? "";

    // 2. Both attendees join and raise hands
    await pageA.goto(inviteUrl);
    await pageA.getByLabel(/Display Name/i).fill("Zainab");
    await pageA.getByRole("button", { name: /Join Room/i }).click();
    await pageA.getByRole("button", { name: /Raise Hand to Speak/i }).click();
    await expect(pageA.getByTestId("queue-rank")).toHaveText("In Queue — Position #1");

    await pageB.goto(inviteUrl);
    await pageB.getByLabel(/Display Name/i).fill("Bilal");
    await pageB.getByRole("button", { name: /Join Room/i }).click();
    await pageB.getByRole("button", { name: /Raise Hand to Speak/i }).click();
    await expect(pageB.getByTestId("queue-rank")).toHaveText("In Queue — Position #2");

    // 3. Before Start Audio Engine, Approve buttons are disabled (MR-06)
    const approveButtons = hostPage.getByRole("button", { name: /^Approve$/i });
    await expect(approveButtons).toHaveCount(2);
    await expect(hostPage.getByText(/Start the audio engine first/i)).toBeVisible();
    await expect(approveButtons.first()).toBeDisabled();
    await expect(approveButtons.nth(1)).toBeDisabled();

    // Approve Zainab via authenticated Host API (E2E server uses mocked LiveKit URL with no live SFU)
    // -> ONLY Zainab receives private speaker:grant (ENABLE MIC)
    await hostPage.evaluate(async () => {
      const roomId = window.location.pathname.split("/").pop()!;
      const saved = JSON.parse(window.localStorage.getItem(`micrelay:host:${roomId}`) ?? "{}") as {
        hostToken?: string;
      };
      const snapRes = await fetch(`/api/v1/rooms/${roomId}/snapshot`, {
        headers: { Authorization: `Bearer ${saved.hostToken}` },
      });
      const snap = (await snapRes.json()) as {
        queue: Array<{ id: string; requestType: string; status: string }>;
      };
      const firstVoice = snap.queue.find((q) => q.requestType === "VOICE" && q.status === "QUEUED");
      if (!firstVoice) throw new Error("Expected queued VOICE request");
      const approveRes = await fetch(`/api/v1/rooms/${roomId}/requests/${firstVoice.id}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${saved.hostToken}`,
        },
        body: JSON.stringify({ idempotencyKey: crypto.randomUUID() }),
      });
      if (!approveRes.ok) throw new Error(`Approve failed: ${approveRes.status}`);
    });

    await expect(pageA.getByText(/Host approved your turn/i)).toBeVisible();
    await expect(pageA.getByRole("button", { name: /^ENABLE MIC$/i })).toBeVisible();

    // Bilal must NEVER receive ENABLE MIC or private grant, and all Host Approve buttons are disabled
    await expect(pageB.getByRole("button", { name: /^ENABLE MIC$/i })).toHaveCount(0);
    await expect(approveButtons.nth(1)).toBeDisabled();

    // 4. Host presses Spacebar -> mutes active speaker cleanly
    await hostPage.keyboard.press("Space");
    await expect(hostPage.getByText("Mute sent")).toBeVisible();
    await expect(hostPage.getByText(/Floor Open/i)).toBeVisible();

    await expect(pageA.getByRole("button", { name: /^ENABLE MIC$/i })).toHaveCount(0);
    await expect(pageA.getByText(/host muted your mic/i)).toBeVisible();

    // 5. Host confirms End Room -> all tabs transition to terminal ended screen
    await hostPage.getByRole("button", { name: /^End Room$/i }).click();
    await expect(hostPage.getByRole("dialog", { name: /Confirm End Room/i })).toBeVisible();
    await hostPage.getByRole("button", { name: /Confirm End Room/i }).click();

    await expect(hostPage.getByRole("heading", { name: "Room Ended" })).toBeVisible();
    await expect(pageA.getByText("This room has ended")).toBeVisible();
    await expect(pageB.getByText("This room has ended")).toBeVisible();

    // Reloading attendee page stays terminal ended with no Join Room form
    await pageA.reload();
    await expect(pageA.getByText("This room has ended")).toBeVisible();
    await expect(pageA.getByRole("button", { name: /Join Room/i })).toHaveCount(0);
  } finally {
    await Promise.all([
      hostContext.close(),
      attendeeAContext.close(),
      attendeeBContext.close(),
    ]);
  }
});
