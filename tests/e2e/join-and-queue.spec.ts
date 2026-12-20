import { expect, test } from "@playwright/test";
import { startE2eServer, type E2eServerHandle } from "./testServer.js";

let server: E2eServerHandle | undefined;

test.beforeAll(async () => {
  server = await startE2eServer(4179);
});

test.beforeEach(async () => {
  await server?.truncateDatabase();
});

test.afterAll(async () => {
  await server?.stop();
});

test("join-and-queue: host creates room, projector displays code/spotlight, attendee joins via #t= fragment with Unicode name and queues", async ({
  browser,
}) => {
  const hostContext = await browser.newContext();
  const attendeeContext = await browser.newContext();
  const projectorContext = await browser.newContext();

  try {
    const hostPage = await hostContext.newPage();
    const attendeePage = await attendeeContext.newPage();
    const projectorPage = await projectorContext.newPage();

    // 1. Host creates room from Landing Page
    await hostPage.goto(server.baseUrl);
    await hostPage.getByLabel(/Room Title/i).fill("Playwright Seminar Q&A");
    await hostPage.getByRole("button", { name: /Create Room & Open Host Console/i }).click();

    await expect(hostPage).toHaveURL(/\/host\/[0-9a-f-]+$/);
    await expect(hostPage.getByRole("heading", { name: "Playwright Seminar Q&A" })).toBeVisible();
    await expect(hostPage.getByTestId("socket-status")).toHaveText("Connected");

    // 2. Open Projector View via #pt= link and verify fragment stripping + giant short code
    const projectorHref = await hostPage
      .getByRole("link", { name: /Open Projector View/i })
      .getAttribute("href");
    expect(projectorHref).toContain("#pt=");

    await projectorPage.goto(projectorHref!);
    await expect(projectorPage.getByRole("heading", { name: "Playwright Seminar Q&A" })).toBeVisible();
    await expect(projectorPage.getByText(/1\. Scan QR/i)).toBeVisible();
    expect(await projectorPage.evaluate(() => window.location.hash)).toBe("");

    // 3. Get QR invite URL (#t= fragment) and join as Unicode attendee
    await hostPage.getByRole("button", { name: /Show QR/i }).click();
    const inviteUrlText = (await hostPage.locator("p.break-all").textContent())?.trim() ?? "";
    expect(inviteUrlText).toContain("/join/");
    expect(inviteUrlText).toContain("#t=");

    await attendeePage.goto(inviteUrlText);
    await expect(attendeePage.getByRole("heading", { name: "Playwright Seminar Q&A" })).toBeVisible();
    // Invite token fragment MUST be stripped immediately
    expect(await attendeePage.evaluate(() => window.location.hash)).toBe("");

    await attendeePage.getByLabel(/Display Name/i).fill("طارق");
    await attendeePage.getByLabel(/Seat \/ Row/i).fill("Row 4");
    await attendeePage.getByRole("button", { name: /Join Room/i }).click();

    await expect(attendeePage.getByRole("button", { name: /Raise Hand to Speak/i })).toBeVisible();

    // 4. Attendee submits a Text Question and Raises Hand
    await attendeePage.getByLabel(/Ask a Text Question/i).fill("Will slides be shared after the talk?");
    await attendeePage.getByRole("button", { name: /Send Question/i }).click();
    await attendeePage.getByRole("button", { name: /Raise Hand to Speak/i }).click();

    await expect(attendeePage.getByTestId("queue-rank")).toHaveText("In Queue — Position #1");

    // 5. Host sees both Voice & Text requests and spotlights the Text Question onto Projector View
    await expect(hostPage.getByText("Voice Queue (1)")).toBeVisible();
    await expect(hostPage.getByText("Text Questions (1)")).toBeVisible();
    await expect(hostPage.getByText("Will slides be shared after the talk?")).toBeVisible();

    await hostPage.getByRole("button", { name: /Spotlight on Projector/i }).click();
    await expect(projectorPage.getByText(/Will slides be shared after the talk\?/i)).toBeVisible();

    // 6. Attendee cancels Voice request -> queue rank clears on both Attendee and Host
    await attendeePage.getByRole("button", { name: /Cancel Request/i }).click();
    await expect(attendeePage.getByRole("button", { name: /Raise Hand to Speak/i })).toBeVisible();
    await expect(hostPage.getByText("Voice Queue (0)")).toBeVisible();
  } finally {
    await Promise.all([hostContext.close(), attendeeContext.close(), projectorContext.close()]);
  }
});
