import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import type { components } from "../../src/lib/api/dataserver-schema";
import { connect, disconnect, expect, test } from "./fixtures";
import { colorPixelCount, pixelSignature } from "./viewer";

const DNA = "Primary nucleus DNA mean (625 nm)";
const ACTIN = "Whole-cell Actin mean (505 nm)";
const DNA_COLUMN = "Nuc_Intensity_Mean_DNA";
const ACTIN_COLUMN = "Cell_Intensity_Mean_Actin";
const PRODUCTION = "R4_cpsam_dS_corrected";
const OUTLINE = [255, 224, 109] as const;
const FIELD_SIZE = 512;
const METADATA_ACCORDIONS = ["Biological annotation", "Plate and experiment", "Acquisition"];
const CYTO_COLUMN = "Cyto_Intensity_Mean_Actin";
const GOLGI_COLUMN = "Golgi_Intensity_Mean_Golgi";
const GOLGI_ACTIN_COLUMN = "Golgi_Intensity_Mean_Actin";
const CELL_DNA_COLUMN = "Cell_Intensity_Mean_DNA";
const INTEGRATED_COLUMN = "Cell_Intensity_Integrated_Actin";
const DISTANCE_COLUMN = "Cell_Intensity_MassDisplacement_Actin";
const GOLGI_ORGANIZATION = {
  Golgi_Organization_CentroidNucleusDistance_Golgi: "Golgi to nucleus distance",
  Golgi_Organization_RadiusOfGyration_Golgi: "Golgi radius of gyration",
  Golgi_Organization_PerinuclearFraction_Golgi: "Golgi signal near the nucleus",
  Golgi_Organization_NucleusAreaRatio_Golgi: "Golgi to nucleus area ratio",
} as const;
const PERINUCLEAR_COLUMN = "Golgi_Organization_PerinuclearFraction_Golgi";
const FRAGMENTS_COLUMN = "Golgi_Count_Fragments_Golgi";
const DMSO_HELP = "Median of DMSO well medians on this plate at this hour. Each contributing well counts once.";
const DMSO_FULL_SCOPE = "1".repeat(64);
const DMSO_EXCLUDED_SCOPE = "2".repeat(64);
const NUCLEAR_DNA_DESCRIPTION = "Average pixel intensity in the primary nucleus, measured in the DNA channel.";
const INTENSITY_CHOICES = {
  Compartment: ["Nucleus", "Cell", "Cytoplasm", "Golgi"],
  Signal: ["DNA", "Actin", "Golgi"],
} as const;

const legacyTest = test.extend<{ legacyCatalogue: void }>({
  legacyCatalogue: [
    async ({ page, browserErrors }, use) => {
      browserErrors.allow(/server responded with a status of 404/, "The older server has no catalogue route");
      await page.route("**/measurements/catalogue?**", (route) => route.fulfill({
        status: 404,
        json: { detail: "Not Found" },
      }));
      await use();
    },
    { auto: true },
  ],
});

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

async function expectMeasurementsFirst(page: Page, panes = 1) {
  const panel = page.getByTestId("measurements");
  const summaries = page.getByTestId("plate-metadata").locator("summary");
  await expect(summaries).toHaveText(
    Array.from({ length: panes }).flatMap(() => METADATA_ACCORDIONS),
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
  canvas: Locator,
  x: number,
  y: number,
  { zoom = -0.5, panX = 0, panY = 0 } = {},
) {
  const rect = await canvasRect(canvas);
  // The viewer fits the synthetic square and backs off by half an octave.
  // Its Zoom in toolbar button restores the unpadded fit without moving the target.
  const scale = (Math.min(rect.width, rect.height) / FIELD_SIZE) * 2 ** zoom;
  await canvas.click({
    position: {
      x: rect.width / 2 + (x + 0.5 - FIELD_SIZE / 2) * scale + panX,
      y: rect.height / 2 + (y + 0.5 - FIELD_SIZE / 2) * scale + panY,
    },
    delay: 30,
  });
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

legacyTest("TIMED legacy measurements follow the displayed frame and the picked mask compartment", async ({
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
  await expect(catalogue.getByRole("columnheader", { name: "DMSO median", exact: true })).toHaveCount(0);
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
    clickField(canvas, 64, 130, { zoom: 0, panX, panY }),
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
  await clickField(canvas, 84, 56);
  await expect(picked.locator("xpath=..").getByText("Selected cell", { exact: true })).toBeVisible();
  await expect(picked).toHaveText("0.5000 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await clickField(canvas, 256, 256);
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");

  await panel.getByRole("button", { name: DNA }).click();
  await expect(well).toHaveText("0.3750 · n = 2");
  await inspect(panel);
  await clickField(canvas, 64, 152);
  await expect(picked).toContainText("No published measurement");
  await expect(frame).toHaveAttribute("data-measurement-outline", "2");

  const oldPick = await holdResponse(page, "**/measurements/pick?**", 0);
  try {
    await clickField(canvas, 64, 130);
    await oldPick.seen();
    await step(page, "ArrowRight", 1);
    await expect(well).toHaveText("0.2500 · n = 2");
  } finally {
    oldPick.release();
  }
  await oldPick.finished();
  await expect(frame).not.toHaveAttribute("data-measurement-outline", "1");
  await inspect(panel);
  await clickField(canvas, 104, 130);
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
  await clickField(canvas, 144, 152);
  await expect(picked).toHaveText("Ambiguous published measurements · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await step(page, "ArrowLeft", 1);
  await expect(well).toHaveText("0.2500 · n = 2");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await disconnect(page);
});

legacyTest("TIMED legacy comparisons report measurement coverage and highlights per image", async ({ page }) => {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  await openB01(page, "test_plate_2");
  await page.getByTestId("open-comparison").click();
  await ready(page, true);

  const panel = await expectMeasurementsFirst(page, 2);
  await panel.getByRole("button", { name: ACTIN }).click();
  await expect(panel.getByTestId("measurement-well-A")).toHaveText("0.7500 · n = 2");
  await expect(panel.getByTestId("measurement-well-B")).toContainText("No published well measurement");
  await expectMeasurementDetails(panel, ["Well A B01", "Well B B01"], ACTIN_COLUMN);
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  await expect(frames).toHaveCount(2);
  await inspect(panel, "cell");
  await clickField(frames.nth(0).locator("canvas").first(), 84, 56);
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("0.5000 · label 1");
  await expect(frames.nth(0)).toHaveAttribute("data-measurement-outline", "1");
  await clickField(frames.nth(1).locator("canvas").first(), 72, 56);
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

legacyTest("TIMED legacy comparison keeps the newer pick on its own site", async ({ page }) => {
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
    await clickField(frames.nth(0).locator("canvas").first(), 84, 56);
    await stale.seen();
    await clickField(frames.nth(1).locator("canvas").first(), 88, 56);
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

legacyTest("TIMED legacy cell selection clears before a reused mask label can be picked", async ({ page }) => {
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
  await clickField(canvas, 124, 56);
  await expect(picked).toHaveText("0.7500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  // Frame 3 uses label 1 for a different mask at a different pixel.
  await step(page, "ArrowRight", 2);
  await expect(well).toHaveText("0.2500 · n = 2");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await clickField(canvas, 144, 152);
  await expect(picked).toHaveText("0.2500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  await step(page, "ArrowLeft", 1);
  await expect(well).toHaveText("0.5000 · n = 2");
  await expect(picked).toHaveText("No object selected");
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  const cancelled = await holdResponse(page, "**/measurements/pick?**", 1);
  const inspectCell = panel.getByRole("button", { name: "Inspect cell", exact: true });
  try {
    await clickField(canvas, 124, 56);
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

legacyTest("TIMED legacy Actin-only profiles keep the catalogue available without object picking", async ({ page }) => {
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

legacyTest("TIMED legacy saved raw run disables picks while the mask catalogue loads", async ({ page }) => {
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

legacyTest("TIMED legacy object-only coverage can inspect a mask without a pooled median", async ({ page }) => {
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
  await clickField(frame.locator("canvas").first(), 64, 130);
  await expect(panel.getByTestId("measurement-object-A")).toHaveText("0.2500 · label 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await disconnect(page);
});

legacyTest("TIMED legacy images and metadata remain available without either measurement root", async ({ page }) => {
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

function measurementRow(panel: Locator, feature: string) {
  return panel.getByTestId(`measurement-feature-${feature}`);
}

function measurementDetails(panel: Locator, feature: string) {
  return panel.getByTestId(`measurement-details-${feature}`);
}

function descriptionButton(panel: Locator, feature: string) {
  return measurementRow(panel, feature).getByRole("button", { name: `Description for ${feature}`, exact: true });
}

function intensityRows(panel: Locator) {
  return panel.getByTestId("measurement-scroll").locator("tbody tr[data-feature-id]");
}

function columnFilter(panel: Locator, column: keyof typeof INTENSITY_CHOICES) {
  const name = `Filter ${column}`;
  return {
    trigger: panel.getByRole("button", { name, exact: true }),
    dialog: panel.getByRole("dialog", { name, exact: true }),
  };
}

type NumericColumn = "Well median" | "DMSO median" | "Selected object";
type NumericOrder = "Feature order" | "Highest first" | "Lowest first";
type NumericMeasure = "Well value" | "Difference from DMSO" | "Selected value" | "Difference from well";
type FeatureUnit = "all" | "scaled" | "integrated" | "distance";

function numericFilter(panel: Locator, column: NumericColumn) {
  const name = `Filter ${column}`;
  const dialog = panel.getByRole("dialog", { name, exact: true });
  return {
    trigger: panel.getByRole("button", { name, exact: true }),
    dialog,
    measure: dialog.getByRole("combobox", { name: "Filter by", exact: true }),
    range: dialog.locator("details").filter({ hasText: "Value range" }),
    minimum: dialog.getByLabel("Minimum", { exact: true }),
    maximum: dialog.getByLabel("Maximum", { exact: true }),
    order: dialog.getByRole("combobox", { name: "Order", exact: true }),
    unit: dialog.getByRole("combobox", { name: "Features measured in", exact: true }),
    apply: dialog.getByRole("button", { name: "Apply", exact: true }),
    clear: dialog.getByRole("button", { name: "Clear", exact: true }),
    cancel: dialog.getByRole("button", { name: "Cancel", exact: true }),
  };
}

async function openValueRange(range: Locator) {
  if (!(await range.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await range.locator("summary").click();
  }
}

async function applyNumericFilter(
  panel: Locator,
  column: NumericColumn,
  draft: { measure?: NumericMeasure; minimum?: string; maximum?: string; order?: NumericOrder; unit?: FeatureUnit },
) {
  const menu = numericFilter(panel, column);
  await menu.trigger.click();
  if (draft.measure !== undefined) await menu.measure.selectOption({ label: draft.measure });
  if (draft.order !== undefined) await menu.order.selectOption({ label: draft.order });
  if (draft.minimum !== undefined || draft.maximum !== undefined) await openValueRange(menu.range);
  if (draft.minimum !== undefined) await menu.minimum.fill(draft.minimum);
  if (draft.maximum !== undefined) await menu.maximum.fill(draft.maximum);
  if (draft.unit !== undefined) await menu.unit.selectOption(draft.unit);
  await menu.apply.click();
  await expect(menu.dialog).toBeHidden();
}

async function clearNumericFilter(panel: Locator, column: NumericColumn) {
  const menu = numericFilter(panel, column);
  await menu.trigger.click();
  await menu.clear.click();
  await expect(menu.dialog).toBeHidden();
}

async function applyFeatureSearch(panel: Locator, fragment: string) {
  const search = featureSearch(panel);
  await search.find.press("Enter");
  await search.input.fill(fragment);
  await search.input.press("Enter");
  await expect(search.find).toBeFocused();
}

async function chooseIntensity(
  panel: Locator,
  column: keyof typeof INTENSITY_CHOICES,
  choices: readonly string[],
) {
  const { trigger, dialog } = columnFilter(panel, column);
  await trigger.click();
  for (const name of INTENSITY_CHOICES[column]) {
    await dialog.getByRole("checkbox", { name, exact: true }).setChecked(choices.includes(name));
  }
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog).toBeHidden();
}

function featureSearch(panel: Locator) {
  return {
    find: panel.getByRole("button", { name: "Find feature", exact: true }),
    apply: panel.getByRole("button", { name: "Apply filter", exact: true }),
    input: panel.getByRole("searchbox", { name: /^Filter (?:.+ features|all measurements)$/ }),
    clear: panel.getByRole("button", { name: "Clear feature search" }),
  };
}

function isHitTarget(element: Element) {
  const rect = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
}

async function expectIntensityCount(panel: Locator, count: number) {
  await expect(intensityRows(panel)).toHaveCount(count);
  await expect(panel.getByTestId("measurement-context")).toHaveText(
    count === 192 ? "192 features" : `${count} of 192 features`,
  );
}

function nextPaint(page: Page) {
  return page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

function measurementRequests(page: Page, routeName: string, profileProduct = "well") {
  const queries: URLSearchParams[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.endsWith(`/measurements/${routeName}`)) return;
    if (routeName === "well-block" && (url.searchParams.get("product") ?? "well") !== profileProduct) return;
    queries.push(url.searchParams);
  });
  return queries;
}

function blockIds(query: URLSearchParams) {
  return (query.get("features") ?? "").split(",").filter(Boolean);
}

async function openTimedMeasurements(page: Page) {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  await page.getByTestId("open-selected").click();
  await ready(page);
  return expectMeasurementsFirst(page);
}

async function mockDeclaredCatalogue(page: Page, onlyFamily?: string) {
  const declaration = JSON.parse(readFileSync(new URL(
    "../../../../services/dataserver/src/timed_dataserver/timed_measurement_v1.json", import.meta.url,
  ), "utf8")) as { columns: [id: string, unit: string, definition: string][] };
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const catalogue: components["schemas"]["MeasurementCatalogueResponse"] = await response.json();
    const existing = new Map(catalogue.features.map((feature) => [feature.id, feature]));
    const templates = new Map(catalogue.features.map((feature) => [feature.family, feature]));
    catalogue.features = declaration.columns.flatMap(([id, unit, definition]) => {
      const [, family] = id.split("_");
      if (onlyFamily && family !== onlyFamily) return [];
      const feature = existing.get(id);
      if (feature) return [feature];
      const template = templates.get(family);
      if (!template) throw new Error(`Missing fixture descriptor for ${family}`);
      // The fixture omits most numeric columns. Add declaration-only rows for browsing.
      return [{ ...template, id, label: (GOLGI_ORGANIZATION as Record<string, string>)[id] ?? id,
        unit, definition, well: false, object: false, dmso: false, aliases: [] }];
    });
    await route.fulfill({ response, json: catalogue });
  });
}

async function openIntensityComparison(page: Page, fields = ["B01_s2.zarr"]) {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.goto("/data?collection=timed");
  await openB01(page, "test_plate");
  const href = await page.getByTestId("open-selected").getAttribute("href");
  const comparison = new URL(href!, page.url());
  for (const field of fields) comparison.searchParams.append("compare", field);
  await page.goto(comparison.href);
  await ready(page, true);
  return expectMeasurementsFirst(page, fields.length + 1);
}

function isDmsoBlock(url: URL) {
  return url.pathname.endsWith("/measurements/well-block") && url.searchParams.get("product") === "dmso";
}

async function mockDmsoCoverage(
  page: Page,
  reference: (query: URLSearchParams) => { scope: string | null; exclusion?: string; wellScope?: string },
) {
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const catalogue = await response.json();
    const url = new URL(route.request().url());
    const { scope, exclusion, wellScope } = reference(url.searchParams);
    if (wellScope) {
      // Only B01 has real synthetic well profiles. Its feature descriptors also
      // apply to the two treated-well stubs, whose medians stay independent.
      url.searchParams.set("well", "B01");
      const fixture = await (await route.fetch({ url: url.href })).json();
      catalogue.profile_status = "available";
      catalogue.well_scope = wellScope;
      catalogue.features = fixture.features.map((feature: { object: boolean }) => ({ ...feature, object: false }));
    }
    await route.fulfill({ response, json: {
      ...catalogue, dmso_scope: scope, dmso_excluded_well: exclusion ?? null,
    } });
  });
}

type DmsoReading = {
  status: "measured" | "unavailable" | "ambiguous" | "missing_column" | "insufficient_controls" | "revision_changed";
  value?: number;
  n_values?: number;
  n_wells?: number;
};

function dmsoCenter(value: number, contributors: number): DmsoReading {
  return { status: "measured", value, n_values: contributors, n_wells: contributors };
}

function dmsoBlock(query: URLSearchParams, readings: Record<string, DmsoReading>, fallback: DmsoReading) {
  return { values: {}, dmso: Object.fromEntries(blockIds(query).map((id) => [id, readings[id] ?? fallback])) };
}

test("TIMED Intensity is one continuous sequence backed by 25-feature blocks", async ({ page }) => {
  const catalogues = measurementRequests(page, "catalogue");
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  const panel = await openTimedMeasurements(page);
  const scroll = panel.getByTestId("measurement-scroll");
  const rows = intensityRows(panel);
  await expectIntensityCount(panel, 192);
  await expect(rows.first()).toHaveAttribute("data-testid", `measurement-feature-${DNA_COLUMN}`);
  await expect(rows.nth(1)).toHaveAttribute("data-testid", `measurement-feature-${ACTIN_COLUMN}`);
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toContainText("0.7500");
  expect(catalogues).toHaveLength(1);
  expect(wells).toHaveLength(1);
  expect(blockIds(wells[0])).toHaveLength(25);
  expect(geometry).toHaveLength(0);

  await scroll.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  for (let index = 25; index < 175; index += 25) {
    await rows.nth(index).scrollIntoViewIfNeeded();
    const feature = (await rows.nth(index).getAttribute("data-testid"))!.replace("measurement-feature-", "");
    await expect.poll(() => wells.some((query) => blockIds(query).includes(feature))).toBe(true);
  }
  await scroll.focus();
  await scroll.press("End");
  await expect.poll(() => scroll.evaluate((element) => {
    return Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop);
  })).toBeLessThan(2);
  const lastId = (await rows.last().getAttribute("data-testid"))!.replace("measurement-feature-", "");
  await expect.poll(() => wells.some((query) => blockIds(query).includes(lastId))).toBe(true);
  expect(wells.map((query) => blockIds(query).length)).toEqual([25, 25, 25, 25, 25, 25, 25, 17]);
  expect(new Set(wells.flatMap(blockIds)).size).toBe(192);

  await scroll.press("Home");
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toContainText("0.7500");
  expect(wells).toHaveLength(8);
  expect(catalogues).toHaveLength(1);
  expect(geometry).toHaveLength(0);
  await expect(page.getByTestId("displayed-time")).toHaveText("t 1 / 6");
  await page.getByRole("button", { name: "Hide controls" }).click();
  await scroll.press("ArrowRight");
  await expect(page.getByTestId("displayed-time")).toHaveText("t 1 / 6");
  await page.getByRole("button", { name: "Show controls" }).click();

  const search = featureSearch(panel);
  await search.find.press("Enter");
  await expect(search.input).toBeFocused();
  await expect(search.find).toHaveCount(0);
  await expect(search.apply).toHaveCount(1);
  await search.input.fill(INTEGRATED_COLUMN);
  expect(wells).toHaveLength(8);
  await search.apply.click();
  await expect(search.input).toBeHidden();
  await expect(search.find).toBeFocused();
  await expectIntensityCount(panel, 1);
  const integrated = rows.first().getByTestId("measurement-well-A");
  await expect(descriptionButton(panel, INTEGRATED_COLUMN)).toContainText("scaled intensity × px²");
  await expect(integrated).toHaveText("161.7284");
  await expect(integrated.locator("..")).toHaveAccessibleName("161.7284 scaled intensity × px²");
  expect(wells).toHaveLength(8);
  await search.find.press("Enter");
  await expect(search.input).toHaveValue(INTEGRATED_COLUMN);
  await search.input.press("Enter");
  await expect(search.find).toBeFocused();
  await expect(search.input).toBeHidden();
  await expectIntensityCount(panel, 1);
  await nextPaint(page);
  expect(wells).toHaveLength(8);
  expect(catalogues).toHaveLength(1);
  expect(geometry).toHaveLength(0);
  await disconnect(page);
});

test("TIMED C1f displays an hourly reference and both counts before picking", async ({ page }) => {
  const dmsoRequests = measurementRequests(page, "well-block", "dmso");
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  await mockDmsoCoverage(page, () => ({ scope: DMSO_EXCLUDED_SCOPE, exclusion: "B01" }));
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const firstFrame = query.get("t") === "0";
    const json = dmsoBlock(query, {
      [ACTIN_COLUMN]: dmsoCenter(firstFrame ? 0.412349 : 0.612349, 5),
      [DNA_COLUMN]: dmsoCenter(firstFrame ? 0.432149 : 0.532149, 5),
    }, dmsoCenter(0.558949, 5));
    await route.fulfill({ json });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await openTimedMeasurements(page);
  const header = panel.getByRole("columnheader", { name: "DMSO median", exact: true });
  await expect(header).toHaveAccessibleDescription(DMSO_HELP);
  const headings = panel.getByRole("columnheader");
  const names = ["Feature", "Compartment", "Signal", "Well median", "DMSO median", "Selected object"];
  await expect(headings).toHaveCount(names.length);
  for (const [index, name] of names.entries()) await expect(headings.nth(index)).toHaveAccessibleName(name);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const dna = measurementRow(panel, DNA_COLUMN);
  const dmsoActin = actin.getByTestId("measurement-dmso-A");
  const selected = actin.getByTestId("measurement-object");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(dmsoActin).toHaveText("0.4123");
  await expect(dmsoActin).toHaveAccessibleName("0.4123 scaled intensity");
  await expect(dna.getByTestId("measurement-dmso-A")).toHaveText("0.4321");
  await expect(selected).toHaveText("—");
  expect(geometry).toHaveLength(0);
  expect(dmsoRequests.map((query) => blockIds(query).length)).toEqual([25]);

  const disclosure = descriptionButton(panel, ACTIN_COLUMN);
  const expanded = measurementDetails(panel, ACTIN_COLUMN);
  await expect(disclosure).toHaveAccessibleDescription(/contributing object counts.*control-well counts/i);
  await expect(expanded).toBeHidden();
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  const detailId = await expanded.getAttribute("id");
  expect(detailId).toBeTruthy();
  await expect(disclosure).toHaveAttribute("aria-controls", detailId!);
  await expect(expanded.locator("td")).toHaveAttribute("colspan", "6");
  await expect(expanded.getByTestId("measurement-count-A")).toHaveText("2 objects across sites");
  await expect(expanded.getByTestId("measurement-dmso-count-A")).toHaveText("5 other control wells");
  const groups = expanded.locator(".intensity-feature-detail-grid > div");
  const groupAlignment = () => groups.evaluateAll((items) => {
    const [description, contributors] = items.map((item) => item.getBoundingClientRect());
    return description && contributors && [contributors.x > description.x, contributors.y > description.y];
  });
  await expect.poll(groupAlignment).toEqual([true, false]);
  expect(await expanded.evaluate((element) => element.previousElementSibling?.getAttribute("data-feature-id")))
    .toBe(ACTIN_COLUMN);
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(dmsoActin).toHaveText("0.4123");
  await disclosure.press("Enter");
  await expect(disclosure).toBeFocused();
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(expanded).toBeHidden();
  await nextPaint(page);
  expect(dmsoRequests).toHaveLength(1);

  await applyNumericFilter(panel, "Well median", { unit: "scaled", order: "Highest first" });
  await expectIntensityCount(panel, 156);
  await expect(intensityRows(panel).first().getByTestId("measurement-dmso-A")).toHaveText(/^0\.\d{4}$/);
  await nextPaint(page);
  expect(new Set(wells.flatMap(blockIds)).size).toBeGreaterThanOrEqual(156);
  expect(new Set(dmsoRequests.flatMap(blockIds)).size).toBeLessThanOrEqual(50);
  expect(geometry).toHaveLength(0);
  await clearNumericFilter(panel, "Well median");
  await expectIntensityCount(panel, 192);
  await expect(dmsoActin).toHaveText("0.4123");

  const scroll = panel.getByTestId("measurement-scroll");
  // Jump between the two loaded blocks. An animated keyboard scroll can
  // legitimately visit and start loading previously unseen intermediate rows.
  await scroll.evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "instant" }));
  await expect(intensityRows(panel).last().getByTestId("measurement-dmso-A")).toHaveText("0.5589");
  const loadedReferences = dmsoRequests.length;
  await scroll.evaluate((element) => element.scrollTo({ top: 0, behavior: "instant" }));
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(dmsoActin).toHaveText("0.4123");
  await nextPaint(page);
  expect(dmsoRequests).toHaveLength(loadedReferences);
  expect(geometry).toHaveLength(0);

  const frame = page.locator(".canvas-frame").first();
  await inspect(panel, "cell");
  await clickField(frame.locator("canvas").first(), 84, 56);
  await expect(selected).toHaveText("0.5000");
  await expect(dna.getByTestId("measurement-object")).toHaveText("0.2500");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  expect(geometry).toHaveLength(1);

  await page.setViewportSize({ width: 720, height: 900 });
  await scroll.scrollIntoViewIfNeeded();
  await scroll.evaluate((element) => element.scrollTo({ left: 0, behavior: "instant" }));
  for (const item of [headings.last(), selected]) {
    await expect.poll(() => item.evaluate((cell) => {
      const region = cell.closest<HTMLElement>(".intensity-scroll")!;
      const body = region.getBoundingClientRect();
      const box = cell.getBoundingClientRect();
      const left = body.left + region.clientLeft;
      return Math.max(left - box.left, box.right - (left + region.clientWidth));
    })).toBeLessThanOrEqual(1);
  }
  const referencesBeforeExpansion = dmsoRequests.length;
  await disclosure.press("Enter");
  await expect.poll(groupAlignment).toEqual([false, true]);
  await disclosure.press("Enter");
  await expect(disclosure).toBeFocused();
  await nextPaint(page);
  expect(dmsoRequests).toHaveLength(referencesBeforeExpansion);
  const details = panel.locator("details.intensity-details");
  await details.locator("summary").press("Enter");
  await expect(details.locator("dt")).toHaveText(["Frame", "Export", "Population", "Scale"]);
  await expect.poll(() => details.locator("dl > div").evaluateAll((cards) => {
    const boxes = cards.map((card) => card.getBoundingClientRect());
    return [new Set(boxes.map((box) => box.x)).size, new Set(boxes.map((box) => box.y)).size];
  })).toEqual([2, 2]);
  for (const zoom of [1, 2]) {
    await page.evaluate((scale) => { document.documentElement.style.zoom = String(scale); }, zoom);
    for (const item of [header, selected]) {
      await item.evaluate((element) => element.scrollIntoView({ block: "nearest", inline: "center" }));
      await expect.poll(() => item.evaluate(isHitTarget)).toBe(true);
    }
  }
  await page.evaluate(() => { document.documentElement.style.removeProperty("zoom"); });
  await page.setViewportSize({ width: 1440, height: 900 });

  await step(page, "ArrowRight", 1);
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.5000");
  await expect(dmsoActin).toHaveText("0.6123");
  await expect(dna.getByTestId("measurement-dmso-A")).toHaveText("0.5321");
  await expect(selected).toHaveText("—");
  await expect(panel.getByTestId("measurement-inspection")).toHaveCount(0);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  expect(geometry).toHaveLength(1);
  expect(dmsoRequests.every((query) => blockIds(query).length <= 25)).toBe(true);
  expect(dmsoRequests.filter((query) => query.get("t") === "1")).toHaveLength(1);
  await disconnect(page);
});

test("TIMED C1b commits or cancels multi-value column and keyboard search filters", async ({ page }) => {
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  const panel = await openTimedMeasurements(page);
  const canvas = page.locator(".canvas-frame canvas").first();
  const originalPixels = await pixelSignature(page, canvas);
  const scroll = panel.getByTestId("measurement-scroll");
  const rows = intensityRows(panel);
  await expectIntensityCount(panel, 192);
  await expect(measurementRow(panel, DNA_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.3750");
  await expect(panel.getByTestId("measurement-inspection")).toHaveCount(0);

  const compartment = columnFilter(panel, "Compartment");
  const signal = columnFilter(panel, "Signal");
  await compartment.trigger.press("Enter");
  const beforeDraft = wells.length;
  await compartment.dialog.getByRole("checkbox", { name: "Cell", exact: true }).uncheck();
  await expectIntensityCount(panel, 192);
  await nextPaint(page);
  expect(wells).toHaveLength(beforeDraft);
  await compartment.dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(compartment.dialog).toBeHidden();
  await expect(compartment.trigger).toBeFocused();
  await compartment.trigger.press("Space");
  await expect(compartment.dialog.getByRole("checkbox", { name: "Cell", exact: true })).toBeChecked();
  await compartment.dialog.getByRole("checkbox", { name: "Cell", exact: true }).press("Escape");
  await expect(compartment.dialog).toBeHidden();
  await expect(compartment.trigger).toBeFocused();

  await chooseIntensity(panel, "Compartment", ["Nucleus"]);
  await expectIntensityCount(panel, 48);
  await expect(measurementRow(panel, DNA_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.3750");
  await scroll.press("End");
  await expect(rows.last().getByTestId("measurement-well-A")).toContainText("0.7500");
  const nucleusBlocks = wells.length;
  await scroll.press("Home");
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(measurementRow(panel, DNA_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.3750");
  await nextPaint(page);
  expect(wells).toHaveLength(nucleusBlocks);

  await compartment.trigger.click();
  await compartment.dialog.getByRole("button", { name: "Select all", exact: true }).click();
  await expectIntensityCount(panel, 48);
  await compartment.dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expectIntensityCount(panel, 192);
  await chooseIntensity(panel, "Signal", ["DNA"]);
  await expectIntensityCount(panel, 64);
  await chooseIntensity(panel, "Compartment", ["Nucleus"]);
  await expectIntensityCount(panel, 16);
  await expect(rows.locator("td:nth-child(2)")).toHaveText(Array(16).fill("Nucleus"));
  await chooseIntensity(panel, "Compartment", ["Nucleus", "Cytoplasm"]);
  await expectIntensityCount(panel, 32);
  await expect(compartment.trigger).toHaveAccessibleDescription(/Nucleus.*Cytoplasm/i);
  await expect(rows.locator("td:nth-child(3)")).toHaveText(Array(32).fill("DNA"));
  await chooseIntensity(panel, "Compartment", ["Cell"]);
  await expectIntensityCount(panel, 16);
  await expect(rows.locator("td:nth-child(2)")).toHaveText(Array(16).fill("Cell"));
  await expect(rows.locator("td:nth-child(3)")).toHaveText(Array(16).fill("DNA"));

  await chooseIntensity(panel, "Compartment", ["Golgi"]);
  await chooseIntensity(panel, "Signal", ["Actin"]);
  await expectIntensityCount(panel, 16);
  const golgi = measurementRow(panel, GOLGI_ACTIN_COLUMN);
  await expect(golgi.locator("td:nth-child(2)")).toHaveText("Golgi");
  await expect(golgi.locator("td:nth-child(3)")).toHaveText("Actin");
  await expect(golgi.getByTestId("measurement-well-A")).toHaveText("0.7500");

  await page.getByRole("button", { name: "Hide controls" }).click();
  const search = featureSearch(panel);
  await search.find.press("Enter");
  await expect(search.input).toBeFocused();
  const beforeTyping = wells.length;
  await search.input.fill(GOLGI_ACTIN_COLUMN);
  await nextPaint(page);
  expect(wells).toHaveLength(beforeTyping);
  await search.input.press("Enter");
  await expectIntensityCount(panel, 1);
  await expect(golgi.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(search.find).toBeFocused();
  await expect(search.clear).toContainText(GOLGI_ACTIN_COLUMN);

  await search.find.press("Enter");
  await search.input.fill(DNA_COLUMN);
  await search.input.press("Home");
  await search.input.press("ArrowRight");
  await search.input.press("Escape");
  await expect(search.input).toBeHidden();
  await expect(search.find).toBeFocused();
  await expect(search.clear).toContainText(GOLGI_ACTIN_COLUMN);
  await expectIntensityCount(panel, 1);
  await search.find.press("Enter");
  await search.input.fill(DNA_COLUMN);
  await search.input.press("Enter");
  await expectIntensityCount(panel, 0);
  await expect(panel.getByRole("cell", { name: "No matching features", exact: true })).toBeVisible();
  await search.clear.press("Enter");
  await expect(search.clear).toHaveCount(0);
  await expect(search.find).toBeFocused();
  await expectIntensityCount(panel, 16);
  await expect(compartment.trigger).toHaveAccessibleDescription(/Golgi/i);
  await expect(signal.trigger).toHaveAccessibleDescription(/Actin/i);

  await chooseIntensity(panel, "Signal", []);
  await expectIntensityCount(panel, 0);
  await expect(signal.trigger).toBeVisible();
  await chooseIntensity(panel, "Signal", INTENSITY_CHOICES.Signal);
  await chooseIntensity(panel, "Compartment", INTENSITY_CHOICES.Compartment);
  await expectIntensityCount(panel, 192);
  await expect(page.getByTestId("displayed-time")).toHaveText("t 1 / 6");
  await page.getByRole("button", { name: "Show controls" }).click();
  expect(await pixelSignature(page, canvas)).toEqual(originalPixels);
  expect(geometry).toHaveLength(0);
  expect(wells.every((query) => blockIds(query).length <= 25)).toBe(true);
  await disconnect(page);
});

test("TIMED C1c caps desktop search and keeps filters and units usable at 720px and large zoom", async ({ page }) => {
  const geometry = measurementRequests(page, "inspect");
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await openTimedMeasurements(page);
  const scroll = panel.getByTestId("measurement-scroll");
  const search = featureSearch(panel);
  await expectIntensityCount(panel, 192);
  await expect(panel.getByRole("columnheader", { name: "Objects", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("columnheader", { name: "Feature", exact: true })).toHaveCSS("position", "sticky");

  await search.find.press("Enter");
  await expect(search.input).toBeFocused();
  const rootEm = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  const input = (await search.input.boundingBox())!;
  const apply = (await search.apply.boundingBox())!;
  const heading = (await panel.getByTestId("measurement-context").boundingBox())!;
  expect(input.width).toBeLessThanOrEqual(28 * rootEm + 1);
  expect(input.x - heading.x - heading.width).toBeGreaterThan(3 * rootEm);
  expect(apply.x - input.x - input.width).toBeGreaterThanOrEqual(-1);
  expect(apply.x - input.x - input.width).toBeLessThan(1.25 * rootEm);
  await search.input.press("Escape");
  await expect(search.input).toBeHidden();
  await expect(search.find).toBeFocused();

  await page.setViewportSize({ width: 720, height: 900 });
  await search.find.press("Enter");
  await expect(search.input).toBeFocused();
  const panelBounds = (await panel.boundingBox())!;
  for (const control of [search.input, search.apply]) {
    const bounds = (await control.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(panelBounds.x);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width + 1);
  }
  await search.input.pressSequentially(DISTANCE_COLUMN);
  await search.input.press("ControlOrMeta+a");
  expect(await search.input.evaluate((element: HTMLInputElement) => [element.selectionStart, element.selectionEnd]))
    .toEqual([0, DISTANCE_COLUMN.length]);
  await search.input.press("End");
  await search.input.press("Backspace");
  await search.input.pressSequentially(DISTANCE_COLUMN.at(-1)!);
  await expect(search.input).toHaveValue(DISTANCE_COLUMN);
  await search.input.press("Escape");
  await expect(search.input).toBeHidden();
  await expect(search.find).toBeFocused();

  await scroll.press("End");
  await expect.poll(() => scroll.evaluate((element) => (
    Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop)
  ))).toBeLessThan(2);
  const compartment = columnFilter(panel, "Compartment");
  const beforeOpen = await scroll.evaluate((element) => element.scrollTop);
  await compartment.trigger.press("Enter");
  const cancel = compartment.dialog.getByRole("button", { name: "Cancel", exact: true });
  await expect.poll(() => cancel.evaluate(isHitTarget)).toBe(true);
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(beforeOpen);
  await cancel.press("Escape");
  await expect(compartment.trigger).toBeFocused();

  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await compartment.trigger.scrollIntoViewIfNeeded();
  await compartment.trigger.press("Enter");
  await expect.poll(() => cancel.evaluate(isHitTarget)).toBe(true);
  await cancel.press("Escape");
  await expect(compartment.trigger).toBeFocused();

  await search.find.press("Enter");
  await expect(search.input).toBeFocused();
  await expect.poll(() => search.input.evaluate(isHitTarget)).toBe(true);
  await expect.poll(() => search.apply.evaluate(isHitTarget)).toBe(true);
  await search.input.fill(DISTANCE_COLUMN);
  await search.input.press("Enter");
  await expectIntensityCount(panel, 1);
  await expect(search.find).toBeFocused();

  const distance = measurementRow(panel, DISTANCE_COLUMN);
  const exportId = distance.locator("code");
  const description = descriptionButton(panel, DISTANCE_COLUMN);
  await expect(description).toHaveAccessibleName(`Description for ${DISTANCE_COLUMN}`);
  await expect(description.locator("strong")).toHaveText("Intensity centroid offset");
  await expect(exportId).toBeVisible();
  await expect(exportId).toHaveText(DISTANCE_COLUMN);
  expect(await exportId.evaluate((element) => {
    const rowHeader = element.closest("th")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const rectangles = [...range.getClientRects()];
    return getComputedStyle(element).userSelect !== "none" && rectangles.length > 0 &&
      rectangles.every((box) => box.left >= rowHeader.left - 1 && box.right <= rowHeader.right + 1);
  })).toBe(true);
  await description.focus();
  await description.press("Enter");
  await expect(description).toBeFocused();
  const distanceBody = measurementDetails(panel, DISTANCE_COLUMN);
  await expect(distanceBody).toBeVisible();
  await expect(distanceBody).not.toContainText(DISTANCE_COLUMN);
  await expect(description).toContainText("px");
  const distanceWell = distance.getByTestId("measurement-well-A");
  await expect(distanceWell).toHaveText("1.6173");
  await expect(distanceWell.locator("..")).toHaveAccessibleName("1.6173 px");
  await expect(scroll).toBeVisible();
  await expect(page.getByTestId("displayed-time")).toHaveText("t 1 / 6");
  expect(geometry).toHaveLength(0);

  await search.find.press("Enter");
  await search.input.fill(DNA_COLUMN);
  await search.input.press("Enter");
  const dna = measurementRow(panel, DNA_COLUMN);
  await expect(dna.locator("code")).toHaveText(DNA_COLUMN);
  const dnaDisclosure = descriptionButton(panel, DNA_COLUMN);
  const dnaDetails = measurementDetails(panel, DNA_COLUMN);
  await expect(dnaDisclosure).not.toContainText("scaled intensity");
  await expect(dna.getByTestId("measurement-well-A").locator("..")).toHaveAccessibleName("0.3750 scaled intensity");
  await expect(dnaDetails).toBeHidden();
  await dnaDisclosure.press("Enter");
  await expect(dnaDetails.getByText(NUCLEAR_DNA_DESCRIPTION, { exact: true })).toBeVisible();
  await expect(dnaDetails.getByTestId("measurement-count-A")).toHaveText("2 objects across sites");
  await expect(dnaDetails.locator("td")).toHaveAttribute("colspan", "5");
  await expect(dnaDisclosure).toBeFocused();

  await inspect(panel, "cell");
  const instruction = panel.getByText("Click a cell in the image.", { exact: true });
  const footer = panel.locator("details").last();
  await expect(footer.locator("summary")).toHaveText("Measurement details");
  await expect(footer).not.toHaveAttribute("open", "");
  if (await instruction.count()) {
    // A screen-reader instruction is allowed on activation, but it must not take up space.
    await expect(instruction).toHaveClass(/visually-hidden/);
  }
  await footer.locator("summary").press("Enter");
  await expect(footer.locator("dt")).toHaveText(["Frame", "Export", "Population", "Scale"]);
  await expect(footer.getByText(/outline shows|associated primary nucleus/i)).toHaveCount(0);
  await expect(footer).toContainText("65,535");
  await page.evaluate(() => { document.documentElement.style.removeProperty("zoom"); });
  await disconnect(page);
});

test("TIMED C1e applies unit-only filters from both headers without a numeric scan", async ({ page }) => {
  const wells = measurementRequests(page, "well-block");
  const objects = measurementRequests(page, "object-block");
  const geometry = measurementRequests(page, "inspect");
  const panel = await openTimedMeasurements(page);
  const rows = intensityRows(panel);
  const wellMenu = numericFilter(panel, "Well median");
  const objectMenu = numericFilter(panel, "Selected object");
  const unitSummary = panel.getByTestId("measurement-unit-filter");
  await expectIntensityCount(panel, 192);
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(unitSummary).toHaveCount(0);
  await expect(objectMenu.trigger).toBeDisabled();
  expect(wells).toHaveLength(1);
  const catalogue = await rows.locator("code").allTextContents();
  const integrated = catalogue.filter((id) => /_Intensity_Integrated(?:Edge)?_/.test(id));
  const distances = catalogue.filter((id) => id.includes("_Intensity_MassDisplacement_"));
  const scaled = catalogue.filter((id) => !integrated.includes(id) && !distances.includes(id));

  function expectLazyBatch(queries: URLSearchParams[], start: number, allowed: string[]) {
    const newQueries = queries.slice(start);
    expect(newQueries.length).toBeLessThanOrEqual(1);
    for (const query of newQueries) {
      const ids = blockIds(query);
      expect(ids.length).toBeLessThanOrEqual(25);
      expect(ids.every((id) => allowed.includes(id))).toBe(true);
    }
  }

  await wellMenu.trigger.press("Enter");
  await expect(wellMenu.unit).toHaveValue("all");
  await expect(wellMenu.unit.locator("option")).toHaveText([
    "All units (192)", "Scaled intensity (156)", "Integrated intensity × px² (24)", "Distance (px) (12)",
  ]);
  await expect(wellMenu.minimum).toHaveValue("");
  await expect(wellMenu.maximum).toHaveValue("");
  await expect(wellMenu.order.locator("option:checked")).toHaveText("Feature order");
  await wellMenu.unit.selectOption("integrated");
  expect(wells).toHaveLength(1);
  await wellMenu.apply.click();
  await expect(wellMenu.trigger).toBeFocused();
  await expectIntensityCount(panel, 24);
  await expect(rows.locator("code")).toHaveText(integrated);
  await expect(wellMenu.trigger).toHaveAttribute("data-active", "true");
  await expect(unitSummary).toHaveAccessibleName("Clear feature units");
  await expect(unitSummary).toContainText("Integrated intensity");
  await expect(measurementRow(panel, INTEGRATED_COLUMN).getByTestId("measurement-well-A")).toHaveText("161.7284");
  expectLazyBatch(wells, 1, integrated);

  const firstDistanceWell = wells.length;
  await applyNumericFilter(panel, "Well median", { unit: "distance" });
  await expectIntensityCount(panel, 12);
  await expect(rows.locator("code")).toHaveText(distances);
  await expect(unitSummary).toContainText("Distance");
  await expect(measurementRow(panel, DISTANCE_COLUMN).getByTestId("measurement-well-A")).toHaveText("1.6173");
  expectLazyBatch(wells, firstDistanceWell, distances);
  await unitSummary.press("Enter");
  await expectIntensityCount(panel, 192);
  await expect(unitSummary).toHaveCount(0);
  await expect(wellMenu.trigger).toHaveAttribute("data-active", "false");

  const cachedWells = wells.length;
  await applyNumericFilter(panel, "Well median", { unit: "scaled" });
  await expectIntensityCount(panel, 156);
  await expect(rows.locator("code")).toHaveText(scaled);
  await expect(unitSummary).toContainText("Scaled intensity");
  await nextPaint(page);
  expect(wells).toHaveLength(cachedWells);
  await clearNumericFilter(panel, "Well median");
  await expectIntensityCount(panel, 192);
  await expect(unitSummary).toHaveCount(0);
  expect(objects).toHaveLength(0);
  expect(geometry).toHaveLength(0);

  await inspect(panel, "cell");
  await clickField(page.locator(".canvas-frame canvas").first(), 84, 56);
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-object")).toHaveText("0.5000");
  const firstIntegratedObject = objects.length;
  await applyNumericFilter(panel, "Selected object", { unit: "integrated" });
  await expectIntensityCount(panel, 24);
  await expect(rows.locator("code")).toHaveText(integrated);
  await expect(objectMenu.trigger).toHaveAttribute("data-active", "true");
  await expect(unitSummary).toHaveCount(1);
  await expect(measurementRow(panel, INTEGRATED_COLUMN).getByTestId("measurement-object")).toHaveText("123.4568");
  expectLazyBatch(objects, firstIntegratedObject, integrated);

  const firstDistanceObject = objects.length;
  await applyNumericFilter(panel, "Selected object", { unit: "distance" });
  await expectIntensityCount(panel, 12);
  await expect(rows.locator("code")).toHaveText(distances);
  await expect(measurementRow(panel, DISTANCE_COLUMN).getByTestId("measurement-object")).toHaveText("1.2346");
  expectLazyBatch(objects, firstDistanceObject, distances);
  expect(wells).toHaveLength(cachedWells);
  expect(geometry).toHaveLength(1);

  await step(page, "ArrowRight", 1);
  await expectIntensityCount(panel, 12);
  await expect(unitSummary).toContainText("Distance");
  await expect(objectMenu.trigger).toBeDisabled();
  await expect(panel.getByTestId("measurement-inspection")).toHaveCount(0);
  await chooseIntensity(panel, "Compartment", ["Cell", "Cytoplasm"]);
  await chooseIntensity(panel, "Signal", ["Actin"]);
  await expectIntensityCount(panel, 2);
  await wellMenu.trigger.press("Enter");
  await expect(wellMenu.unit).toHaveValue("distance");
  await expect(wellMenu.unit.locator("option")).toHaveText([
    "All units (32)", "Scaled intensity (26)", "Integrated intensity × px² (4)", "Distance (px) (2)",
  ]);
  await wellMenu.cancel.press("Escape");
  await applyFeatureSearch(panel, "_Intensity_Mean_Actin");
  await expectIntensityCount(panel, 0);
  await expect(unitSummary).toContainText("Distance");
  await unitSummary.press("Enter");
  await expectIntensityCount(panel, 2);
  await expect(rows.locator("code")).toHaveText([ACTIN_COLUMN, CYTO_COLUMN]);
  await expect(unitSummary).toHaveCount(0);
  expect(geometry).toHaveLength(1);
  await disconnect(page);
});

test("TIMED C1d applies exact inclusive ranges and clears selection-scoped filters", async ({ page }) => {
  const geometry = measurementRequests(page, "inspect");
  const wells = measurementRequests(page, "well-block");
  const objects = measurementRequests(page, "object-block");
  const cellWell = 0.2997818691166079;
  const cytoWell = 0.3000275886840769;
  for (const [product, values] of [
    ["well-block", { [ACTIN_COLUMN]: cellWell, [CYTO_COLUMN]: cytoWell }],
    ["object-block", { [ACTIN_COLUMN]: 0.36429459969866335, [CYTO_COLUMN]: 0.3743262529873131 }],
  ] as const) {
    await page.route(`**/measurements/${product}?**`, async (route) => {
      if (new URL(route.request().url()).searchParams.get("t") !== "0") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const data = await response.json();
      for (const [id, value] of Object.entries(values)) {
        if (id in data.values) data.values[id] = { ...data.values[id], status: "measured", value };
      }
      await route.fulfill({ response, json: data });
    });
  }

  const panel = await openTimedMeasurements(page);
  const frame = page.locator(".canvas-frame").first();
  const canvas = frame.locator("canvas").first();
  const wellFilter = numericFilter(panel, "Well median");
  const objectFilter = numericFilter(panel, "Selected object");
  const well = (id: string) => measurementRow(panel, id).getByTestId("measurement-well-A");
  const selected = (id: string) => measurementRow(panel, id).getByTestId("measurement-object");
  await chooseIntensity(panel, "Compartment", ["Cell", "Cytoplasm"]);
  await chooseIntensity(panel, "Signal", ["Actin"]);
  await applyFeatureSearch(panel, "_Intensity_Mean_Actin");
  await expectIntensityCount(panel, 2);
  await expect(well(ACTIN_COLUMN)).toHaveText("0.2998");
  await expect(well(CYTO_COLUMN)).toHaveText("0.3000");
  await expect(objectFilter.trigger).toBeDisabled();
  await expect(objectFilter.trigger).toHaveAccessibleDescription(/pick|select/i);
  await expect(wellFilter.trigger).toBeEnabled();

  const cachedWells = wells.length;
  await wellFilter.trigger.press("Space");
  await expect(wellFilter.dialog).toContainText(/scaled intensity/i);
  await expect(wellFilter.unit).toHaveCount(0);
  await expect(wellFilter.range).toHaveJSProperty("open", false);
  await wellFilter.range.locator("summary").press("Enter");
  await wellFilter.maximum.fill(String(cellWell));
  await wellFilter.maximum.press("Enter");
  await expect(wellFilter.dialog).toBeHidden();
  await expect(wellFilter.trigger).toBeFocused();
  await expectIntensityCount(panel, 1);
  await expect(well(ACTIN_COLUMN)).toHaveText("0.2998");
  await clearNumericFilter(panel, "Well median");
  await expectIntensityCount(panel, 2);
  expect(wells).toHaveLength(cachedWells);
  expect(geometry).toHaveLength(0);

  await inspect(panel, "cell");
  await clickField(canvas, 84, 56);
  await expect(selected(ACTIN_COLUMN)).toHaveText("0.3643");
  await expect(selected(CYTO_COLUMN)).toHaveText("0.3743");
  const cachedObjects = objects.length;
  await objectFilter.trigger.press("Enter");
  await openValueRange(objectFilter.range);
  await objectFilter.minimum.fill("Infinity");
  await objectFilter.apply.click();
  await expect(objectFilter.dialog).toContainText(/finite|valid number/i);
  await objectFilter.minimum.fill("0.38");
  await objectFilter.maximum.fill("0.37");
  await objectFilter.range.locator("summary").press("Enter");
  await expect(objectFilter.range).toHaveJSProperty("open", false);
  await objectFilter.apply.click();
  await expect(objectFilter.range).toHaveJSProperty("open", true);
  await expect(objectFilter.dialog.getByRole("alert")).toBeVisible();
  await expect(objectFilter.dialog).toContainText(/minimum.*maximum/i);
  await objectFilter.cancel.press("Escape");
  await expect(objectFilter.trigger).toBeFocused();
  await expectIntensityCount(panel, 2);
  expect(objects).toHaveLength(cachedObjects);

  await applyNumericFilter(panel, "Selected object", { minimum: "0.3700", order: "Highest first" });
  await expectIntensityCount(panel, 1);
  await expect(selected(CYTO_COLUMN)).toHaveText("0.3743");
  await expect(objectFilter.trigger).toHaveAccessibleDescription(/0\.37/);
  await applyNumericFilter(panel, "Well median", { minimum: "0.3000", maximum: String(cytoWell), order: "Lowest first" });
  await expectIntensityCount(panel, 1);
  await expect(well(CYTO_COLUMN)).toHaveText("0.3000");
  await objectFilter.trigger.click();
  await expect(objectFilter.order.locator("option:checked")).toHaveText("Feature order");
  await expect(objectFilter.minimum).toHaveValue("0.37");
  await objectFilter.cancel.click();
  await applyNumericFilter(panel, "Selected object", { minimum: "0.3800" });
  await expectIntensityCount(panel, 0);
  await expect(wellFilter.trigger).toBeVisible();
  await clearNumericFilter(panel, "Selected object");
  await expectIntensityCount(panel, 1);
  await expect(selected(CYTO_COLUMN)).toHaveText("0.3743");
  await clearNumericFilter(panel, "Well median");
  await expectIntensityCount(panel, 2);
  expect(wells).toHaveLength(cachedWells);
  expect(objects).toHaveLength(cachedObjects);
  expect(geometry).toHaveLength(1);
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  await applyNumericFilter(panel, "Well median", { minimum: "0.3000" });
  await applyNumericFilter(panel, "Selected object", { minimum: "0.3700" });
  await expectIntensityCount(panel, 1);
  await step(page, "ArrowRight", 1);
  await expectIntensityCount(panel, 2);
  await expect(wellFilter.trigger).toHaveAccessibleDescription(/0\.3/);
  await expect(objectFilter.trigger).toBeDisabled();
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(selected(ACTIN_COLUMN)).toHaveText("—");
  expect(geometry).toHaveLength(1);
  await clearNumericFilter(panel, "Well median");

  await chooseIntensity(panel, "Compartment", ["Nucleus"]);
  await chooseIntensity(panel, "Signal", ["DNA"]);
  await applyFeatureSearch(panel, DNA_COLUMN);
  await expectIntensityCount(panel, 1);
  await clickField(canvas, 124, 56);
  await expect(selected(DNA_COLUMN)).toHaveText("0.0000");
  await applyNumericFilter(panel, "Selected object", { minimum: "-0.1", maximum: "0" });
  await expectIntensityCount(panel, 1);
  await expect(selected(DNA_COLUMN)).toHaveText("0.0000");
  await step(page, "ArrowRight", 2);
  await expectIntensityCount(panel, 1);
  await expect(objectFilter.trigger).toBeDisabled();
  await clickField(canvas, 144, 440);
  await expect(selected(DNA_COLUMN)).toHaveText("No primary nucleus");
  await applyNumericFilter(panel, "Selected object", { minimum: "0", maximum: "0" });
  await expectIntensityCount(panel, 0);
  await clearNumericFilter(panel, "Selected object");
  await expectIntensityCount(panel, 1);
  await expect(selected(DNA_COLUMN)).toHaveText("No primary nucleus");
  expect(geometry).toHaveLength(3);
  expect([...wells, ...objects].every((query) => blockIds(query).length <= 25)).toBe(true);
  await disconnect(page);
});

test("TIMED C1d ranks unscrolled candidates only after every required block succeeds", async ({ page, browserErrors }) => {
  browserErrors.allow(/server responded with a status of 503/, "One required numeric well block fails before retry");
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  const firstTie = "Golgi_Intensity_StdEdge_DNA";
  const secondTie = "Golgi_Intensity_StdEdge_Golgi";
  const roundedLower = "Cell_Intensity_StdEdge_Actin";
  const finishedFeatures: string[] = [];
  let blocked = false;
  let concurrent = 0;
  let peakConcurrent = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/measurements/well-block?**", async (route) => {
    const features = blockIds(new URL(route.request().url()).searchParams);
    concurrent += 1;
    peakConcurrent = Math.max(peakConcurrent, concurrent);
    try {
      if (!blocked && features.includes(secondTie)) {
        blocked = true;
        await held;
        await route.fulfill({ status: 503, json: { detail: "Numeric block temporarily unavailable" } });
        return;
      }
      const response = await route.fetch();
      const data = await response.json();
      for (const id of features) {
        if (id === DNA_COLUMN) data.values[id] = { status: "no_contributors", value: null, n: 0 };
        else if ([firstTie, secondTie, roundedLower].includes(id)) {
          data.values[id] = { status: "measured", value: id === roundedLower ? 0.950018 : 0.950049, n: 2 };
        }
      }
      await route.fulfill({ response, json: data });
      finishedFeatures.push(...features);
    } finally {
      concurrent -= 1;
    }
  });

  const panel = await openTimedMeasurements(page);
  const rows = intensityRows(panel);
  const scroll = panel.getByTestId("measurement-scroll");
  const well = (id: string) => measurementRow(panel, id).getByTestId("measurement-well-A");
  const menu = numericFilter(panel, "Well median");
  await expectIntensityCount(panel, 192);
  await expect(well(ACTIN_COLUMN)).toHaveText("0.7500");
  await expect(well(DNA_COLUMN)).toHaveText("No contributors");
  const dnaDisclosure = descriptionButton(panel, DNA_COLUMN);
  await dnaDisclosure.press("Enter");
  await expect(measurementDetails(panel, DNA_COLUMN).getByTestId("measurement-count-A")).toContainText(/no contributing objects/i);
  await dnaDisclosure.press("Enter");
  expect(wells).toHaveLength(1);
  expect(blockIds(wells[0])).not.toContain(firstTie);
  const unfilteredOrder = await rows.locator("code").allTextContents();
  expect(unfilteredOrder.indexOf(firstTie)).toBeGreaterThan(24);
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(0);

  await menu.trigger.press("Enter");
  await expect(menu.unit).toHaveValue("all");
  await menu.order.selectOption({ label: "Highest first" });
  await expect(menu.unit).toHaveValue("scaled");
  await expect(menu.apply).toBeEnabled();
  expect(wells).toHaveLength(1);
  await menu.apply.click();
  try {
    await expect.poll(() => blocked).toBe(true);
    await expect(panel.getByText("Computing numeric results…", { exact: true })).toBeVisible();
    await expect(panel.getByTestId("measurement-context")).not.toHaveText("156 of 192 features");
  } finally {
    release();
  }
  await expect(panel.getByText("Numeric results could not be loaded. Showing raw readings.", { exact: true })).toBeVisible();
  await expect(panel.getByTestId("measurement-context")).not.toHaveText("156 of 192 features");
  await panel.getByRole("button", { name: "Retry measurements", exact: true }).click();

  await expectIntensityCount(panel, 156);
  await expect(rows.first().locator("code")).toHaveText(firstTie);
  await expect(rows.nth(1).locator("code")).toHaveText(secondTie);
  await expect(rows.nth(2).locator("code")).toHaveText(roundedLower);
  await expect(rows.last().locator("code")).toHaveText(DNA_COLUMN);
  await expect(well(firstTie)).toHaveText("0.9500");
  await expect(well(roundedLower)).toHaveText("0.9500");
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(0);
  expect(new Set(finishedFeatures).size).toBe(156);
  expect(wells.every((query) => blockIds(query).length <= 25)).toBe(true);
  expect(peakConcurrent).toBeLessThanOrEqual(4);
  const cachedWells = wells.length;

  await applyNumericFilter(panel, "Well median", { minimum: "0.95002" });
  await expectIntensityCount(panel, 2);
  await expect(rows.locator("code")).toHaveText([firstTie, secondTie]);
  await clearNumericFilter(panel, "Well median");
  await expectIntensityCount(panel, 192);
  await applyNumericFilter(panel, "Well median", { unit: "scaled", order: "Highest first" });
  await expectIntensityCount(panel, 156);
  expect(wells).toHaveLength(cachedWells);
  expect(geometry).toHaveLength(0);

  await applyNumericFilter(panel, "Well median", { unit: "integrated", order: "Highest first" });
  await expectIntensityCount(panel, 24);
  await expect(rows.first().getByRole("button", { name: /^Description for / })).toContainText("scaled intensity × px²");
  await inspect(panel, "cell");
  await clickField(page.locator(".canvas-frame canvas").first(), 84, 56);
  await expect(panel.getByTestId("measurement-inspection")).toHaveText("Cell 1 · Nucleus 1");
  const objectMenu = numericFilter(panel, "Selected object");
  await objectMenu.trigger.click();
  await expect(objectMenu.unit).toBeDisabled();
  await expect(objectMenu.unit).toHaveValue("integrated");
  await expect(objectMenu.dialog).toContainText(/clear well median/i);
  await objectMenu.cancel.press("Escape");
  await clearNumericFilter(panel, "Well median");
  await expectIntensityCount(panel, 192);
  expect(geometry).toHaveLength(1);
  await disconnect(page);
});

test("TIMED C1c keeps the cell outline and clears both assignments on toggle, frame or stale reply", async ({ page }) => {
  const geometry = measurementRequests(page, "inspect");
  const objects = measurementRequests(page, "object-block");
  const panel = await openTimedMeasurements(page);
  const frame = page.locator(".canvas-frame").first();
  const canvas = frame.locator("canvas").first();
  const selected = (id: string) => measurementRow(panel, id).getByTestId("measurement-object");
  const well = (id: string) => measurementRow(panel, id).getByTestId("measurement-well-A");
  const selection = panel.getByTestId("measurement-inspection");
  const cellMode = panel.getByRole("button", { name: "Inspect cell", exact: true });
  await expect(well(ACTIN_COLUMN)).toContainText("0.7500");
  await expect(cellMode).toHaveCount(1);
  await expect(panel.getByRole("button", { name: "Inspect nucleus", exact: true })).toHaveCount(0);
  await inspect(panel, "cell");
  const cellPick = page.waitForResponse((item) => new URL(item.url()).pathname.endsWith("/measurements/inspect"));
  await clickField(canvas, 84, 56);
  const cell = await (await cellPick).json();
  expect(cell).toMatchObject({ label: 1, primary_nucleus_label: 1 });
  expect(geometry[0].get("target")).toBe("cell");
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");
  await expect(selection).toHaveAccessibleName(/assigned primary nucleus 1/i);
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await expect(selected(ACTIN_COLUMN)).toHaveText("0.5000");
  await expect(selected(CYTO_COLUMN)).toHaveText("0.4000");
  await expect(selected(GOLGI_COLUMN)).toHaveText("0.2000");
  await expect(panel.getByText("Cell 1 · Nucleus 1", { exact: true })).toHaveCount(1);
  await expect(selected(DNA_COLUMN)).toHaveText("0.2500");
  expect(objects).toHaveLength(1);
  expect(blockIds(objects[0])).toEqual(expect.arrayContaining([ACTIN_COLUMN, DNA_COLUMN]));

  for (const [id, display, exact] of [
    [INTEGRATED_COLUMN, "123.4568", 123.45678],
    [DISTANCE_COLUMN, "1.2346", 1.23456],
  ] as const) {
    const response = page.waitForResponse((item) => {
      const url = new URL(item.url());
      return url.pathname.endsWith("/measurements/object-block") && blockIds(url.searchParams).includes(id);
    });
    await measurementRow(panel, id).scrollIntoViewIfNeeded();
    await expect(selected(id)).toContainText(display);
    expect((await (await response).json()).values[id]).toEqual({ value: exact, status: "measured" });
  }
  expect(geometry).toHaveLength(1);
  expect(objects.length).toBeGreaterThan(1);
  expect(objects.every((query) => blockIds(query).length <= 25)).toBe(true);
  expect(objects.every((query) => !query.has("x") && !query.has("y"))).toBe(true);
  await expect(selected(INTEGRATED_COLUMN)).toHaveText("123.4568");
  await expect(selected(INTEGRATED_COLUMN).locator("..")).toHaveAccessibleName("123.4568 scaled intensity × px²");
  await expect(selected(DISTANCE_COLUMN)).toHaveText("1.2346");
  await expect(selected(DISTANCE_COLUMN).locator("..")).toHaveAccessibleName("1.2346 px");

  await chooseIntensity(panel, "Compartment", ["Cytoplasm"]);
  await chooseIntensity(panel, "Signal", ["Actin"]);
  await expectIntensityCount(panel, 16);
  await expect(selected(CYTO_COLUMN)).toHaveText("0.4000");
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  await chooseIntensity(panel, "Compartment", ["Nucleus"]);
  await chooseIntensity(panel, "Signal", ["DNA"]);
  await expectIntensityCount(panel, 16);
  await expect(well(DNA_COLUMN)).toHaveText("0.3750");
  await expect(selected(DNA_COLUMN)).toHaveText("0.2500");
  await expect(cellMode).toHaveAttribute("aria-pressed", "true");
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  expect(geometry).toHaveLength(1);

  const currentObjectRequests = objects.length;
  await cellMode.press("Enter");
  await expect(cellMode).toHaveAttribute("aria-pressed", "false");
  await expect(selection).toHaveCount(0);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(selected(DNA_COLUMN)).toHaveText("—");
  await expect(well(DNA_COLUMN)).toHaveText("0.3750");
  await expectIntensityCount(panel, 16);
  await clickField(canvas, 256, 256);
  expect(geometry).toHaveLength(1);
  expect(objects).toHaveLength(currentObjectRequests);

  await inspect(panel, "cell");
  const delayedPick = await holdResponse(page, "**/measurements/inspect?**", 0);
  try {
    await clickField(canvas, 84, 56);
    await delayedPick.seen();
    await cellMode.press("Enter");
    await expect(selection).toHaveCount(0);
  } finally {
    delayedPick.release();
  }
  await delayedPick.finished();
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(selected(DNA_COLUMN)).toHaveText("—");
  expect(objects).toHaveLength(currentObjectRequests);

  await inspect(panel, "cell");
  const overlapPick = page.waitForResponse((item) => new URL(item.url()).pathname.endsWith("/measurements/inspect"));
  // Nucleus label 1 crosses into cell label 2 here. Cell inspection must follow the cell mask.
  await clickField(canvas, 64, 130);
  const overlap = await (await overlapPick).json();
  expect(overlap).toMatchObject({ label: 2, status: "unmatched" });
  expect(geometry.at(-1)?.get("target")).toBe("cell");
  await expect(selection).toHaveText("Cell 2 · No published object match");
  await expect(frame).toHaveAttribute("data-measurement-outline", "2");

  await step(page, "ArrowRight", 1);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(selection).toHaveCount(0);
  await expectIntensityCount(panel, 16);
  await expect(columnFilter(panel, "Compartment").trigger).toHaveAccessibleDescription(/Nucleus/i);
  await expect(columnFilter(panel, "Signal").trigger).toHaveAccessibleDescription(/DNA/i);
  await expect(well(DNA_COLUMN)).toContainText("0.2500");
  await clickField(canvas, 124, 56);
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");
  await expect(selected(DNA_COLUMN)).toHaveText("0.0000");
  await chooseIntensity(panel, "Compartment", ["Nucleus", "Cell"]);
  await chooseIntensity(panel, "Signal", ["DNA", "Actin"]);
  await expect(well(ACTIN_COLUMN)).toHaveText("0.5000");
  const delayed = await holdResponse(page, "**/measurements/object-block?**", 1);
  try {
    await clickField(canvas, 124, 56);
    await delayed.seen();
    await step(page, "ArrowRight", 2);
    await expect(frame).not.toHaveAttribute("data-measurement-outline");
    await expect(well(ACTIN_COLUMN)).toContainText("0.2500");
  } finally {
    delayed.release();
  }
  await delayed.finished();
  await expect(selected(ACTIN_COLUMN)).not.toContainText("0.7500");
  await expectIntensityCount(panel, 64);
  await expect(selection).toHaveCount(0);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(selected(DNA_COLUMN)).toHaveText("—");
  await clickField(canvas, 144, 152);
  await expect(selected(ACTIN_COLUMN)).toContainText("0.2500");
  await expect(selected(DNA_COLUMN)).toHaveText("Ambiguous");
  await expect(selection).toHaveText("Cell 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  await clickField(canvas, 144, 56);
  await expect(selection).toHaveText("Cell 2 · Nucleus 2");
  await expect(selected(DNA_COLUMN)).toHaveText("No value");

  await clickField(canvas, 144, 440);
  await expect(selection).toHaveText("Cell 5 · No primary nucleus");
  await expect(selected(DNA_COLUMN)).toHaveText("No primary nucleus");
  await expect(selected(ACTIN_COLUMN)).toHaveText("0.2500");
  await expect(frame).toHaveAttribute("data-measurement-outline", "5");
  const noPrimaryGeometry = geometry.length;
  await chooseIntensity(panel, "Compartment", ["Cell"]);
  await expect(selected(ACTIN_COLUMN)).toHaveText("0.2500");
  await expect(selection).toHaveText("Cell 5 · No primary nucleus");
  expect(geometry).toHaveLength(noPrimaryGeometry);

  await step(page, "ArrowLeft", 1);
  await expect(selection).toHaveCount(0);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(selected(ACTIN_COLUMN)).toHaveText("—");
  await expectIntensityCount(panel, 32);
  await disconnect(page);
});

test("TIMED Intensity shares a same-well block and scopes the object to its pane", async ({ page }) => {
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  const objects = measurementRequests(page, "object-block");
  const panel = await openIntensityComparison(page);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const dna = measurementRow(panel, DNA_COLUMN);
  const selectedDna = dna.getByTestId("measurement-object");
  const actinDetails = measurementDetails(panel, ACTIN_COLUMN);
  const actinDisclosure = descriptionButton(panel, ACTIN_COLUMN);
  await expect(panel.getByRole("columnheader", { name: /^Objects/ })).toHaveCount(0);
  for (const letter of ["A", "B"]) {
    await expect(actin.getByTestId(`measurement-well-${letter}`)).toContainText("0.7500");
    await expect(actinDetails.getByTestId(`measurement-count-${letter}`)).toBeHidden();
  }
  await actinDisclosure.press("Enter");
  for (const letter of ["A", "B"]) {
    await expect(actinDetails.getByTestId(`measurement-count-${letter}`)).toHaveText("2 objects across sites");
    await expect(actinDetails.getByText(`Well median (${letter})`, { exact: true })).toBeVisible();
  }
  await actinDisclosure.press("Enter");
  expect(wells).toHaveLength(1);
  await chooseIntensity(panel, "Compartment", ["Nucleus", "Cell"]);
  await chooseIntensity(panel, "Signal", ["DNA", "Actin"]);
  await expectIntensityCount(panel, 64);
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  await inspect(panel, "cell");
  await clickField(frames.nth(1).locator("canvas").first(), 88, 56);
  const selected = actin.getByTestId("measurement-object");
  const selection = panel.getByTestId("measurement-inspection");
  await expect(selected).toHaveText("1.0000");
  await expect(selectedDna).toHaveText("0.5000");
  await expect(selection).toHaveText("Pane B · Cell 1 · Nucleus 1");
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expect(frames.nth(1)).toHaveAttribute("data-measurement-outline", "1");

  const paneA = panel.getByRole("group", { name: "Inspection source" }).getByRole("button", { name: /^Pane A/ });
  await paneA.click();
  await expect(paneA).toHaveAttribute("aria-pressed", "true");
  await expect(selection).toHaveCount(0);
  await expect(frames.nth(1)).not.toHaveAttribute("data-measurement-outline");
  await expect(selected).toHaveText("—");
  await expect(selectedDna).toHaveText("—");
  await expectIntensityCount(panel, 64);
  await clickField(frames.nth(0).locator("canvas").first(), 84, 56);
  await expect(selected).toHaveText("0.5000");
  await expect(selectedDna).toHaveText("0.2500");
  await expect(selection).toHaveText("Pane A · Cell 1 · Nucleus 1");
  await expect(frames.nth(0)).toHaveAttribute("data-measurement-outline", "1");
  await expect(frames.nth(1)).not.toHaveAttribute("data-measurement-outline");
  expect(geometry.map((query) => query.get("site"))).toEqual(["2", "1"]);
  expect(objects.map((query) => query.get("site"))).toEqual(["2", "1"]);

  await step(page, "ArrowRight", 1, true);
  await expectIntensityCount(panel, 64);
  await expect(selection).toHaveCount(0);
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.5000");
  await expect(actin.getByTestId("measurement-well-B")).toHaveText("0.5000");
  expect(wells.filter((query) => query.get("t") === "1")).toHaveLength(1);
  await disconnect(page);
});

test("TIMED C1d orders comparison rows by the active pane and fits the narrow details grid", async ({ page }) => {
  const geometry = measurementRequests(page, "inspect");
  const wells = measurementRequests(page, "well-block");
  await page.setViewportSize({ width: 1440, height: 900 });
  // Both panes use B01. Distinct profile identities make cross-pane order mistakes visible.
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const site = new URL(route.request().url()).searchParams.get("site");
    await route.fulfill({ response, json: { ...data, well_scope: `site-profile-${site}` } });
  });
  await page.route("**/measurements/well-block?**", async (route) => {
    const url = new URL(route.request().url());
    const siteOne = url.searchParams.get("site") === "1";
    // The two synthetic profile identities above are local to this test.
    url.searchParams.delete("well_scope");
    const response = await route.fetch({ url: url.href });
    const data = await response.json();
    for (const [id, value] of [[ACTIN_COLUMN, siteOne ? 0.8 : 0.2], [CYTO_COLUMN, siteOne ? 0.2 : 0.9]] as const) {
      if (id in data.values) data.values[id] = { status: "measured", value, n: 2 };
    }
    await route.fulfill({ response, json: data });
  });
  const panel = await openIntensityComparison(page);
  const rows = intensityRows(panel);
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  const wellFilter = numericFilter(panel, "Well median");
  const objectFilter = numericFilter(panel, "Selected object");
  const panes = panel.getByRole("group", { name: "Inspection source" });
  const selection = panel.getByTestId("measurement-inspection");
  await chooseIntensity(panel, "Compartment", ["Cell", "Cytoplasm"]);
  await chooseIntensity(panel, "Signal", ["Actin"]);
  await applyFeatureSearch(panel, "_Intensity_Mean_Actin");
  await expectIntensityCount(panel, 2);
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.8000");
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-B")).toHaveText("0.2000");
  await expect(wellFilter.trigger).toHaveCount(1);
  await applyNumericFilter(panel, "Well median", { order: "Highest first" });
  await expect(rows.locator("code")).toHaveText([ACTIN_COLUMN, CYTO_COLUMN]);
  await inspect(panel, "cell");
  await clickField(frames.nth(0).locator("canvas").first(), 84, 56);
  await expect(selection).toHaveText("Pane A · Cell 1 · Nucleus 1");
  await applyNumericFilter(panel, "Selected object", {
    measure: "Difference from well", maximum: "-0.25", order: "Feature order",
  });
  await expectIntensityCount(panel, 1);
  await expect(rows.locator("code")).toHaveText([ACTIN_COLUMN]);
  await expect(rows.first().getByTestId("measurement-object-difference")).toHaveText("−0.3000 vs well");
  await expect(panel.getByTestId("measurement-active-comparison"))
    .toHaveText("Difference from well · Scaled intensity · Pane A");
  expect(geometry).toHaveLength(1);

  await panes.getByRole("button", { name: "Pane B", exact: true }).click();
  await expect(selection).toHaveCount(0);
  await expect(panel.getByTestId("measurement-active-comparison")).toHaveCount(0);
  await expect(objectFilter.trigger).toBeDisabled();
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expectIntensityCount(panel, 2);
  await expect(rows.locator("code")).toHaveText([CYTO_COLUMN, ACTIN_COLUMN]);
  await wellFilter.trigger.click();
  await expect(wellFilter.dialog).toContainText(/Pane B/i);
  await expect(wellFilter.order.locator("option:checked")).toHaveText("Highest first");
  await wellFilter.cancel.press("Escape");
  await expect(wellFilter.trigger).toBeFocused();
  await clickField(frames.nth(1).locator("canvas").first(), 88, 56);
  await expect(selection).toHaveText("Pane B · Cell 1 · Nucleus 1");
  await applyNumericFilter(panel, "Selected object", {
    measure: "Difference from well", minimum: "0.81", order: "Feature order",
  });
  await expectIntensityCount(panel, 0);
  await clickField(frames.nth(1).locator("canvas").first(), 92, 60);
  await expect(selection).toHaveText("Pane B · Cell 1 · Nucleus 1");
  await expect(panel.getByTestId("measurement-active-comparison")).toHaveCount(0);
  await expectIntensityCount(panel, 2);
  await expect(rows.locator("code")).toHaveText([CYTO_COLUMN, ACTIN_COLUMN]);
  expect(geometry.map((query) => query.get("site"))).toEqual(["1", "2", "2"]);
  expect(wells.every((query) => blockIds(query).length <= 25)).toBe(true);

  const footer = panel.locator("details").filter({ hasText: "Measurement details" });
  await footer.locator("summary").click();
  await expect(footer.locator("dt")).toHaveText(["Frame", "Export", "Population", "Scale"]);
  const cards = footer.locator("dl > div");
  const grid = () => cards.evaluateAll((elements) => {
    const boxes = elements.map((element) => element.getBoundingClientRect());
    return [[...new Set(boxes.map(({ x }) => Math.round(x)))].length, [...new Set(boxes.map(({ y }) => Math.round(y)))].length];
  });
  await expect.poll(grid).toEqual([4, 1]);
  await page.setViewportSize({ width: 720, height: 900 });
  await expect.poll(grid).toEqual([2, 2]);
  const bounds = (await panel.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(721);
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await wellFilter.trigger.scrollIntoViewIfNeeded();
  await wellFilter.trigger.press("Enter");
  await expect.poll(() => wellFilter.cancel.evaluate(isHitTarget)).toBe(true);
  await wellFilter.cancel.press("Escape");
  await expect(wellFilter.dialog).toBeHidden();
  await expect(wellFilter.trigger).toBeFocused();
  await page.evaluate(() => { document.documentElement.style.removeProperty("zoom"); });
  await disconnect(page);
});

for (const paneCount of [2, 4]) {
  test(`TIMED keeps median headings readable in a ${paneCount}-pane comparison`, async ({ page }) => {
    await mockDmsoCoverage(page, () => ({ scope: DMSO_FULL_SCOPE }));
    await page.route(isDmsoBlock, (route) => route.fulfill({
      json: dmsoBlock(new URL(route.request().url()).searchParams, {}, dmsoCenter(0.5, 14)),
    }));
    const fields = ["B01_s2.zarr", "A01_s1.zarr", "A02_s1.zarr"].slice(0, paneCount - 1);
    const panel = await openIntensityComparison(page, fields);
    const headers = panel.getByRole("columnheader", { name: /^(Well|DMSO) median/ });
    await expect(headers).toHaveCount(paneCount * 2);
    for (const width of [1440, 1200, 720]) {
      await page.setViewportSize({ width, height: 900 });
      for (const active of ["A", paneCount === 2 ? "B" : "D"]) {
        await panel.getByRole("button", { name: `Pane ${active}`, exact: true }).click();
        const activeHeader = panel.getByRole("columnheader", { name: `DMSO median (${active})`, exact: true });
        const trigger = activeHeader.getByRole("button", { name: "Filter DMSO median" });
        await expect(trigger).toBeVisible();
        const wrapped = await headers.evaluateAll((cells) => cells.flatMap((cell) => {
          const label = cell.querySelector(".intensity-column-heading > span") ?? cell;
          const text = label.firstChild!;
          const range = document.createRange();
          range.selectNodeContents(text);
          range.setStart(text, text.textContent!.indexOf("median"));
          return range.getClientRects().length > 1 ? [text.textContent] : [];
        }));
        expect(wrapped, `Stranded pane letters at ${width}px, pane ${active} active`).toEqual([]);
        if (paneCount === 2 && width === 1440) {
          const scroll = panel.getByTestId("measurement-scroll");
          expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
          await trigger.press("Enter");
          const dialog = activeHeader.getByRole("dialog");
          await expect(dialog).toContainText(`Pane ${active}`);
          await dialog.press("Escape");
          await expect(trigger).toBeFocused();
        }
      }
    }
    await disconnect(page);
  });
}

test("TIMED C1f shares a treated reference across wells and rejects an old-hour reply", async ({ page }) => {
  const references = measurementRequests(page, "well-block", "dmso");
  const geometry = measurementRequests(page, "inspect");
  await mockDmsoCoverage(page, (query) => query.get("well") === "B01"
    ? { scope: DMSO_EXCLUDED_SCOPE, exclusion: "B01" }
    : { scope: DMSO_FULL_SCOPE, wellScope: `synthetic-median-${query.get("well")}` });
  await page.route((url) => (
    url.pathname.endsWith("/measurements/well-block") && !isDmsoBlock(url) && url.searchParams.get("well") !== "B01"
  ), async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const value = query.get("well") === "A01" ? 0.61 : 0.67;
    await route.fulfill({ json: { values: Object.fromEntries(blockIds(query).map((id) => [id, {
      status: "measured", value, n: 7,
    }])) } });
  });

  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let staleSeen = false;
  let staleSettled = false;
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const isControl = query.get("well") === "B01";
    const firstFrame = query.get("t") === "0";
    const center = isControl ? (firstFrame ? 0.31 : 0.32) : (firstFrame ? 0.41 : 0.42);
    const json = dmsoBlock(query, {}, dmsoCenter(center, isControl ? 5 : 6));
    if (!isControl && firstFrame && !staleSeen) {
      staleSeen = true;
      await held;
      // A proper frame switch can already have aborted the old reference load.
      await route.fulfill({ json }).catch(() => {});
      staleSettled = true;
    } else await route.fulfill({ json });
  });

  const panel = await openIntensityComparison(page, ["B01_s2.zarr", "A01_s1.zarr", "A02_s1.zarr"]);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const dmso = (letter: string) => actin.getByTestId(`measurement-dmso-${letter}`);
  const selectorsAt = (frame: number) => references
    .filter((request) => request.get("t") === String(frame))
    .map((request) => request.get("well") === "B01" ? "excluded" : "full").sort();
  try {
    await expect.poll(() => staleSeen).toBe(true);
    for (const pane of ["A", "B"]) await expect(dmso(pane)).toHaveText("0.3100");
    for (const pane of ["C", "D"]) await expect(dmso(pane)).toHaveText("Loading…");
    await expect(actin.getByTestId("measurement-well-C")).toHaveText("0.6100");
    await expect(actin.getByTestId("measurement-well-D")).toHaveText("0.6700");
    expect(selectorsAt(0)).toEqual(["excluded", "full"]);

    const paneC = panel.getByRole("button", { name: "Pane C", exact: true });
    await paneC.click();
    await expect(paneC).toHaveAttribute("aria-pressed", "true");
    expect(selectorsAt(0)).toEqual(["excluded", "full"]);
    await step(page, "ArrowRight", 1, true);
    for (const pane of ["A", "B"]) await expect(dmso(pane)).toHaveText("0.3200");
    for (const pane of ["C", "D"]) await expect(dmso(pane)).toHaveText("0.4200");
  } finally {
    release();
  }
  await expect.poll(() => staleSettled).toBe(true);
  for (const pane of ["C", "D"]) await expect(dmso(pane)).toHaveText("0.4200");
  expect(selectorsAt(1)).toEqual(["excluded", "full"]);
  expect(references.map((request) => blockIds(request).length)).toEqual([25, 25, 25, 25]);
  for (const request of references) {
    expect(request.get("dmso_scope")).toBe(request.get("well") === "B01" ? DMSO_EXCLUDED_SCOPE : DMSO_FULL_SCOPE);
  }
  expect(geometry).toHaveLength(0);
  await disconnect(page);
});

test("TIMED keeps partial references and changed profile revisions independent", async ({ page, browserErrors }) => {
  browserErrors.allow(/server responded with a status of 503/, "The first optional DMSO request fails before retry");
  const references = measurementRequests(page, "well-block", "dmso");
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  const changedWell = "Golgi_Intensity_StdEdge_Golgi";
  await mockDmsoCoverage(page, (query) => ({ scope: query.get("site") === "1" ? DMSO_FULL_SCOPE : null }));
  await page.route((url) => url.pathname.endsWith("/measurements/well-block") && !isDmsoBlock(url), async (route) => {
    const ids = blockIds(new URL(route.request().url()).searchParams);
    if (!ids.includes(changedWell)) {
      await route.continue();
      return;
    }
    await route.fulfill({ json: {
      values: Object.fromEntries(ids.map((id) => [id, { status: "revision_changed" }])),
    } });
  });
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const json = dmsoBlock(query, {
      [ACTIN_COLUMN]: dmsoCenter(0, 4),
      [DNA_COLUMN]: { status: "ambiguous" },
      [CELL_DNA_COLUMN]: { status: "revision_changed" },
      [CYTO_COLUMN]: { status: "unavailable" },
      [GOLGI_COLUMN]: { status: "insufficient_controls", n_values: 3, n_wells: 3 },
    }, { status: "missing_column" });
    await route.fulfill({ json });
  });
  await page.route(isDmsoBlock, (route) => route.fulfill({
    status: 503, json: { detail: "Optional DMSO reference temporarily unavailable" },
  }), { times: 1 });

  const catalogue = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/measurements/catalogue") && url.searchParams.get("site") === "1";
  });
  const panel = await openIntensityComparison(page);
  const { well_scope: wellScope } = await (await catalogue).json();
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const dmsoA = (feature: string) => measurementRow(panel, feature).getByTestId("measurement-dmso-A");
  await expect(panel.getByRole("columnheader", { name: "DMSO median (B)", exact: true }))
    .toHaveAccessibleDescription(DMSO_HELP);
  await expect(dmsoA(ACTIN_COLUMN)).toHaveText("Could not load");
  await expect(actin.getByTestId("measurement-dmso-B")).toHaveText("Unavailable");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(actin.getByTestId("measurement-well-B")).toHaveText("0.7500");
  expect(references).toHaveLength(1);
  expect(wells).toHaveLength(1);
  expect(geometry).toHaveLength(0);

  const firstPane = page.getByTestId("comparison-view").locator(".canvas-frame").first();
  await inspect(panel, "cell");
  await clickField(firstPane.locator("canvas").first(), 84, 56);
  const selected = actin.getByTestId("measurement-object");
  await expect(selected).toHaveText("0.5000");
  expect(geometry).toHaveLength(1);

  const retry = panel.getByRole("button", { name: "Retry measurements", exact: true });
  await retry.click();
  await expect(dmsoA(ACTIN_COLUMN)).toHaveText("0.0000");
  await expect(dmsoA(DNA_COLUMN)).toHaveText("Ambiguous");
  await expect(dmsoA(CELL_DNA_COLUMN)).toHaveText("Reference changed. Reload viewer.");
  await expect(dmsoA(CYTO_COLUMN)).toHaveText("Unavailable");
  await expect(dmsoA(GOLGI_COLUMN)).toHaveText("Insufficient control wells");
  await expect(dmsoA(GOLGI_ACTIN_COLUMN)).toHaveText("No column");
  await expect(retry).toHaveCount(0);
  await descriptionButton(panel, ACTIN_COLUMN).press("Enter");
  const actinDetails = measurementDetails(panel, ACTIN_COLUMN);
  await expect(actinDetails.getByTestId("measurement-dmso-count-A")).toHaveText("4 control wells");
  await expect(actinDetails.getByTestId("measurement-dmso-count-B")).toContainText(/unavailable/i);
  await expect(actinDetails.getByTestId("measurement-count-B")).toContainText("2 objects across sites");
  await descriptionButton(panel, GOLGI_COLUMN).press("Enter");
  await expect(measurementDetails(panel, GOLGI_COLUMN).getByTestId("measurement-dmso-count-A"))
    .toContainText("3 control wells");
  expect(references.map((request) => request.get("site"))).toEqual(["1", "1"]);
  expect(wells).toHaveLength(1);
  await expect(selected).toHaveText("0.5000");
  await expect(firstPane).toHaveAttribute("data-measurement-outline", "1");
  await applyFeatureSearch(panel, CELL_DNA_COLUMN);
  await applyNumericFilter(panel, "DMSO median", { minimum: "-1" });
  await expect(panel.getByTestId("measurement-context")).toHaveText("The DMSO reference changed. Reload the viewer.");
  await expect(measurementRow(panel, CELL_DNA_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(dmsoA(CELL_DNA_COLUMN)).toHaveText("Reference changed. Reload viewer.");
  await expect(retry).toHaveCount(0);
  await expect(firstPane).toHaveAttribute("data-measurement-outline", "1");

  await clearNumericFilter(panel, "DMSO median");
  await featureSearch(panel).clear.press("Enter");
  await expectIntensityCount(panel, 192);
  expect(wells.some((query) => blockIds(query).includes(changedWell))).toBe(false);
  await applyNumericFilter(panel, "Well median", { order: "Highest first" });
  await expect(panel.getByTestId("measurement-context")).toHaveText("The well export changed. Reload the viewer.");
  await expect(measurementRow(panel, changedWell).getByTestId("measurement-well-A"))
    .toHaveText("Well export changed. Reload viewer.");
  await expect(dmsoA(ACTIN_COLUMN)).toHaveText("0.0000");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(firstPane).toHaveAttribute("data-measurement-outline", "1");
  expect(wellScope).toMatch(/^[a-f0-9]{64}$/);
  expect(wells.every((request) => request.get("well_scope") === wellScope)).toBe(true);
  expect(geometry).toHaveLength(1);
  await disconnect(page);
});

test("TIMED C1g filters exact full-control and leave-one-out readings before a pick", async ({ page }) => {
  const references = measurementRequests(page, "well-block", "dmso");
  const geometry = measurementRequests(page, "inspect");
  await mockDmsoCoverage(page, (query) => query.get("well") === "B01"
    ? { scope: DMSO_EXCLUDED_SCOPE, exclusion: "B01" }
    : { scope: DMSO_FULL_SCOPE, wellScope: `synthetic-median-${query.get("well")}` });
  await page.route((url) => (
    url.pathname.endsWith("/measurements/well-block") && !isDmsoBlock(url) && url.searchParams.get("well") !== "B01"
  ), async (route) => {
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: { values: Object.fromEntries(blockIds(query).map((id) => [id, {
      status: "measured", value: 0.2997818691166079, n: 156,
    }])) } });
  });
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const control = query.get("well") === "B01";
    const center = control ? 0.3095326718431084 : 0.30951214765774854;
    await route.fulfill({ json: dmsoBlock(query, {}, dmsoCenter(center, control ? 13 : 14)) });
  });

  const panel = await openIntensityComparison(page, ["A01_s1.zarr", "A02_s1.zarr"]);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const menu = numericFilter(panel, "DMSO median");
  await applyFeatureSearch(panel, ACTIN_COLUMN);
  await expectIntensityCount(panel, 1);
  for (const pane of ["A", "B", "C"]) {
    await expect(actin.getByTestId(`measurement-dmso-${pane}`)).toHaveText("0.3095");
  }
  await descriptionButton(panel, ACTIN_COLUMN).press("Enter");
  const details = measurementDetails(panel, ACTIN_COLUMN);
  await expect(details.getByTestId("measurement-dmso-count-A")).toHaveText("13 other control wells");
  await expect(details.getByTestId("measurement-dmso-count-B")).toHaveText("14 control wells");
  await expect(details.getByTestId("measurement-dmso-count-C")).toHaveText("14 control wells");
  await descriptionButton(panel, ACTIN_COLUMN).press("Enter");
  expect(references).toHaveLength(2);

  await menu.trigger.press("Enter");
  await expect(menu.measure).toHaveCount(0);
  await openValueRange(menu.range);
  await menu.minimum.fill("0.30952");
  expect(references).toHaveLength(2);
  await menu.apply.click();
  await expectIntensityCount(panel, 1);
  await expect(menu.trigger).toBeFocused();
  for (const pane of ["B", "C", "A"]) {
    await panel.getByRole("button", { name: `Pane ${pane}`, exact: true }).click();
    await expectIntensityCount(panel, pane === "A" ? 1 : 0);
  }
  expect(references.map((query) => query.get("dmso_scope")).sort()).toEqual([DMSO_FULL_SCOPE, DMSO_EXCLUDED_SCOPE]);
  expect(references.every((query) => blockIds(query).length <= 25)).toBe(true);
  expect(geometry).toHaveLength(0);
  await disconnect(page);
});

test("TIMED C1h orders selected readings by distance from the well in one Apply", async ({ page }) => {
  const wells = measurementRequests(page, "well-block");
  const objects = measurementRequests(page, "object-block");
  const references = measurementRequests(page, "well-block", "dmso");
  const geometry = measurementRequests(page, "inspect");
  const negative = "Golgi_Intensity_StdEdge_DNA";
  const positive = "Golgi_Intensity_StdEdge_Golgi";
  const wellsByFeature: Record<string, number> = {
    [ACTIN_COLUMN]: 0.2997818691166079, [CYTO_COLUMN]: 0.3000275886840769,
    [DNA_COLUMN]: 0.375, [negative]: 0.75, [positive]: 0.25,
  };
  const objectsByFeature: Record<string, number> = {
    [ACTIN_COLUMN]: 0.36429459969866335, [CYTO_COLUMN]: 0.3743262529873131,
    [DNA_COLUMN]: 0.375, [negative]: 0.5, [positive]: 0.5, [CELL_DNA_COLUMN]: 0.8,
  };
  await page.route("**/measurements/well-block?**", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: { values: Object.fromEntries(blockIds(query).map((id) => [id,
      id in wellsByFeature
        ? { status: "measured", value: wellsByFeature[id], n: 2 }
        : { status: "no_contributors", value: null, n: 0 },
    ])) } });
  });
  await page.route("**/measurements/object-block?**", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const response = await route.fetch();
    const data = await response.json();
    if (query.get("t") === "0") {
      for (const [id, value] of Object.entries(objectsByFeature)) {
        if (id in data.values) data.values[id] = { ...data.values[id], status: "measured", value };
      }
    }
    await route.fulfill({ response, json: data });
  });

  const panel = await openTimedMeasurements(page);
  const rows = intensityRows(panel);
  const frame = page.locator(".canvas-frame").first();
  const canvas = frame.locator("canvas").first();
  const row = (id: string) => measurementRow(panel, id);
  const well = (id: string) => row(id).getByTestId("measurement-well-A");
  const selected = (id: string) => row(id).getByTestId("measurement-object");
  const difference = (id: string) => row(id).getByTestId("measurement-object-difference");
  await expect(well(ACTIN_COLUMN)).toHaveText("0.2998");
  expect((await rows.locator("code").allTextContents()).indexOf(negative)).toBeGreaterThan(24);
  expect(wells.some((query) => blockIds(query).includes(negative))).toBe(false);
  await chooseIntensity(panel, "Compartment", ["Cell", "Cytoplasm"]);
  await applyFeatureSearch(panel, "_Intensity_Mean_Actin");
  await expectIntensityCount(panel, 2);
  await inspect(panel, "cell");
  await clickField(canvas, 84, 56);
  await expect(selected(ACTIN_COLUMN)).toHaveText("0.3643");
  await expect(selected(CYTO_COLUMN)).toHaveText("0.3743");
  await applyNumericFilter(panel, "Selected object", { minimum: "0.37", order: "Highest first" });

  const filter = numericFilter(panel, "Selected object");
  const cached = { wells: wells.length, objects: objects.length };
  await filter.trigger.click();
  await filter.measure.selectOption({ label: "Difference from well" });
  await expect(filter.minimum).toHaveValue("");
  await expect(filter.order.locator("option:checked")).toHaveText("Farthest from well median");
  await openValueRange(filter.range);
  await filter.minimum.fill("+0.0700");
  expect({ wells: wells.length, objects: objects.length }).toEqual(cached);
  await filter.apply.click();
  await expectIntensityCount(panel, 1);
  await expect(rows.locator("code")).toHaveText([CYTO_COLUMN]);
  await expect(selected(CYTO_COLUMN)).toHaveText("0.3743");
  await expect(well(CYTO_COLUMN)).toHaveText("0.3000");
  await expect(difference(CYTO_COLUMN)).toHaveText("+0.0743 vs well");
  await expect(panel.getByTestId("measurement-active-comparison")).toHaveText(/Farthest from well median/);
  await expect(difference(CYTO_COLUMN).locator("..")).toHaveAccessibleName(/0\.3743.*\+0\.0743.*vs well/i);
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  expect(geometry).toHaveLength(1);

  await clearNumericFilter(panel, "Selected object");
  await expectIntensityCount(panel, 2);
  await expect(row(ACTIN_COLUMN).locator("code")).toHaveText(ACTIN_COLUMN);
  await featureSearch(panel).clear.press("Enter");
  await chooseIntensity(panel, "Compartment", INTENSITY_CHOICES.Compartment);
  await filter.trigger.click();
  await expect(filter.measure.locator("option:checked")).toHaveText("Selected value");
  await expect(filter.order.getByRole("option", { name: "Farthest from well median", exact: true })).toHaveCount(0);
  const beforeOrdering = { wells: wells.length, objects: objects.length };
  await filter.measure.selectOption({ label: "Difference from well" });
  await expect(filter.measure.locator("option:checked")).toHaveText("Difference from well");
  await expect(filter.order.locator("option:checked")).toHaveText("Farthest from well median");
  await expect(filter.unit.locator("option:checked")).toHaveText(/Scaled intensity/);
  await expect(filter.range).toBeVisible();
  await expect(filter.range).toHaveJSProperty("open", false);
  await expect(filter.minimum).toHaveValue("");
  await expect(filter.maximum).toHaveValue("");
  expect({ wells: wells.length, objects: objects.length }).toEqual(beforeOrdering);
  await filter.apply.click();
  await expect(filter.dialog).toBeHidden();
  await expectIntensityCount(panel, 156);
  await expect(rows.first().locator("code")).toHaveText(negative);
  await expect(rows.nth(1).locator("code")).toHaveText(positive);
  await expect(difference(negative)).toHaveText("−0.2500 vs well");
  await expect(difference(positive)).toHaveText("+0.2500 vs well");
  expect(wells.some((query) => blockIds(query).includes(negative))).toBe(true);
  expect(objects.some((query) => blockIds(query).includes(negative))).toBe(true);
  const ranked = { wells: wells.length, objects: objects.length };
  await filter.trigger.click();
  await filter.order.selectOption({ label: "Closest to well median" });
  await filter.apply.click();
  await expectIntensityCount(panel, 156);
  await expect(rows.first().locator("code")).toHaveText(DNA_COLUMN);
  await expect(difference(DNA_COLUMN)).toHaveText("0.0000 vs well");
  await expect(selected(ACTIN_COLUMN)).toHaveText("0.3643");
  await expect(difference(ACTIN_COLUMN)).toHaveText("+0.0645 vs well");
  expect({ wells: wells.length, objects: objects.length }).toEqual(ranked);
  expect(geometry).toHaveLength(1);
  await applyNumericFilter(panel, "Selected object", { minimum: "0", maximum: "0" });
  await expectIntensityCount(panel, 1);
  await expect(rows.locator("code")).toHaveText([DNA_COLUMN]);
  await expect(difference(DNA_COLUMN)).toHaveText("0.0000 vs well");
  await applyNumericFilter(panel, "Selected object", { minimum: "", maximum: "-0.2" });
  await expectIntensityCount(panel, 1);
  await expect(rows.locator("code")).toHaveText([negative]);
  await clearNumericFilter(panel, "Selected object");
  await applyFeatureSearch(panel, CELL_DNA_COLUMN);
  await expect(selected(CELL_DNA_COLUMN)).toHaveText("0.8000");
  await expect(well(CELL_DNA_COLUMN)).toHaveText("No contributors");
  await applyNumericFilter(panel, "Selected object", { measure: "Difference from well", minimum: "-1" });
  await expectIntensityCount(panel, 0);

  await step(page, "ArrowRight", 1);
  await expectIntensityCount(panel, 1);
  await expect(filter.trigger).toBeDisabled();
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await step(page, "ArrowRight", 2);
  await applyFeatureSearch(panel, DNA_COLUMN);
  await clickField(canvas, 144, 440);
  await expect(selected(DNA_COLUMN)).toHaveText("No primary nucleus");
  await applyNumericFilter(panel, "Selected object", { measure: "Difference from well", minimum: "-1" });
  await expectIntensityCount(panel, 0);
  await clearNumericFilter(panel, "Selected object");
  await expect(selected(DNA_COLUMN)).toHaveText("No primary nucleus");
  await expect(frame).toHaveAttribute("data-measurement-outline", "5");
  expect(geometry).toHaveLength(2);
  expect(references).toHaveLength(0);
  expect([...wells, ...objects].every((query) => blockIds(query).length <= 25)).toBe(true);
  await disconnect(page);
});

test("TIMED C1g retries a required DMSO block before reporting a complete sort", async ({ page, browserErrors }) => {
  browserErrors.allow(/server responded with a status of 503/, "A required offscreen DMSO block fails before retry");
  const references = measurementRequests(page, "well-block", "dmso");
  const wells = measurementRequests(page, "well-block");
  const objects = measurementRequests(page, "object-block");
  const geometry = measurementRequests(page, "inspect");
  const firstTie = "Golgi_Intensity_StdEdge_DNA";
  const secondTie = "Golgi_Intensity_StdEdge_Golgi";
  const roundedLower = "Cell_Intensity_StdEdge_Actin";
  const finished = new Set<string>();
  let failure = false;
  let concurrent = 0;
  let peakConcurrent = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await mockDmsoCoverage(page, () => ({ scope: DMSO_FULL_SCOPE }));
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const ids = blockIds(query);
    concurrent += 1;
    peakConcurrent = Math.max(peakConcurrent, concurrent);
    try {
      if (ids.includes(secondTie) && !failure) {
        failure = true;
        await held;
        await route.fulfill({ status: 503, json: { detail: "DMSO reference temporarily unavailable" } });
        return;
      }
      const json = dmsoBlock(query, {
        [DNA_COLUMN]: { status: "ambiguous" },
        [firstTie]: dmsoCenter(0.950049, 7),
        [secondTie]: dmsoCenter(0.950049, 7),
        [roundedLower]: dmsoCenter(0.950018, 7),
      }, dmsoCenter(0.3, 7));
      await route.fulfill({ json });
      ids.forEach((id) => finished.add(id));
    } finally {
      concurrent -= 1;
    }
  });

  const panel = await openTimedMeasurements(page);
  const rows = intensityRows(panel);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const scroll = panel.getByTestId("measurement-scroll");
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.3000");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  expect(references.map((query) => blockIds(query).length)).toEqual([25]);
  expect((await rows.locator("code").allTextContents()).indexOf(secondTie)).toBeGreaterThan(24);

  const menu = numericFilter(panel, "DMSO median");
  await menu.trigger.click();
  await menu.unit.selectOption("scaled");
  await menu.apply.click();
  await expectIntensityCount(panel, 156);
  expect(references.map((query) => blockIds(query).length)).toEqual([25]);
  await applyNumericFilter(panel, "DMSO median", { order: "Highest first" });
  try {
    await expect.poll(() => failure).toBe(true);
    await expect(panel.getByText("Computing numeric results…", { exact: true })).toBeVisible();
    await expect(panel.getByTestId("measurement-context")).not.toHaveText("156 of 192 features");
  } finally {
    release();
  }
  await expect(panel.getByText("Numeric results could not be loaded. Showing raw readings.", { exact: true })).toBeVisible();
  await expect(panel.getByTestId("measurement-context")).not.toHaveText("156 of 192 features");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await panel.getByRole("button", { name: "Retry measurements", exact: true }).click();
  await expectIntensityCount(panel, 156);
  await expect(rows.first().locator("code")).toHaveText(firstTie);
  await expect(rows.nth(1).locator("code")).toHaveText(secondTie);
  await expect(rows.nth(2).locator("code")).toHaveText(roundedLower);
  await expect(rows.last().locator("code")).toHaveText(DNA_COLUMN);
  await expect(rows.first().getByTestId("measurement-dmso-A")).toHaveText("0.9500");
  expect(finished.size).toBe(156);
  expect(references.filter((query) => blockIds(query).includes(secondTie))).toHaveLength(2);
  expect(new Set(wells.flatMap(blockIds)).size).toBeLessThanOrEqual(50);
  expect(references.every((query) => blockIds(query).length <= 25)).toBe(true);
  expect(peakConcurrent).toBeLessThanOrEqual(4);
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(0);

  const cached = references.length;
  await applyNumericFilter(panel, "DMSO median", { minimum: "0.95002" });
  await expectIntensityCount(panel, 2);
  await expect(rows.locator("code")).toHaveText([firstTie, secondTie]);
  expect(references).toHaveLength(cached);
  expect(objects).toHaveLength(0);
  expect(geometry).toHaveLength(0);

  await page.setViewportSize({ width: 720, height: 900 });
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await menu.trigger.scrollIntoViewIfNeeded();
  await menu.trigger.press("Enter");
  await expect.poll(() => menu.apply.evaluate(isHitTarget)).toBe(true);
  await menu.cancel.press("Escape");
  await expect(menu.trigger).toBeFocused();
  expect(references).toHaveLength(cached);
  await page.evaluate(() => { document.documentElement.style.removeProperty("zoom"); });

  await clearNumericFilter(panel, "DMSO median");
  await expectIntensityCount(panel, 156);
  await expect(panel.getByRole("button", { name: "Clear feature units", exact: true })).toBeVisible();
  expect(references).toHaveLength(cached);
  await disconnect(page);
});

test("TIMED C1h ranks well distance from DMSO and recomputes signed ranges at the displayed hour", async ({ page }) => {
  const references = measurementRequests(page, "well-block", "dmso");
  const wells = measurementRequests(page, "well-block");
  const geometry = measurementRequests(page, "inspect");
  const exactCenter = [0.30951214765774854, 0.31217651103614474, 0.30951214765774854];
  const exactWell = [0.2997818691166079, 0.29239914685165724, 0.2997818691166079];
  const farthest = "Golgi_Intensity_StdEdge_DNA";
  const closest = "Golgi_Intensity_StdEdge_Golgi";
  const above = "Cell_Intensity_StdEdge_Actin";
  const roundedAbove = "Cyto_Intensity_StdEdge_Actin";
  const tieBelow = "Cyto_Intensity_StdEdge_DNA";
  const tieAbove = "Cyto_Intensity_StdEdge_Golgi";
  const distanceFixture: Record<string, number> = {
    [farthest]: 0.38, [closest]: 0.5, [above]: 0.56, [roundedAbove]: 0.560041,
    [tieBelow]: 0.4375, [tieAbove]: 0.5625,
  };
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let staleSeen = false;
  let staleSettled = false;
  await mockDmsoCoverage(page, () => ({ scope: DMSO_FULL_SCOPE }));
  await page.route((url) => url.pathname.endsWith("/measurements/well-block") && !isDmsoBlock(url), async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const frame = Number(query.get("t"));
    await route.fulfill({ json: { values: Object.fromEntries(blockIds(query).map((id) => [id, {
      status: "measured", value: frame === 0 ? distanceFixture[id] ?? exactWell[0] : exactWell[frame], n: 156,
    }])) } });
  });
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const frame = Number(query.get("t"));
    const fixture = Object.fromEntries(Object.keys(distanceFixture).map((id) => [id, dmsoCenter(0.5, 14)]));
    const json = dmsoBlock(query, frame === 0 ? { ...fixture, [GOLGI_COLUMN]: { status: "unavailable" } } : {},
      dmsoCenter(exactCenter[frame], 14));
    if (frame === 1 && !staleSeen) {
      staleSeen = true;
      await held;
      await route.fulfill({ json }).catch(() => {});
      staleSettled = true;
    } else await route.fulfill({ json });
  });

  const panel = await openTimedMeasurements(page);
  const rows = intensityRows(panel);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const frame = page.locator(".canvas-frame").first();
  const menu = numericFilter(panel, "Well median");
  const difference = actin.getByTestId("measurement-well-difference-A");
  const signed = (id: string) => measurementRow(panel, id).getByTestId("measurement-well-difference-A");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.2998");
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.3095");
  const catalogueOrder = await rows.locator("code").allTextContents();
  expect(catalogueOrder.indexOf(farthest)).toBeGreaterThan(24);
  expect([...wells, ...references].some((query) => blockIds(query).includes(farthest))).toBe(false);
  await menu.trigger.press("Enter");
  await expect(menu.measure.locator("option:checked")).toHaveText("Well value");
  await expect(menu.range).toHaveJSProperty("open", false);
  const beforeDistance = { wells: wells.length, references: references.length };
  await menu.measure.selectOption({ label: "Difference from DMSO" });
  await expect(menu.order.locator("option:checked")).toHaveText("Farthest from DMSO");
  await expect(menu.unit.locator("option:checked")).toHaveText(/Scaled intensity.*156/);
  await expect(menu.range).toHaveJSProperty("open", false);
  await expect(menu.apply).toBeEnabled();
  expect({ wells: wells.length, references: references.length }).toEqual(beforeDistance);
  await menu.apply.click();
  await expect(menu.dialog).toBeHidden();
  await expect(menu.trigger).toBeFocused();
  await expect(menu.trigger).toHaveAccessibleDescription(/Farthest from DMSO.*Scaled intensity/);
  await expectIntensityCount(panel, 156);
  await expect(rows.first().locator("code")).toHaveText(farthest);
  await expect(rows.last().locator("code")).toHaveText(GOLGI_COLUMN);
  await expect(signed(farthest)).toHaveText("−0.1200 vs DMSO");
  await expect(signed(above)).toHaveText("+0.0600 vs DMSO");
  await expect(signed(roundedAbove)).toHaveText("+0.0600 vs DMSO");
  const farthestOrder = await rows.locator("code").allTextContents();
  expect(farthestOrder.indexOf(roundedAbove)).toBeLessThan(farthestOrder.indexOf(above));
  const catalogueTies = catalogueOrder.filter((id) => id === tieBelow || id === tieAbove);
  expect(farthestOrder.filter((id) => id === tieBelow || id === tieAbove)).toEqual(catalogueTies);

  const ranked = { wells: wells.length, references: references.length };
  await menu.trigger.press("Enter");
  await menu.order.selectOption({ label: "Closest to DMSO" });
  await menu.apply.click();
  await expectIntensityCount(panel, 156);
  await expect(rows.first().locator("code")).toHaveText(closest);
  await expect(rows.last().locator("code")).toHaveText(GOLGI_COLUMN);
  await expect(signed(closest)).toHaveText("0.0000 vs DMSO");
  const closestOrder = await rows.locator("code").allTextContents();
  expect(closestOrder.filter((id) => id === closest || id === above || id === roundedAbove || id === farthest))
    .toEqual([closest, above, roundedAbove, farthest]);
  expect(closestOrder.filter((id) => id === tieBelow || id === tieAbove)).toEqual(catalogueTies);
  expect({ wells: wells.length, references: references.length }).toEqual(ranked);
  expect(geometry).toHaveLength(0);
  await clearNumericFilter(panel, "Well median");

  await applyFeatureSearch(panel, ACTIN_COLUMN);
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.3095");
  // The raw readings stay visible when there is no applied range.
  await applyNumericFilter(panel, "Well median", { measure: "Difference from DMSO", order: "Feature order" });
  await expect(difference).toHaveText("−0.0097 vs DMSO");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.2998");
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.3095");
  await expect(panel.getByTestId("measurement-active-comparison")).toHaveText(/Difference from DMSO/);
  await inspect(panel, "cell");
  await clickField(frame.locator("canvas").first(), 84, 56);
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  expect(geometry).toHaveLength(1);
  await applyNumericFilter(panel, "Well median", { maximum: "−0.0150" });
  await expectIntensityCount(panel, 0);
  try {
    await step(page, "ArrowRight", 1);
    await expect.poll(() => staleSeen).toBe(true);
    await expect(frame).not.toHaveAttribute("data-measurement-outline");
    await expect(panel.getByTestId("measurement-inspection")).toHaveCount(0);
    await step(page, "ArrowRight", 2);
    await expectIntensityCount(panel, 0);
  } finally {
    release();
  }
  await expect.poll(() => staleSettled).toBe(true);
  await expectIntensityCount(panel, 0);
  await step(page, "ArrowLeft", 1);
  await expectIntensityCount(panel, 1);
  await expect(difference).toHaveText("−0.0198 vs DMSO");
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.2924");
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.3122");
  await expect(actin.getByTestId("measurement-object")).toHaveText("—");
  await menu.trigger.click();
  await expect(menu.measure.locator("option:checked")).toHaveText("Difference from DMSO");
  await expect(menu.range).toHaveJSProperty("open", true);
  await expect(menu.maximum).toHaveValue("-0.015");
  await expect(menu.trigger).toHaveAccessibleDescription(/Maximum -0\.015/);
  await menu.cancel.click();
  await applyNumericFilter(panel, "DMSO median", { maximum: "0.31" });
  await expectIntensityCount(panel, 0);
  await clearNumericFilter(panel, "DMSO median");
  await expectIntensityCount(panel, 1);
  await expect(difference).toHaveText("−0.0198 vs DMSO");
  expect(references.every((query) => query.get("dmso_scope") === DMSO_FULL_SCOPE && blockIds(query).length <= 25)).toBe(true);
  expect(geometry).toHaveLength(1);
  await disconnect(page);
});

test("TIMED Intensity keeps profile-only and object-only coverage in their comparison panes", async ({ page }) => {
  const wells = measurementRequests(page, "well-block");
  const references = measurementRequests(page, "well-block", "dmso");
  const objects = measurementRequests(page, "object-block");
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const catalogue = await response.json();
    const profileOnly = new URL(route.request().url()).searchParams.get("site") === "1";
    const features = catalogue.features.map((feature: { well: boolean; object: boolean }) => (
      profileOnly ? { ...feature, object: false } : { ...feature, well: false }
    ));
    const coverage = profileOnly
      ? {
        object_status: "absent", cell_primary_nucleus: false, targets: [], pick_model: null,
        dmso_scope: DMSO_EXCLUDED_SCOPE, dmso_excluded_well: "B01",
      }
      : { profile_status: "absent", well_scope: null, dmso_scope: null };
    await route.fulfill({ response, json: { ...catalogue, ...coverage, features } });
  });
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: dmsoBlock(query, {}, dmsoCenter(0.66, 5)) });
  });
  const panel = await openIntensityComparison(page);
  const actin = measurementRow(panel, ACTIN_COLUMN);
  const dna = measurementRow(panel, DNA_COLUMN);
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(actin.getByTestId("measurement-well-B")).toHaveText("—");
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.6600");
  await expect(actin.getByTestId("measurement-dmso-B")).toHaveText("Unavailable");
  const actinDetails = measurementDetails(panel, ACTIN_COLUMN);
  const actinDisclosure = descriptionButton(panel, ACTIN_COLUMN);
  await actinDisclosure.press("Enter");
  await expect(actinDetails.getByTestId("measurement-count-A")).toContainText("2 objects across sites");
  await expect(actinDetails.getByTestId("measurement-count-B")).toContainText(/unavailable/i);
  await actinDisclosure.press("Enter");
  await expect(panel.getByRole("button", { name: "Inspect cell", exact: true })).toBeDisabled();
  await expect(numericFilter(panel, "Well median").trigger).toBeEnabled();
  await expect(numericFilter(panel, "Selected object").trigger).toBeDisabled();
  await applyFeatureSearch(panel, "_Intensity_Mean_");
  await expectIntensityCount(panel, 12);
  await applyNumericFilter(panel, "Well median", { minimum: "0.7" });
  await expect(actin.getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(dna).toHaveCount(0);

  await panel.getByRole("button", { name: "Pane B", exact: true }).click();
  await expect(numericFilter(panel, "Well median").trigger).toBeDisabled();
  await expect(numericFilter(panel, "Well median").trigger).toHaveAccessibleDescription(/profile|well median/i);
  await expectIntensityCount(panel, 12);
  await inspect(panel, "cell");
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  await clickField(frames.nth(1).locator("canvas").first(), 88, 56);
  await expect(panel.getByTestId("measurement-inspection")).toHaveText("Pane B · Cell 1 · Nucleus 1");
  await expect(actin.getByTestId("measurement-object")).toHaveText("1.0000");
  await expect(dna.getByTestId("measurement-object")).toHaveText("0.5000");
  await expect(actin.getByTestId("measurement-dmso-A")).toHaveText("0.6600");
  await expect(actin.getByTestId("measurement-dmso-B")).toHaveText("Unavailable");
  await expect(numericFilter(panel, "Selected object").trigger).toBeEnabled();
  await expect(numericFilter(panel, "DMSO median").trigger).toBeDisabled();
  const objectFilter = numericFilter(panel, "Selected object");
  await objectFilter.trigger.click();
  await expect(objectFilter.measure.getByRole("option", { name: "Difference from well", exact: true }))
    .toHaveJSProperty("disabled", true);
  await expect(objectFilter.dialog).toContainText(/requires a well profile/i);
  await objectFilter.cancel.click();
  await applyNumericFilter(panel, "Selected object", { minimum: "0.75" });
  await expect(actin.getByTestId("measurement-object")).toHaveText("1.0000");
  await expect(dna).toHaveCount(0);
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expect(frames.nth(1)).toHaveAttribute("data-measurement-outline", "1");
  expect(wells.map((query) => query.get("site"))).toEqual(["1"]);
  expect(references.map((query) => query.get("site"))).toEqual(["1"]);
  expect(objects.map((query) => query.get("site"))).toEqual(["2"]);
  await disconnect(page);
});

test("TIMED Intensity keeps direct nucleus inspection with the preceding batch contract", async ({ page }) => {
  const objects = measurementRequests(page, "object-block");
  const geometry = measurementRequests(page, "inspect");
  const references = measurementRequests(page, "well-block", "dmso");
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const catalogue = await response.json();
    delete catalogue.cell_primary_nucleus;
    delete catalogue.dmso_scope;
    delete catalogue.dmso_excluded_well;
    await route.fulfill({ response, json: catalogue });
  });
  await page.route("**/measurements/inspect?**", async (route) => {
    const response = await route.fetch();
    const inspection = await response.json();
    delete inspection.primary_nucleus_label;
    await route.fulfill({ response, json: inspection });
  });
  await page.route("**/measurements/object-block?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("target") === "cell" && blockIds(params).some((id) => id.startsWith("Nuc_"))) {
      await route.fulfill({ status: 422, json: { detail: "Feature does not match selection target" } });
    } else {
      await route.continue();
    }
  });
  const panel = await openTimedMeasurements(page);
  const frame = page.locator(".canvas-frame").first();
  const canvas = frame.locator("canvas").first();
  const dna = measurementRow(panel, DNA_COLUMN).getByTestId("measurement-object");
  const selection = panel.getByTestId("measurement-inspection");
  await expect(panel.getByRole("columnheader", { name: "DMSO median", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Inspect nucleus", exact: true })).toBeEnabled();
  await inspect(panel, "cell");
  await clickField(canvas, 84, 56);
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-object")).toHaveText("0.5000");
  await expect(selection).toHaveText("Cell 1");
  await expect(dna).toHaveText("Inspect nucleus");
  expect(objects).toHaveLength(1);
  expect(blockIds(objects[0])).not.toContain(DNA_COLUMN);
  await inspect(panel, "nucleus");
  await clickField(canvas, 64, 130);
  await expect(dna).toHaveText("0.2500");
  await expect(selection).toHaveText("Nucleus 1");
  expect(objects).toHaveLength(2);
  expect(blockIds(objects[1])).toContain(DNA_COLUMN);
  expect(geometry.map((query) => query.get("target"))).toEqual(["cell", "nucleus"]);
  expect(references).toHaveLength(0);
  await disconnect(page);
});

test("TIMED C1c keeps a preceding pane's nucleus mode out of the cell-first pane", async ({ page }) => {
  const geometry = measurementRequests(page, "inspect");
  await page.route("**/measurements/catalogue?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("site") !== "1") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const catalogue = await response.json();
    delete catalogue.cell_primary_nucleus;
    await route.fulfill({ response, json: catalogue });
  });
  const panel = await openIntensityComparison(page);
  const frames = page.getByTestId("comparison-view").locator(".canvas-frame");
  const selection = panel.getByTestId("measurement-inspection");
  await expect(measurementRow(panel, DNA_COLUMN).getByTestId("measurement-well-B")).toHaveText("0.3750");

  await inspect(panel, "nucleus");
  await clickField(frames.nth(0).locator("canvas").first(), 64, 130);
  await expect(selection).toHaveText("Pane A · Nucleus 1");
  await clickField(frames.nth(1).locator("canvas").first(), 88, 56);
  await nextPaint(page);
  expect(geometry.map((query) => [query.get("site"), query.get("target")])).toEqual([["1", "nucleus"]]);

  await panel.getByRole("button", { name: "Pane B", exact: true }).click();
  await expect(selection).toHaveCount(0);
  await expect(frames.nth(0)).not.toHaveAttribute("data-measurement-outline");
  await expect(panel.getByRole("button", { name: "Inspect nucleus", exact: true })).toHaveCount(0);
  await inspect(panel, "cell");
  await clickField(frames.nth(1).locator("canvas").first(), 88, 56);
  await expect(selection).toHaveText("Pane B · Cell 1 · Nucleus 1");
  await expect(frames.nth(1)).toHaveAttribute("data-measurement-outline", "1");
  expect(geometry.map((query) => [query.get("site"), query.get("target")])).toEqual([["1", "nucleus"], ["2", "cell"]]);
  await disconnect(page);
});

test("TIMED Intensity retries failed catalogue and associated-value requests on the same frame", async ({ page, browserErrors }) => {
  browserErrors.allow(/server responded with a status of 503/, "The first catalogue request fails transiently");
  const catalogue = measurementRequests(page, "catalogue");
  const legacyWell = measurementRequests(page, "well");
  await page.route("**/measurements/catalogue?**", (route) => route.fulfill({
    status: 503,
    json: { detail: "Temporarily unavailable" },
  }), { times: 1 });
  const panel = await openTimedMeasurements(page);
  const retry = panel.getByRole("button", { name: /Retry/i });
  await expect(retry).toBeVisible();
  await expect(page.getByTestId("displayed-time")).toHaveText("t 1 / 6");
  await retry.click();
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toContainText("0.7500");
  expect(catalogue).toHaveLength(2);
  expect(legacyWell).toHaveLength(0);
  const geometry = measurementRequests(page, "inspect");
  const objects = measurementRequests(page, "object-block");
  await page.route("**/measurements/object-block?**", (route) => route.fulfill({
    status: 503,
    json: { detail: "Temporarily unavailable" },
  }), { times: 1 });
  const frame = page.locator(".canvas-frame").first();
  await inspect(panel, "cell");
  await clickField(frame.locator("canvas").first(), 84, 56);
  const dna = measurementRow(panel, DNA_COLUMN).getByTestId("measurement-object");
  await expect(dna).toHaveText("Could not load");
  await expect(panel.getByTestId("measurement-inspection")).toHaveText("Cell 1 · Nucleus 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await retry.click();
  await expect(dna).toHaveText("0.2500");
  expect(geometry).toHaveLength(1);
  expect(objects).toHaveLength(2);
  await expect(page.getByTestId("displayed-time")).toHaveText("t 1 / 6");
  await disconnect(page);
});

test("TIMED Intensity hides confirmed image-only coverage without a legacy probe", async ({ page }) => {
  const legacyWell = measurementRequests(page, "well");
  const wells = measurementRequests(page, "well-block");
  await connect(page, "local");
  await page.getByRole("link", { name: "Data", exact: true }).click();
  await page.getByRole("listitem").filter({ hasText: "test-data" })
    .getByRole("button", { name: "Open folder" }).click();
  await page.getByRole("listitem").filter({ hasText: "test_plate.zarr" })
    .getByRole("button", { name: "Link", exact: true }).click();
  await page.getByRole("button", { name: "Well B1", exact: true }).click();
  const [catalogue] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/measurements/catalogue")),
    page.getByTestId("open-selected").click(),
  ]);
  expect(await catalogue.json()).toMatchObject({
    profile_status: "absent",
    object_status: "absent",
    features: [],
  });
  await ready(page);
  await expect(page.getByTestId("measurements")).toHaveCount(0);
  await expect(page.getByTestId("plate-metadata").locator("summary")).toHaveText(METADATA_ACCORDIONS);
  expect(wells).toHaveLength(0);
  expect(legacyWell).toHaveLength(0);
  await disconnect(page);
});

test("TIMED AreaShape keeps the cell pick and ranks only comparable geometry units", async ({ page }) => {
  const cellArea = "Cell_AreaShape_Area_None";
  const eccentricity = "Nuc_AreaShape_Eccentricity_None";
  const golgiArea = "Golgi_AreaShape_Area_Golgi";
  const catalogues = measurementRequests(page, "catalogue");
  const geometry = measurementRequests(page, "inspect");
  const objects = measurementRequests(page, "object-block");
  const panel = await openTimedMeasurements(page);
  const family = panel.getByRole("combobox", { name: "Measurement family" });
  const frame = page.locator(".canvas-frame").first();
  const selection = panel.getByTestId("measurement-inspection");
  await expect(family).toHaveValue("Intensity");
  await expectIntensityCount(panel, 192);
  await inspect(panel, "cell");
  await clickField(frame.locator("canvas").first(), 84, 56);
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");

  await family.selectOption("AreaShape");
  await expect(panel.getByRole("table", { name: "Size and shape" })).toBeVisible();
  await expect(panel.getByTestId("measurement-context")).toHaveText("287 features");
  await expect(panel.getByRole("columnheader", { name: "DMSO median", exact: true })).toHaveCount(0);
  await panel.getByText("Measurement details", { exact: true }).click();
  await expect(panel.getByText("Each feature retains its exported unit.", { exact: true })).toBeVisible();
  const area = measurementRow(panel, cellArea);
  const nucleus = measurementRow(panel, eccentricity);
  const golgi = measurementRow(panel, golgiArea);
  await expect(area).toContainText("px²");
  await expect(area.getByRole("cell", { name: "Not channel-specific" })).toHaveText("—");
  await area.scrollIntoViewIfNeeded();
  await expect(area.getByTestId("measurement-well-A")).toHaveText("1851.5");
  await expect(area.getByTestId("measurement-object")).toHaveText("1234");
  await nucleus.scrollIntoViewIfNeeded();
  await expect(nucleus.getByTestId("measurement-object")).toHaveText("0.6250");
  await golgi.scrollIntoViewIfNeeded();
  await expect(golgi.getByTestId("measurement-well-A")).toHaveText("376.5");
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  expect(geometry).toHaveLength(1);
  expect(catalogues.map((query) => query.get("family"))).toEqual(["all"]);
  expect(new Set(objects.map((query) => query.get("selection"))).size).toBe(1);

  const signals = columnFilter(panel, "Signal");
  await signals.trigger.click();
  await expect(signals.dialog.getByRole("checkbox", { name: "Not channel-specific", exact: true })).toBeChecked();
  await signals.dialog.getByRole("checkbox", { name: "Golgi", exact: true }).uncheck();
  await signals.dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(golgi).toHaveCount(0);
  await expect(nucleus).toBeVisible();

  const well = numericFilter(panel, "Well median");
  await well.trigger.click();
  await well.order.selectOption({ label: "Highest first" });
  await expect(well.apply).toBeDisabled();
  await well.unit.selectOption("area");
  await well.apply.click();
  await expect(area).toBeVisible();
  await expect(nucleus).toHaveCount(0);
  expect(geometry).toHaveLength(1);

  await page.getByTestId("time-slider").press("ArrowRight");
  await expect(page.getByTestId("displayed-time")).toHaveText("t 2 / 6");
  await expect(selection).toHaveCount(0);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await family.selectOption("Intensity");
  await expectIntensityCount(panel, 192);
  expect(geometry).toHaveLength(1);
  await disconnect(page);
});

test("TIMED lists seven individual families and all 916 declared measurements", async ({ page }) => {
  await mockDeclaredCatalogue(page);
  const panel = await openTimedMeasurements(page);
  const chooser = panel.getByRole("combobox", { name: "Measurement family" });
  const families = [
    ["Intensity", 192], ["Size and shape", 287], ["Radial distributions", 164],
    ["Texture", 156], ["Colocalization", 54], ["Granularity", 48], ["Neighbours", 10],
  ] as const;
  await expect(chooser.getByRole("option")).toHaveText([
    ...families.map(([label]) => label), "All measurements", "Pinned",
  ]);
  const context = panel.getByTestId("measurement-context");
  for (const [label, count] of families) {
    await chooser.selectOption({ label });
    await expect(panel.getByRole("table", { name: label, exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Manage pins" })).toHaveCount(0);
    await expect(context).toHaveText(`${count} features`);
  }
  await chooser.selectOption({ label: "All measurements" });
  const all = panel.getByRole("table", { name: "All measurements", exact: true });
  await expect(all).toBeVisible();
  await expect(panel.getByRole("button", { name: "Manage pins" })).toHaveCount(0);
  await expect(context).toHaveText("916 features");
  const ids = await all.locator("tbody tr[data-feature-id]").evaluateAll(
    (rows) => rows.map((row) => row.getAttribute("data-feature-id")),
  );
  expect(new Set(ids).size).toBe(916);

  for (const [query, id] of [
    ["Signal intensity", ACTIN_COLUMN],
    ["Radial signal distribution", "Cell_RadialDistribution_FracAtD_DNA_1"],
    ["RadialDistribution", "Cell_RadialDistribution_FracAtD_DNA_1"],
    ["Image texture", "Cyto_Texture_AngularSecondMoment_Actin_5"],
    ["Channel overlap and correlation", "Cell_Colocalization_Pearson_ActinGolgi"],
    ["Cell neighbors", "Cell_Neighbors_WithinRadiusCount_None_100"],
    ["neighbours", "Cell_Neighbors_WithinRadiusCount_None_100"],
  ]) {
    await applyFeatureSearch(panel, query);
    await expect(measurementRow(panel, id)).toBeVisible();
  }
  await applyFeatureSearch(panel, "Golgi organization");
  await expect(context).toHaveText("4 of 916 features");
  for (const [id, label] of Object.entries(GOLGI_ORGANIZATION)) {
    await expect(descriptionButton(panel, id)).toContainText(label);
  }
  await applyFeatureSearch(panel, "Golgi fragment count");
  await expect(context).toHaveText("1 of 916 features");
  await expect(descriptionButton(panel, FRAGMENTS_COLUMN)).toContainText("Golgi fragment count");
  await disconnect(page);
});

test("TIMED opens an Organization-only source in All measurements", async ({ page }) => {
  await mockDeclaredCatalogue(page, "Organization");
  const panel = await openTimedMeasurements(page);
  const chooser = panel.getByRole("combobox", { name: "Measurement family" });
  await expect(chooser.getByRole("option")).toHaveText(["All measurements", "Pinned"]);
  await expect(chooser.locator("option:checked")).toHaveText("All measurements");
  await expect(panel.getByTestId("measurement-context")).toHaveText("4 features");
  await expect(panel.getByRole("table", { name: "All measurements", exact: true })).toBeVisible();
  await expect(measurementRow(panel, PERINUCLEAR_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.7500");
  await applyFeatureSearch(panel, "Golgi signal near the nucleus");
  await expect(panel.getByTestId("measurement-context")).toHaveText("1 of 4 features");
  await expect(descriptionButton(panel, PERINUCLEAR_COLUMN)).toContainText("Golgi signal near the nucleus");
  await disconnect(page);
});

test("TIMED can manage the first pin in an Intensity-only catalogue", async ({ page }) => {
  await mockDeclaredCatalogue(page, "Intensity");
  const panel = await openTimedMeasurements(page);
  const chooser = panel.getByRole("combobox", { name: "Measurement family" });
  await expect(chooser.getByRole("option")).toHaveText(["Intensity", "Pinned"]);
  await chooser.selectOption("Pinned");
  await expect(panel.getByText("No features pinned", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Manage pins" }).press("Enter");
  const editor = panel.getByRole("dialog", { name: "Manage pins" });
  await editor.getByRole("combobox", { name: "Names or export IDs" }).fill(ACTIN_COLUMN);
  await editor.getByRole("button", { name: "Apply pins" }).press("Enter");
  await expect(measurementRow(panel, ACTIN_COLUMN)).toBeVisible();
  await disconnect(page);
});

test("TIMED exposes the remaining families with their parameters and frame-local readings", async ({ page }) => {
  const geometry = measurementRequests(page, "inspect");
  const wells = measurementRequests(page, "well-block");
  const objects = measurementRequests(page, "object-block");
  const panel = await openTimedMeasurements(page);
  const family = panel.getByRole("combobox", { name: "Measurement family" });
  await expect(family).toHaveValue("Intensity");
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.7500");
  const initialWells = wells.length;
  await family.selectOption({ label: "All measurements" });
  await expect(panel.getByRole("table", { name: "All measurements" })).toBeVisible();
  expect(await panel.locator("tbody tr[data-feature-id]").count()).toBeGreaterThan(479);
  expect(wells.length - initialWells).toBeLessThanOrEqual(1);
  expect(geometry).toHaveLength(0);

  const frame = page.locator(".canvas-frame").first();
  await inspect(panel, "cell");
  await clickField(frame.locator("canvas").first(), 84, 56);
  const selection = panel.getByTestId("measurement-inspection");
  await expect(selection).toHaveText("Cell 1 · Nucleus 1");

  const cases = [
    { family: "RadialDistribution", view: "Radial distributions", id: "Cell_RadialDistribution_FracAtD_DNA_1",
      label: /ring 1 of 4/i, value: "0.0625" },
    { family: "Texture", view: "Texture", id: "Cyto_Texture_AngularSecondMoment_Actin_5", label: /5 px offset/, value: "No value" },
    { family: "Colocalization", view: "Colocalization", id: "Cell_Colocalization_Pearson_ActinGolgi",
      label: /Actin \/ Golgi/, value: "-0.5000" },
    { family: "Granularity", view: "Granularity", id: "Cell_Granularity_Spectrum_Actin_1", label: /step 1 of 16/i, value: "45.0000" },
    { family: "Neighbors", view: "Neighbours", id: "Cell_Neighbors_WithinRadiusCount_None_100", label: /100 px/, value: "3" },
    { family: "All families", view: "All measurements", id: PERINUCLEAR_COLUMN,
      label: /Golgi signal near the nucleus/, value: "0.6250" },
    { family: "All families", view: "All measurements", id: FRAGMENTS_COLUMN, label: /fragment/i, value: "0" },
  ];
  for (const item of cases) {
    await family.selectOption(item.family);
    if (item.family === "All families") await applyFeatureSearch(panel, item.id);
    await expect(panel.getByRole("table", { name: item.view })).toBeVisible();
    const reading = measurementRow(panel, item.id);
    await expect(reading).toContainText(item.label);
    await expect(reading.getByTestId("measurement-object")).toHaveText(item.value);
    await expect(selection).toHaveText("Cell 1 · Nucleus 1");
    await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  }
  const fragments = measurementRow(panel, FRAGMENTS_COLUMN);
  await expect(fragments.getByTestId("measurement-well-A")).toHaveText("1.5");
  await descriptionButton(panel, FRAGMENTS_COLUMN).press("Enter");
  await expect(measurementDetails(panel, FRAGMENTS_COLUMN).getByTestId("measurement-count-A"))
    .toContainText("2 objects");

  await family.selectOption("Neighbors");
  await applyFeatureSearch(panel, "Centroid count within 100 px");
  await expect(descriptionButton(panel, "Cell_Neighbors_WithinRadiusCount_None_100"))
    .toHaveText("Neighbors within 100 px");

  await family.selectOption("Texture");
  const texture3 = measurementRow(panel, "Cyto_Texture_AngularSecondMoment_Actin_3");
  await expect(texture3).toContainText(/3 px/);
  await expect(texture3.getByTestId("measurement-object")).toHaveText("0.1250");
  await family.selectOption("RadialDistribution");
  const moment = measurementRow(panel, "Nuc_RadialDistribution_ZernikeMagnitude11_DNA");
  await expect(moment).toContainText(/\(1, 1\)/);
  await expect(moment.getByTestId("measurement-object")).toHaveText("0.0313");

  await family.selectOption("Colocalization");
  const manders = measurementRow(panel, "Cell_Colocalization_Manders1_ActinGolgi");
  await expect(manders).toContainText(/Actin \/ Golgi/);
  await expect(manders.getByTestId("measurement-object")).toHaveText("0.2500");
  const signal = columnFilter(panel, "Signal");
  for (const excluded of ["Actin", "Golgi"]) {
    await signal.trigger.click();
    await signal.dialog.getByRole("button", { name: "Select all", exact: true }).click();
    await signal.dialog.getByRole("checkbox", { name: excluded, exact: true }).uncheck();
    await signal.dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(manders).toBeVisible();
    await expect(manders.getByTestId("measurement-object")).toHaveText("0.2500");
  }
  expect(geometry).toHaveLength(1);
  expect(new Set(objects.map((query) => query.get("selection"))).size).toBe(1);
  expect([...wells, ...objects].every((query) => blockIds(query).length <= 25)).toBe(true);
  await page.getByTestId("time-slider").press("ArrowRight");
  await expect(page.getByTestId("displayed-time")).toHaveText("t 2 / 6");
  await expect(selection).toHaveCount(0);
  await expect(frame).not.toHaveAttribute("data-measurement-outline");
  await expect(manders.getByTestId("measurement-object")).toHaveText("—");
  await disconnect(page);
});

test("TIMED keeps ordered cross-family pins through ambiguity, pane changes and frames", async ({ page }) => {
  const solidity = "Cell_AreaShape_Solidity_None";
  const eccentricity = "Nuc_AreaShape_Eccentricity_None";
  const geometry = measurementRequests(page, "inspect");
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const query = new URL(route.request().url()).searchParams;
    const catalogue = await response.json();
    if (query.get("site") === "2") {
      catalogue.features = catalogue.features.filter((feature: { id: string }) => feature.id !== solidity);
    }
    await route.fulfill({ response, json: catalogue });
  });
  const panel = await openIntensityComparison(page);
  const family = panel.getByRole("combobox", { name: "Measurement family" });
  const frame = page.getByTestId("comparison-view").locator(".canvas-frame").first();
  await inspect(panel, "cell");
  await clickField(frame.locator("canvas").first(), 84, 56);
  const selection = panel.getByTestId("measurement-inspection");
  await expect(selection).toHaveText(/Cell 1 · Nucleus 1/);

  const pin = panel.getByRole("button", { name: "Manage pins", exact: true });
  const editor = panel.getByRole("dialog", { name: "Manage pins", exact: true });
  const input = editor.getByRole("combobox", { name: "Names or export IDs", exact: true });
  const apply = editor.getByRole("button", { name: "Apply pins", exact: true });
  await family.selectOption("Pinned");
  await pin.click();
  await input.fill("Golgi signal near the nucleus");
  const organization = editor.getByRole("option", { name: new RegExp(PERINUCLEAR_COLUMN) });
  await expect(organization).toContainText(/ · Organization/);
  await input.press("Enter");
  const fragments = editor.getByRole("option", { name: new RegExp(FRAGMENTS_COLUMN) });
  await input.fill("Golgi fragment count");
  await expect(fragments).toHaveCount(1);
  await input.fill(FRAGMENTS_COLUMN);
  await expect(fragments).toHaveCount(1);
  await input.press("Enter");
  await input.fill("Centroid count within 100 px");
  await expect(editor.getByRole("option", { name: /Cell_Neighbors_WithinRadiusCount_None_100/ }))
    .toContainText(/ · Neighbours/);
  await input.press("Enter");
  const removeLegacyMatch = editor.getByRole("button", {
    name: "Remove pin Cell_Neighbors_WithinRadiusCount_None_100", exact: true,
  });
  await expect(removeLegacyMatch).toBeVisible();
  await removeLegacyMatch.click();
  await input.fill(`${ACTIN_COLUMN}, solidity, unresolved example, ${eccentricity}, ${ACTIN_COLUMN.toLowerCase()},`);
  await apply.click();
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("alert")).toContainText("solidity");
  const chooseSolidity = editor.getByRole("option", { name: new RegExp(solidity) });
  await expect(chooseSolidity).toBeVisible();
  await chooseSolidity.click();
  await editor.getByRole("button", { name: "Remove unresolved unresolved example", exact: true }).click();
  await apply.click();
  await expect(editor).toBeHidden();
  const pinned = panel.getByRole("table", { name: "Pinned", exact: true });
  const pinOrder = () => pinned.locator("tbody tr[data-feature-id]").evaluateAll(
    (rows) => rows.map((row) => row.getAttribute("data-feature-id")),
  );
  const expected = [PERINUCLEAR_COLUMN, FRAGMENTS_COLUMN, ACTIN_COLUMN, solidity, eccentricity];
  await expect.poll(pinOrder).toEqual(expected);
  await expect(measurementRow(panel, PERINUCLEAR_COLUMN).getByTestId("measurement-object")).toHaveText("0.6250");
  await expect(measurementRow(panel, FRAGMENTS_COLUMN).getByTestId("measurement-object")).toHaveText("0");
  await expect(measurementRow(panel, solidity).getByTestId("measurement-object")).toHaveText("0.8125");
  await expect(measurementRow(panel, solidity).getByTestId("measurement-well-B")).toHaveText(/No column|Unavailable/);
  await expect(measurementRow(panel, eccentricity).getByTestId("measurement-object")).toHaveText("0.6250");

  await family.selectOption("Intensity");
  await family.selectOption({ label: "Pinned" });
  await expect.poll(pinOrder).toEqual(expected);
  await expect(frame).toHaveAttribute("data-measurement-outline", "1");
  await panel.getByRole("button", { name: "Pane B", exact: true }).click();
  await expect.poll(pinOrder).toEqual(expected);
  await expect(selection).toHaveCount(0);
  await page.getByTestId("time-slider").press("ArrowRight");
  await expect(page.getByTestId("displayed-time")).toHaveText("t 2 / 6");
  await expect.poll(pinOrder).toEqual(expected);
  expect(geometry).toHaveLength(1);

  await pin.click();
  await input.fill('"Cell Zernike shape moment (0, 0)"');
  const momentId = "Cell_AreaShape_Zernike00_None";
  const moment = editor.getByRole("option", { name: new RegExp(momentId) });
  await expect(moment).toBeVisible();
  await input.press("ArrowDown");
  await expect(moment).toHaveAttribute("aria-selected", "true");
  await input.press("Enter");
  await expect(editor.getByRole("button", { name: `Remove pin ${momentId}`, exact: true })).toBeVisible();
  await input.press("Escape");
  await expect(editor).toBeHidden();
  await expect(pin).toBeFocused();
  await expect.poll(pinOrder).toEqual(expected);
  await pin.click();
  await editor.getByRole("button", { name: `Remove pin ${solidity}`, exact: true }).click();
  await apply.click();
  await expect.poll(pinOrder).toEqual([PERINUCLEAR_COLUMN, FRAGMENTS_COLUMN, ACTIN_COLUMN, eccentricity]);
  await pin.click();
  await editor.getByRole("button", { name: "Clear pins", exact: true }).click();
  await apply.click();
  await expect(panel.getByRole("table", { name: "Intensity", exact: true })).toBeVisible();
  await expect(pin).toHaveCount(0);
  await expect(family).toBeFocused();
  await disconnect(page);
});

test("TIMED hides unsupported references and disables differences without a shared feature", async ({ page }) => {
  const area = "Cell_AreaShape_Area_None";
  const references = measurementRequests(page, "well-block", "dmso");
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const catalogue = await response.json();
    const features = catalogue.features.map((feature: { id: string }) => ({
      ...feature,
      well: feature.id === ACTIN_COLUMN,
      object: feature.id === DNA_COLUMN,
      dmso: feature.id === area,
    }));
    await route.fulfill({ response, json: { ...catalogue, dmso_scope: DMSO_EXCLUDED_SCOPE, features } });
  });
  await page.route(isDmsoBlock, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: dmsoBlock(query, { [area]: dmsoCenter(32.5, 4) }, { status: "missing_column" }) });
  });
  const panel = await openTimedMeasurements(page);
  const family = panel.getByRole("combobox", { name: "Measurement family" });
  await expect(measurementRow(panel, ACTIN_COLUMN).getByTestId("measurement-well-A")).toHaveText("0.7500");
  await expect(panel.getByRole("columnheader", { name: "DMSO median", exact: true })).toHaveCount(0);
  expect(references).toHaveLength(0);

  await inspect(panel, "cell");
  await clickField(page.locator(".canvas-frame").first().locator("canvas").first(), 84, 56);
  await expect(measurementRow(panel, DNA_COLUMN).getByTestId("measurement-object")).toHaveText("0.2500");
  const object = numericFilter(panel, "Selected object");
  await object.trigger.click();
  await expect(object.measure.getByRole("option", { name: "Difference from well" })).toHaveJSProperty("disabled", true);
  await object.cancel.click();

  await family.selectOption({ label: "All measurements" });
  await expect(panel.getByRole("columnheader", { name: "DMSO median", exact: true })).toBeVisible();
  const well = numericFilter(panel, "Well median");
  await well.trigger.click();
  await expect(well.measure.getByRole("option", { name: "Difference from DMSO" })).toHaveJSProperty("disabled", true);
  await well.cancel.click();
  await family.selectOption("AreaShape");
  const areaRow = measurementRow(panel, area);
  await areaRow.scrollIntoViewIfNeeded();
  await expect(areaRow.getByTestId("measurement-dmso-A")).toHaveText("32.5");
  expect(references.flatMap(blockIds)).toEqual([area]);
  await disconnect(page);
});

test("TIMED displays small readings and signed differences with useful significant digits", async ({ page }) => {
  const featureId = "Cyto_Texture_AngularSecondMoment_Actin_5";
  const wellValue = 0.00023918751;
  const dmsoValue = 0.00021141242;
  const objectValue = 0.00020293314;
  await page.route("**/measurements/catalogue?**", async (route) => {
    const response = await route.fetch();
    const catalogue = await response.json();
    const features = catalogue.features.map((feature: { id: string }) => ({
      ...feature, dmso: feature.id === featureId,
    }));
    await route.fulfill({ response, json: { ...catalogue, dmso_scope: DMSO_EXCLUDED_SCOPE, features } });
  });
  await page.route("**/measurements/well-block?**", async (route) => {
    const url = new URL(route.request().url());
    if (!blockIds(url.searchParams).includes(featureId)) {
      await route.continue();
      return;
    }
    if (isDmsoBlock(url)) {
      await route.fulfill({ json: dmsoBlock(url.searchParams, {
        [featureId]: dmsoCenter(dmsoValue, 4),
      }, { status: "unavailable" }) });
      return;
    }
    const response = await route.fetch();
    const body = await response.json();
    body.values[featureId] = { status: "measured", value: wellValue, n: 2 };
    await route.fulfill({ response, json: body });
  });
  await page.route("**/measurements/object-block?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (blockIds(new URL(route.request().url()).searchParams).includes(featureId)) {
      body.values[featureId] = { status: "measured", value: objectValue };
    }
    await route.fulfill({ response, json: body });
  });

  const panel = await openTimedMeasurements(page);
  await panel.getByRole("combobox", { name: "Measurement family" }).selectOption("Texture");
  await applyFeatureSearch(panel, featureId);
  const row = measurementRow(panel, featureId);
  const feature = descriptionButton(panel, featureId);
  await expect(feature).toHaveText("Angular second moment (5 px offset)");
  await expect(row.getByTestId("measurement-well-A")).toHaveText("0.0002392");
  await expect(row.getByTestId("measurement-well-A").locator(".."))
    .toHaveAccessibleDescription(/0\.00023918751/);
  await expect(row.getByTestId("measurement-dmso-A")).toHaveText("0.0002114");
  await expect(row.getByTestId("measurement-dmso-A")).toHaveAccessibleDescription(/0\.00021141242/);
  await inspect(panel, "cell");
  await clickField(page.locator(".canvas-frame").first().locator("canvas").first(), 84, 56);
  await expect(row.getByTestId("measurement-object")).toHaveText("0.0002029");
  await expect(row.getByTestId("measurement-object").locator(".."))
    .toHaveAccessibleDescription(/0\.00020293314/);
  await applyNumericFilter(panel, "Selected object", { measure: "Difference from well" });
  await expect(row.getByTestId("measurement-object-difference")).toHaveText("−0.00003625 vs well");
  await disconnect(page);
});

test.describe("touch measurement pins", () => {
  test.use({ hasTouch: true });

  test("TIMED opens a Count-only source in All measurements and pins a loaded row in place", async ({ page }) => {
    const fragments = FRAGMENTS_COLUMN;
    const geometry = measurementRequests(page, "inspect");
    const wells = measurementRequests(page, "well-block");
    const objects = measurementRequests(page, "object-block");
    const references = measurementRequests(page, "well-block", "dmso");
    await page.route("**/measurements/catalogue?**", async (route) => {
      const response = await route.fetch();
      const catalogue = await response.json();
      catalogue.features = catalogue.features.filter((feature: { id: string }) => feature.id === fragments);
      await route.fulfill({ response, json: catalogue });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = await openTimedMeasurements(page);
    const family = panel.getByRole("combobox", { name: "Measurement family" });
    await expect(family.getByRole("option")).toHaveText(["All measurements", "Pinned"]);
    await expect(family.locator("option:checked")).toHaveText("All measurements");
    await expect(panel.getByRole("table", { name: "All measurements" })).toBeVisible();
    await applyFeatureSearch(panel, "Golgi fragment count");
    await applyFeatureSearch(panel, fragments);
    const row = measurementRow(panel, fragments);
    await expect(row.getByTestId("measurement-well-A")).toHaveText("1.5");
    await inspect(panel, "cell");
    const frame = page.locator(".canvas-frame").first();
    await clickField(frame.locator("canvas").first(), 84, 56);
    await expect(row.getByTestId("measurement-object")).toHaveText("0");
    await expect(frame).toHaveAttribute("data-measurement-outline", "1");
    await descriptionButton(panel, fragments).press("Enter");
    const details = measurementDetails(panel, fragments);
    await expect(details.getByText("2 objects across sites", { exact: true })).toBeVisible();
    const toggle = details.getByRole("button", { name: `Pin feature ${fragments}`, exact: true });
    const requestCounts = () => [geometry.length, wells.length, objects.length, references.length];
    const before = requestCounts();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toBeFocused();
    await expect(frame).toHaveAttribute("data-measurement-outline", "1");
    await expect(family.locator("option:checked")).toHaveText("All measurements");
    await nextPaint(page);
    expect(requestCounts()).toEqual(before);

    await family.selectOption({ label: "Pinned" });
    await expect(panel.getByRole("table", { name: "Pinned" })).toBeVisible();
    await page.setViewportSize({ width: 720, height: 900 });
    if (await details.isHidden()) await descriptionButton(panel, fragments).press("Enter");
    await expect(toggle).toBeVisible();
    await toggle.tap();
    await expect(row).toHaveCount(0);
    await expect(family).toBeFocused();
    await nextPaint(page);
    expect(requestCounts()).toEqual(before);
    await disconnect(page);
  });
});
