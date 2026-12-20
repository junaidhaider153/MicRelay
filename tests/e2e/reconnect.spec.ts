import { expect, test } from "@playwright/test";
import { startE2eServer, type E2eServerHandle } from "./testServer.js";

let server: E2eServerHandle | undefined;

test.beforeAll(async () => {
  server = await startE2eServer(4181);
});

test.beforeEach(async () => {
  await server?.truncateDatabase();
});

test.afterAll(async () => {
  await server?.stop();
});

test("reconnect: attendee reload restores session & queue, and offline/online reconnect clears stale APPROVED state", async ({
  browser,
}) => {
  const hostContext = await browser.newContext();
  const attendeeContext = await browser.newContext();

  try {
    const hostPage = await hostContext.newPage();
    const attendeePage = await attendeeContext.newPage();

    // 1. Host creates room & Attendee joins + raises hand
    await hostPage.goto(server.baseUrl);
    await hostPage.getByLabel(/Room Title/i).fill("Reconnect Smoke");
    await hostPage.getByRole("button", { name: /Create Room & Open Host Console/i }).click();
    await expect(hostPage.getByTestId("socket-status")).toHaveText("Connected");

    await hostPage.getByRole("button", { name: /Show QR/i }).click();
    const inviteUrl = (await hostPage.locator("p.break-all").textContent())?.trim() ?? "";

    await attendeePage.goto(inviteUrl);
    await attendeePage.getByLabel(/Display Name/i).fill("Amina");
    await attendeePage.getByRole("button", { name: /Join Room/i }).click();
    await attendeePage.getByRole("button", { name: /Raise Hand to Speak/i }).click();
    await expect(attendeePage.getByTestId("queue-rank")).toHaveText("In Queue — Position #1");

    // 2. Page reload skips Join Card and restores Waiting Room + Queue Position #1
    await attendeePage.reload();
    await expect(attendeePage.getByRole("button", { name: /Join Room/i })).toHaveCount(0);
    await expect(attendeePage.getByTestId("queue-rank")).toHaveText("In Queue — Position #1");

    // 3. Host approves Amina -> Amina sees ENABLE MIC
    await hostPage.getByRole("button", { name: /^Approve$/i }).click();
    await expect(attendeePage.getByRole("button", { name: /^ENABLE MIC$/i })).toBeVisible();

    // 4. Attendee drops offline; Host mutes Amina and locks the room while Amina is offline
    await attendeeContext.setOffline(true);
    await hostPage.getByRole("button", { name: /MUTE MIC \(SPACEBAR\)/i }).click();
    await expect(hostPage.getByText(/Floor Open/i)).toBeVisible();
    await hostPage.getByRole("button", { name: /Lock Room/i }).click();
    await expect(hostPage.getByRole("button", { name: /Unlock Room/i })).toBeVisible();

    // 5. Attendee comes back online -> authoritative snapshot MUST clear stale APPROVED state & reflect lock
    await attendeeContext.setOffline(false);
    await expect(attendeePage.getByRole("button", { name: /^ENABLE MIC$/i })).toHaveCount(0);
    await expect(attendeePage.getByText(/Room is currently locked by the host/i)).toBeVisible();
  } finally {
    await Promise.all([hostContext.close(), attendeeContext.close()]);
  }
});
