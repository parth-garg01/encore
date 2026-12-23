import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";

const FIXTURE_ORIGIN = "http://127.0.0.1:17020";
const EMPTY_ORIGIN = "http://127.0.0.1:17021";
const RUN_ID = "run_20261221T120000Z_fixture";
const EMPTY_RUN_ID = "run_20261221T130000Z_fixtureempty";
const FINDING_ID = "fnd_20261221T120025Z_fx0001";
const FINDING_HASH = `#/runs/${RUN_ID}/findings/${FINDING_ID}`;
const ATTRIBUTION =
  "Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.";

async function control(request: APIRequestContext, name: string, data?: Record<string, unknown>): Promise<void> {
  const res = await request.post(`${FIXTURE_ORIGIN}/__fixture/${name}`, data === undefined ? {} : { data });
  expect(res.ok(), `POST /__fixture/${name} -> ${res.status()}`).toBe(true);
}

const eventRows = (page: Page) => page.getByTestId("event-list").locator("li");

async function rowSeqs(page: Page): Promise<number[]> {
  return eventRows(page).evaluateAll((els) => els.map((el) => Number((el.getAttribute("data-testid") ?? "").replace("event-row-", ""))));
}

async function openOverview(page: Page): Promise<void> {
  await page.goto(`/#/runs/${RUN_ID}`);
  await expect(eventRows(page)).toHaveCount(10);
}

const openTab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(`^${name}`) }).click();

test.beforeEach(async ({ request }) => {
  await control(request, "reset");
});

test("1. dashboard loads with the night sentence, fixture badge, run status and connection state", async ({ page, request }) => {
  await page.goto(`/#/runs/${RUN_ID}`);
  const sentence = page.getByTestId("night-sentence");
  await expect(sentence).toBeVisible();
  await expect(sentence).toHaveText(/\S/);
  await expect(page.getByTestId("fixture-badge")).toBeVisible();
  await expect(page.getByTestId("fixture-badge")).toContainText("FIXTURE DATA");

  const status = page.getByTestId("run-status");
  await expect(status).toContainText(RUN_ID);
  const run = (await (await request.get(`${FIXTURE_ORIGIN}/api/runs/${RUN_ID}`)).json()) as { run: { baseSha: string } };
  await expect(status).toContainText("Source revision");
  await expect(status).toContainText(run.run.baseSha.slice(0, 7));

  const connection = page.getByTestId("connection-state");
  await expect(connection).toHaveText(/\S/);
  await expect(connection).toHaveText(/Live|Connecting|Reconnecting|Polling|Historical|Disconnected/);
});

test("2. lanes render fixture events and the interruption marker", async ({ page }) => {
  await openOverview(page);
  for (const lane of ["lane-scout", "lane-examiner", "lane-maintainer"]) await expect(page.getByTestId(lane)).toBeVisible();
  await expect(eventRows(page)).toHaveCount(10);
  const marker = page.getByTestId("interruption-marker").first();
  await expect(marker).toBeVisible();
  await expect(marker).toContainText(/stopped|Resumed/);
});

test("3. selecting an event shows its detail and supports keyboard navigation", async ({ page }) => {
  await openOverview(page);
  await page.getByTestId("event-6").click();
  const detail = page.getByTestId("event-detail");
  await expect(detail).toContainText("case.reproduced");
  await expect(detail.getByRole("heading", { level: 2 })).toContainText("Event #6");
  for (const label of ["Input", "Decision", "Next role", "Checkpoint", "Supporting artifact"]) {
    await expect(detail.locator("dt").filter({ hasText: new RegExp(`^${label}$`) })).toBeVisible();
  }

  // ArrowRight moves the selection (and focus) to the next event.
  await page.getByTestId("event-6").focus();
  await page.keyboard.press("ArrowRight");
  await expect(detail.getByRole("heading", { level: 2 })).toContainText("Event #7");
  await expect(page.getByTestId("event-7")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(detail.getByRole("heading", { level: 2 })).toContainText("Event #6");

  // Enter on a focused event selects it.
  await page.getByTestId("event-3").focus();
  await expect(detail.getByRole("heading", { level: 2 })).toContainText("Event #6");
  await page.keyboard.press("Enter");
  await expect(detail.getByRole("heading", { level: 2 })).toContainText("Event #3");
  await expect(detail).toContainText("control.passed");
});

test("4. finding view shows before/after, ids, diff, unavailable quality and the verification timeline", async ({ page }) => {
  await openOverview(page);
  await openTab(page, "Findings");
  await page
    .getByTestId("decisions")
    .getByRole("link", { name: new RegExp(FINDING_ID) })
    .click();
  await expect(page).toHaveURL(new RegExp(`${FINDING_ID}$`));
  await expect(page.getByTestId("finding-view")).toBeVisible();

  const table = page.getByTestId("before-after");
  await expect(table).toBeVisible();
  const baselineRow = table.locator("tr").filter({ hasText: "Before (baseline)" });
  await expect(baselineRow).toHaveCount(1);
  await expect(baselineRow.locator("td").nth(0)).toHaveText("A");
  await expect(baselineRow.locator("td").nth(2)).toHaveText("2");
  const candidateRowA = table
    .locator("tr")
    .filter({ hasText: "After (candidate)" })
    .filter({ has: page.getByRole("cell", { name: "A", exact: true }) });
  await expect(candidateRowA).toHaveCount(1);
  await expect(candidateRowA.locator("td").nth(2)).toHaveText("1");

  const ids = page.getByTestId("row-ids");
  await expect(ids).toContainText("ch_1");
  await expect(ids).toContainText("ch_2");

  const diff = page.getByTestId("diff");
  await expect(diff).toBeVisible();
  await expect(diff.locator(".diff-line.add").first()).toContainText("+");
  expect(((await diff.textContent()) ?? "").split("\n").some((line) => line.startsWith("+") && !line.startsWith("+++"))).toBe(true);

  const quality = page.locator("section", { has: page.getByRole("heading", { name: "Quality status" }) });
  await expect(page.getByTestId("quality-status")).toContainText("unavailable");
  await expect(quality).toBeVisible();
  expect(((await quality.textContent()) ?? "").toLowerCase()).not.toContain("passed");

  const timeline = page.getByTestId("verification-timeline");
  await timeline.locator("summary").click();
  await expect(timeline).toHaveAttribute("open", "");
  for (const key of ["omega", "reproduction", "tirion", "replay", "quality", "human"]) {
    await expect(page.getByTestId(`verify-${key}`)).toBeVisible();
  }
  // The fixture has a Maintainer decision for this finding; the steps without a matching event stay visibly unavailable.
  await expect(page.getByTestId("verify-omega")).toContainText("repair.proposed");
  await expect(page.getByTestId("verify-omega")).toContainText("fnd_20261221T120025Z_fx0001");
  for (const key of ["tirion", "replay", "quality"]) {
    await expect(page.getByTestId(`verify-${key}`)).toContainText("unavailable");
  }
  // The candidate is quality_pending, so human review is not ready and no success badge appears.
  await expect(page.getByTestId("verify-human")).toContainText("not ready");
  expect(((await timeline.textContent()) ?? "").toLowerCase()).not.toMatch(/\bpassed\b|\bapproved\b/);
  await expect(timeline.locator("ol > li")).toHaveCount(6);
});

test("5. the replay command copies to the clipboard", async ({ page, context }) => {
  let canRead = true;
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  } catch {
    canRead = false;
  }
  await page.goto(`/${FINDING_HASH}`);
  const command = page.getByTestId("replay-command");
  await expect(command).toBeVisible();
  const expected = ((await command.textContent()) ?? "").trim();
  expect(expected).not.toBe("");
  await page.getByTestId("copy-replay").click();
  await expect(page.getByText("Copied", { exact: true })).toBeVisible();
  if (canRead) {
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(expected);
  }
});

test("6. the feed reconnects without gaps or duplicates", async ({ page, request }) => {
  test.setTimeout(90_000);
  await openOverview(page);
  await control(request, "append");
  await control(request, "append");
  await expect(eventRows(page)).toHaveCount(12);

  await control(request, "drop");
  await expect(page.getByTestId("connection-state")).toHaveText(/Reconnecting|Polling|Live/);
  await control(request, "append");
  await control(request, "append");
  await expect(eventRows(page)).toHaveCount(14, { timeout: 30_000 });

  const expected = Array.from({ length: 14 }, (_, i) => i + 1);
  expect(await rowSeqs(page)).toEqual(expected);

  await page.reload();
  await expect(eventRows(page)).toHaveCount(14);
  expect(await rowSeqs(page)).toEqual(expected);
});

test("7. falls back to polling when the stream is unavailable", async ({ page, request }) => {
  test.setTimeout(90_000);
  await control(request, "sse", { enabled: false });
  await page.goto(`/#/runs/${RUN_ID}`);
  await expect(eventRows(page)).toHaveCount(10);
  await control(request, "append");
  await expect(eventRows(page)).toHaveCount(11, { timeout: 20_000 });
  await expect(page.getByTestId("connection-state")).toHaveText("Polling", { timeout: 20_000 });
});

test("8. empty states: no runs, and a run without events", async ({ page }) => {
  await page.goto(EMPTY_ORIGIN);
  await expect(page.getByText("No runs yet").first()).toBeVisible();

  await page.goto(`/#/runs/${RUN_ID}`);
  await expect(eventRows(page)).toHaveCount(10);
  await page.getByRole("combobox").selectOption(EMPTY_RUN_ID);
  await expect(page.getByTestId("timeline")).toContainText("No events recorded yet.");
  await expect(page.getByTestId("run-status")).toContainText(EMPTY_RUN_ID);
  await expect(page.getByText("Partial — run still in progress or stopped early")).toBeVisible();
});

test("9. export links point at the report and its artifacts", async ({ page }) => {
  await openOverview(page);
  await openTab(page, "Report");
  const links = page.getByTestId("export-links").getByRole("link");
  await expect(links).toHaveCount(3);
  const hrefs = await links.evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
  expect(hrefs[0]).toMatch(new RegExp(`/api/runs/${RUN_ID}/report$`));
  expect(hrefs[1]).toMatch(new RegExp(`/api/runs/${RUN_ID}/artifacts/report\\.md$`));
  expect(hrefs[2]).toMatch(new RegExp(`/api/runs/${RUN_ID}/artifacts/report\\.html$`));
});

test("10. about view shows the exact attribution and the three links", async ({ page }) => {
  await page.goto("/#/about");
  await expect(page.getByTestId("about")).toBeVisible();
  await expect(page.getByTestId("attribution")).toHaveText(ATTRIBUTION);
  const links = page.getByTestId("about").getByRole("link");
  await expect(links).toHaveCount(3);
  await expect(page.getByRole("link", { name: "WeMakeDevs Night Shift" })).toHaveAttribute("href", /^https:\/\//);
  await expect(page.getByRole("link", { name: "Tirion", exact: true })).toHaveAttribute("href", /^https:\/\//);
  await expect(page.getByRole("link", { name: "Omega", exact: true })).toHaveAttribute("href", /^https:\/\//);
});

test("11. hostile event text is rendered as text, never as markup", async ({ page, request }) => {
  const payload = "<img src=x onerror=window.__pwned=1><script>window.__pwned=2</script>";
  await openOverview(page);
  await control(request, "append", { action: "log.line", actor: "lab", status: "info", detail: { line: payload } });
  await expect(eventRows(page)).toHaveCount(11);
  await page.getByTestId("event-11").click();

  const detail = page.getByTestId("event-detail");
  await expect(detail).toContainText("Event #11");
  await expect(detail.getByText("<img src=x", { exact: false }).first()).toBeVisible();
  await expect(detail).toContainText(payload);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(page.locator("img[src='x']")).toHaveCount(0);
  await expect(page.locator("main script")).toHaveCount(0);
});

test("12. no page-level horizontal scroll on overview, finding and about", async ({ page }) => {
  const noOverflow = async (): Promise<void> => {
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth + 1);
  };
  await openOverview(page);
  for (const name of ["Timeline", "Findings", "Cases", "Events", "Report"]) {
    await openTab(page, name);
    await noOverflow();
  }

  await page.goto(`/${FINDING_HASH}`);
  await expect(page.getByTestId("before-after")).toBeVisible();
  await expect(page.getByTestId("diff")).toBeVisible();
  await noOverflow();

  await page.goto("/#/about");
  await expect(page.getByTestId("attribution")).toBeVisible();
  await noOverflow();
});

test("13. accessibility smoke: chips have text and event buttons are labelled", async ({ page }) => {
  await openOverview(page);
  await expect(page.getByTestId("run-state")).toHaveText(/\S/);

  const chipTexts = await page
    .locator(".status, .fixture-badge, [data-testid='run-state'], [data-testid='connection-state']")
    .evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim()));
  expect(chipTexts.length).toBeGreaterThan(10);
  for (const text of chipTexts) expect(text).not.toBe("");

  const dots = await page.locator("button[data-seq]").evaluateAll((els) => els.map((el) => (el.getAttribute("aria-label") ?? "").trim()));
  expect(dots).toHaveLength(10);
  for (const label of dots) expect(label).not.toBe("");

  const listButtons = await eventRows(page)
    .locator("button")
    .evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim()));
  expect(listButtons).toHaveLength(10);
  for (const text of listButtons) expect(text).not.toBe("");
});

test("14. each tab shows only its own part, has an address, and works from the keyboard", async ({ page, request }) => {
  await openOverview(page);
  const timeline = page.getByTestId("timeline");
  const list = page.getByTestId("event-list");
  await expect(timeline).toBeVisible();
  await expect(list).toBeHidden();

  await openTab(page, "Events");
  await expect(page).toHaveURL(/\/events$/);
  await expect(list).toBeVisible();
  await expect(timeline).toBeHidden();

  // The selection and the live feed carry over between tabs.
  await page.getByTestId("event-row-6").getByRole("button").click();
  await expect(page.getByTestId("event-detail")).toContainText("Event #6");
  await openTab(page, "Timeline");
  await expect(page.getByTestId("event-detail")).toContainText("Event #6");
  await control(request, "append");
  await expect(eventRows(page)).toHaveCount(11);

  await page.getByRole("tab", { name: /^Timeline/ }).focus();
  await page.keyboard.press("ArrowRight");
  const findings = page.getByRole("tab", { name: /^Findings/ });
  await expect(findings).toBeFocused();
  await expect(findings).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions")).toBeVisible();

  await openTab(page, "Cases");
  await expect(page.getByTestId("cases").locator("tbody tr").first()).toBeVisible();
  await openTab(page, "Report");
  await expect(page.getByTestId("export-links")).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId("cases")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("cases")).toBeVisible();
});
