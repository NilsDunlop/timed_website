import type { Locator, Page } from "@playwright/test";

import { connect, disconnect, expect, test } from "./fixtures";
import { colorPixelCount } from "./viewer";

const DNA = "Primary nucleus DNA mean (625 nm)";
const ACTIN = "Whole-cell Actin mean (505 nm)";
const DNA_COLUMN = "Nuc_Intensity_Mean_DNA";
const ACTIN_COLUMN = "Cell_Intensity_Mean_Actin";
const PRODUCTION = "R4_cpsam_dS_corrected";
const OUTLINE = [255, 224, 109] as const;
const FIELD_SIZE = 512;
const METADATA_ACCORDIONS = ["Biological annotation", "Plate and experiment", "Acquisition"];

async function openB01(page: Page, plate: string) {
  const entry = page.locator(".file-list li").filter({
    has: page.getByText(plate, { exact: true }),
  });
  await entry.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("heading", { level: 2, name: plate, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Well B1", exact: true }).click();
}

async function ready(page: Page, comparison = false) {
  await expect(page.getByTestId("viewer-status")).toHaveText(
    comparison ? "Images ready" : "Image ready",
    { timeout: 60_000 },
  );
}

async function step(page: Page, key: "ArrowRight" | "ArrowLeft", displayed: number, comparison = false) {
  await page.getByTestId("time-slider").press(key);
  await expect(page.getByTestId("displayed-time")).toHaveText(`t ${displayed + 1} / 6`);
  await ready(page, comparison);
}

async function expectMeasurementsFirst(page: Page, comparison = false) {
  const panel = page.getByTestId("measurements");
  const summaries = page.getByTestId("plate-metadata").locator("summary");
  await expect(summaries).toHaveText(
    comparison ? [...METADATA_ACCORDIONS, ...METADATA_ACCORDIONS] : METADATA_ACCORDIONS,
  );
  await expect(panel).toBeVisible();
  const measurementsPrecedeMetadata = await panel.evaluate((element) =>
    [...document.querySelectorAll('[data-testid="plate-metadata"] summary')].every(
      (summary) => Boolean(element.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING),
    ),
  );
  expect(measurementsPrecedeMetadata).toBe(true);
  return panel;
}

async function expectMeasurementDetails(panel: Locator, headings: string[], column = DNA_COLUMN) {
  const details = panel.locator("details").filter({ hasText: "Measurement details" });
  const summary = details.getByText("Measurement details", { exact: true });
  await summary.click();
  await expect(details.locator("dt")).toHaveText(["Export", "Column", "Population", "Scale"]);
  await expect(details.locator("dd")).toHaveText([
    "CellProfiler", column, "all", "Raw intensity divided by 65,535 (0–1)",
  ]);
  await expect(panel.getByRole("heading", { level: 4 })).toHaveText(headings);
  await summary.click();
}

async function inspect(panel: Locator, kind: "nucleus" | "cell" = "nucleus") {
  const mode = panel.getByRole("button", { name: `Inspect ${kind}`, exact: true });
  await expect(mode).toBeEnabled();
  if ((await mode.getAttribute("aria-pressed")) !== "true") await mode.press("Enter");
  await expect(mode).toHaveAttribute("aria-pressed", "true");
}

async function canvasRect(canvas: Locator) {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Viewer canvas is not visible");
  return box;
}

async function clickField(
  page: Page,
  canvas: Locator,
  x: number,
  y: number,
  { zoom = -0.5, panX = 0, panY = 0 } = {},
) {
  const rect = await canvasRect(canvas);
  // The viewer fits the synthetic square and backs off by half an octave.
  // Its Zoom in toolbar button restores the unpadded fit without moving the target.
  const scale = (Math.min(rect.width, rect.height) / FIELD_SIZE) * 2 ** zoom;
  await page.mouse.click(
    rect.x + rect.width / 2 + (x + 0.5 - FIELD_SIZE / 2) * scale + panX,
    rect.y + rect.height / 2 + (y + 0.5 - FIELD_SIZE / 2) * scale + panY,
  );
}

function waitForWell(page: Page, t: number, feature = DNA_COLUMN) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/measurements/well") &&
      url.searchParams.get("feature") === feature && url.searchParams.get("t") === String(t);
  });
}

async function holdResponse(page: Page, pattern: string, t?: number) {
  let seen = false;
  let finished = false;
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route(pattern, async (route) => {
    const time = new URL(route.request().url()).searchParams.get("t");
    if (seen || (t !== undefined && time !== String(t))) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    seen = true;
    await hold;
    // The viewer may abort the superseded request when switching frames.
    await route.fulfill({ response }).catch(() => {});
    finished = true;
  });
  return {
    seen: () => expect.poll(() => seen).toBe(true),
    finished: () => expect.poll(() => finished).toBe(true),
    release,
  };
}

test("TIMED measurements follow the displayed frame and the picked mask compartment", async ({
  page,
}) => {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  const [wellResponse] = await Promise.all([
    waitForWell(page, 0),
    page.getByTestId("open-selected").click(),
  ]);
  expect(await wellResponse.json()).toMatchObject({ value: 0.375, n: 2 });
  await ready(page);

  const panel = await expectMeasurementsFirst(page);
  const well = panel.getByTestId("measurement-well-A");
  const picked = panel.getByTestId("measurement-object-A");
  const frame = page.locator(".canvas-frame").first();
  const canvas = frame.locator("canvas").first();
  const catalogue = panel.getByRole("table", { name: "Intensity", exact: true });
  const find = panel.getByRole("button", { name: "Find feature", exact: true });
  const search = panel.getByRole("searchbox", { name: "Search measurements" });
  await expect(catalogue.getByRole("button")).toHaveText([DNA, ACTIN]);
  await expect(find).toHaveAttribute("aria-expanded", "false");
  await expect(search).toBeHidden();
  await expect(well).toHaveText("0.3750 · n = 2");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");

  await find.press("Enter");
  await expect(find).toHaveAttribute("aria-expanded", "true");
  await expect(search).toBeFocused();
  await search.pressSequentially("Actin");
  await expect(catalogue.getByRole("button")).toHaveText([ACTIN]);
  await search.press("Escape");
  await expect(find).toBeFocused();
  await expect(find).toHaveAttribute("aria-expanded", "false");
  await expect(search).toBeHidden();
  await expect(catalogue.getByRole("button")).toHaveText([DNA, ACTIN]);

  await page.getByRole("button", { name: "Zoom in", exact: true }).click();
  const box = await canvasRect(canvas);
  const panX = 56;
  const panY = 38;
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  // Start the drag before applying the measured translation.
  await page.mouse.move(centerX + 8, centerY + 8);
  await page.mouse.move(centerX + 8 + panX, centerY + 8 + panY, {
    steps: 8,
  });
  await page.mouse.up();
  await inspect(panel);
  const before = await colorPixelCount(page, canvas, OUTLINE, 36);
  // The nucleus protrudes into cell 2 here. Its feature row belongs to cell 1.
  const [pickResponse] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/measurements/pick")),
    clickField(page, canvas, 64, 130, { zoom: 0, panX, panY }),
  ]);
  expect(await pickResponse.json()).toMatchObject({ status: "measured", value: 0.25, label: 1 });
  await expect(picked.locator("xpath=..").getByText("Selected nucleus", { exact: true })).toBeVisible();
  await expect(picked).toHaveText("0.2500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await expect.poll(() => colorPixelCount(page, canvas, OUTLINE, 36)).toBeGreaterThan(before + 8);
  await expect(well).toHaveText("0.3750 · n = 2");
  await expectMeasurementDetails(panel, ["Well B01"]);

  await page.getByRole("button", { name: "Reset view to center" }).click();
  await panel.getByRole("button", { name: ACTIN }).click();
  await expect(well).toHaveText("0.7500 · n = 2");
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");
  await inspect(panel, "cell");
  // Cell 1 at this pixel has nuclear label 0.
  await clickField(page, canvas, 84, 56);
  await expect(picked.locator("xpath=..").getByText("Selected cell", { exact: true })).toBeVisible();
  await expect(picked).toHaveText("0.5000 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await clickField(page, canvas, 256, 256);
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");

  await panel.getByRole("button", { name: DNA }).click();
  await expect(well).toHaveText("0.3750 · n = 2");
  await inspect(panel);
  await clickField(page, canvas, 64, 152);
  await expect(picked).toContainText("No published measurement");
  await expect(frame).toHaveAttribute("data-measurement-outline", "2");

  const oldPick = await holdResponse(page, "**/measurements/pick?**", 0);
  try {
    await clickField(page, canvas, 64, 130);
    await oldPick.seen();
    await step(page, "ArrowRight", 1);
    await expect(well).toHaveText("0.2500 · n = 2");
  } finally {
    oldPick.release();
  }
  await oldPick.finished();
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");
  await inspect(panel);
  await clickField(page, canvas, 104, 130);
  await expect(picked).toHaveText("0.0000 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  const oldWell = await holdResponse(page, "**/measurements/well?**", 2);
  try {
    await step(page, "ArrowRight", 2);
    await oldWell.seen();
    await step(page, "ArrowLeft", 1);
    await expect(well).toHaveText("0.2500 · n = 2");
  } finally {
    oldWell.release();
  }
  await oldWell.finished();
  await expect(well).toHaveText("0.2500 · n = 2");
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");

  await step(page, "ArrowRight", 2);
  await expect(well).toHaveText("No finite contributors · n = 0");
  await inspect(panel);
  await clickField(page, canvas, 144, 152);
  await expect(picked).toHaveText("Ambiguous published measurements · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await step(page, "ArrowLeft", 1);
  await expect(well).toHaveText("0.2500 · n = 2");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await disconnect(page);
});

test("TIMED comparisons report measurement coverage and highlights per image", async ({ page }) => {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  await openB01(page, "test_plate_2");
  await page.getByTestId("open-comparison").click();
  await ready(page, true);

  const panel = await expectMeasurementsFirst(page, true);
  await panel.getByRole("button", { name: ACTIN }).click();
  await expect(panel.getByTestId("measurement-well-A")).toHaveText("0.7500 · n = 2");
  await expect(panel.getByTestId("measurement-well-B")).toContainText("No published well measurement");
  await expectMeasurementDetails(panel, ["Well A B01", "Well B B01"], ACTIN_COLUMN);
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  await expect(frames).toHaveCount(2);
  await inspect(panel, "cell");
  await clickField(page, frames.nth(0).locator("canvas").first(), 84, 56);
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("0.5000 · label 1");
  await expect(frames.nth(0)).toHaveAttribute("data-measurement-outline", "1");
  await clickField(page, frames.nth(1).locator("canvas").first(), 72, 56);
  await expect(frames.nth(0)).toHaveAttribute("data-measurement-outline", "1");
  await expect(frames.nth(1)).not.toHaveAttribute("data-measurement-outline", "1");
  await step(page, "ArrowRight", 1, true);
  await expect(panel.getByTestId("measurement-well-A")).toHaveText("0.5000 · n = 2");
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("No object selected");
  await expect(panel.getByTestId("measurement-object-B")).toHaveText("Object picking unavailable");
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expect(frames.nth(1)).not.toHaveAttribute("data-measurement-outline");
  await disconnect(page);
});

test("TIMED comparison keeps the newer pick on its own site", async ({ page }) => {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  const href = await page.getByTestId("open-selected").getAttribute("href");
  const comparison = new URL(href!, page.url());
  comparison.searchParams.append("compare", "B01_s2.zarr");
  await page.goto(comparison.href);
  await ready(page, true);

  const panel = page.getByTestId("measurements");
  await panel.getByRole("button", { name: ACTIN }).click();
  await expect(panel.getByTestId("measurement-well-A")).toHaveText("0.7500 · n = 2");
  await expect(panel.getByTestId("measurement-well-B")).toHaveText("0.7500 · n = 2");
  await inspect(panel, "cell");
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  const stale = await holdResponse(page, "**/measurements/pick?**", 0);
  try {
    await clickField(page, frames.nth(0).locator("canvas").first(), 84, 56);
    await stale.seen();
    await clickField(page, frames.nth(1).locator("canvas").first(), 88, 56);
    await expect(panel.getByTestId("measurement-object-B")).toHaveText("1.0000 · label 1");
  } finally {
    stale.release();
  }
  await stale.finished();
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("No object selected");
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expect(frames.nth(1)).toHaveAttribute("data-measurement-outline", "1");
  await disconnect(page);
});

test("TIMED cell selection clears before a reused mask label can be picked", async ({ page }) => {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  await page.getByTestId("open-selected").click();
  await ready(page);

  const panel = page.getByTestId("measurements");
  const well = panel.getByTestId("measurement-well-A");
  const picked = panel.getByTestId("measurement-object-A");
  const frame = page.locator(".canvas-frame").first();
  const canvas = frame.locator("canvas").first();
  await panel.getByRole("button", { name: ACTIN }).click();
  await step(page, "ArrowRight", 1);
  await expect(well).toHaveText("0.5000 · n = 2");
  await inspect(panel, "cell");
  await clickField(page, canvas, 124, 56);
  await expect(picked).toHaveText("0.7500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  // Frame 3 uses label 1 for a different mask at a different pixel.
  await step(page, "ArrowRight", 2);
  await expect(well).toHaveText("0.2500 · n = 1");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await clickField(page, canvas, 144, 152);
  await expect(picked).toHaveText("0.2500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  await step(page, "ArrowLeft", 1);
  await expect(well).toHaveText("0.5000 · n = 2");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  const cancelled = await holdResponse(page, "**/measurements/pick?**", 1);
  const inspectCell = panel.getByRole("button", { name: "Inspect cell", exact: true });
  try {
    await clickField(page, canvas, 124, 56);
    await cancelled.seen();
    await inspectCell.press("Enter");
    await expect(inspectCell).toHaveAttribute("aria-pressed", "false");
    await expect(picked).toHaveText("No object selected");
    await expect(frame).not.toHaveAttribute("data-measurement-outline");
  } finally {
    cancelled.release();
  }
  await cancelled.finished();
  await inspect(panel, "cell");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");

  await page.route("**/measurements/well?**", async (route) => {
    await route.fulfill({ status: 204 });
  }, { times: 1 });
  await step(page, "ArrowRight", 2);
  await expect(well).toHaveText("Well measurement could not be loaded");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await step(page, "ArrowLeft", 1);
  await expect(well).toHaveText("0.5000 · n = 2");
  await disconnect(page);
});

test("TIMED Actin-only profiles keep the catalogue available without object picking", async ({ page }) => {
  // The backend suite covers a real Actin-only export with no object root.
  await page.route("**/measurements/well?**", async (route) => {
    const response = await route.fetch();
    const reading = await response.json();
    const unavailable = reading.feature === DNA_COLUMN
      ? { status: "unavailable", value: null, n: null }
      : {};
    await route.fulfill({
      response, json: { ...reading, ...unavailable, can_pick: false, pick_model: null },
    });
  });
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  await page.getByTestId("open-selected").click();
  await ready(page);

  const panel = page.getByTestId("measurements");
  const well = panel.getByTestId("measurement-well-A");
  await expect(well).toHaveText("No published well measurement");
  await expect(panel.getByRole("button", { name: "Inspect nucleus" })).toBeDisabled();
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("Object picking unavailable");
  await panel.getByRole("button", { name: ACTIN }).click();
  await expect(well).toHaveText("0.7500 · n = 2");
  await expect(panel.getByRole("button", { name: "Inspect cell" })).toBeDisabled();
  await step(page, "ArrowRight", 1);
  await expect(well).toHaveText("0.5000 · n = 2");
  await disconnect(page);
});

test("TIMED saved raw run disables picks while the mask catalogue loads", async ({ page }) => {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  const href = await page.getByTestId("open-selected").getAttribute("href");
  const viewer = new URL(href!, page.url());
  viewer.searchParams.set("model", "masks_raw");
  const catalogue = await holdResponse(page, "**/masks?**");
  const panel = page.getByTestId("measurements");
  const inspectNucleus = panel.getByRole("button", { name: "Inspect nucleus" });
  try {
    const [well] = await Promise.all([waitForWell(page, 0), page.goto(viewer.href)]);
    await catalogue.seen();
    await ready(page);
    expect(new URL(well.url()).searchParams.get("model")).toBe("masks_raw");
    expect(await well.json()).toMatchObject({ value: 0.375, n: 2, can_pick: false });
    await expect(panel.getByTestId("measurement-well-A")).toHaveText("0.3750 · n = 2");
    await expect(inspectNucleus).toBeDisabled();
  } finally {
    catalogue.release();
  }
  await catalogue.finished();
  const model = page.getByTestId("segmentation-panel").getByRole("combobox", { name: "Model" });
  await expect(model).toHaveValue("masks_raw");
  await expect(inspectNucleus).toBeDisabled();
  await model.selectOption(PRODUCTION);
  await expect(inspectNucleus).toBeEnabled();
  await disconnect(page);
});

test("TIMED object-only coverage can inspect a mask without a pooled median", async ({ page }) => {
  // The backend suite runs the corresponding dataset with no profile root.
  await page.route("**/measurements/well?**", async (route) => {
    const response = await route.fetch();
    const reading = await response.json();
    await route.fulfill({
      response, json: { ...reading, status: "unavailable", value: null, n: null },
    });
  });
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  await page.getByTestId("open-selected").click();
  await ready(page);

  const panel = page.getByTestId("measurements");
  const frame = page.locator(".canvas-frame").first();
  await expect(panel.getByTestId("measurement-well-A")).toHaveText("No published well measurement");
  await inspect(panel);
  await clickField(page, frame.locator("canvas").first(), 64, 130);
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("0.2500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await disconnect(page);
});

test("TIMED images and metadata remain available without either measurement root", async ({ page }) => {
  await connect(page, "local");
  await page.getByRole("link", { name: "Data", exact: true }).click();
  await page.getByRole("listitem").filter({ hasText: "test-data" })
    .getByRole("button", { name: "Open folder" }).click();
  await page.getByRole("listitem").filter({ hasText: "test_plate.zarr" })
    .getByRole("button", { name: "Link", exact: true }).click();
  await page.getByRole("button", { name: "Well B1", exact: true }).click();
  const [first] = await Promise.all([waitForWell(page, 0), page.getByTestId("open-selected").click()]);
  await ready(page);
  expect(await first.json()).toMatchObject({ available: false, can_pick: false });
  await expect(page.getByTestId("measurements")).toHaveCount(0);
  await expect(page.getByTestId("plate-metadata").locator("summary")).toHaveText(METADATA_ACCORDIONS);
  const [next] = await Promise.all([waitForWell(page, 1), step(page, "ArrowRight", 1)]);
  expect(await next.json()).toMatchObject({ available: false, can_pick: false });
  await expect(page.getByTestId("measurements")).toHaveCount(0);
  await disconnect(page);
});
