import type { Locator, Page } from "@playwright/test";
import { parseViewerSearch } from "../../src/lib/viewerLink";
import { connect, disconnect, expect, test } from "./fixtures";

const ovcar = "KURA_OVCAR_48h_JUMP_CPDs";
const u2os = "KURA_U2OS_48h_JUMP_CPDs";
const plateLabels = new Map([[ovcar, "P1.OVCAR"], [u2os, "P1.U2OS"]]);
const allU2os = ["B18", "C13", "C14", "C15", "C16"];
const rows384 = Array.from("ABCDEFGHIJKLMNOP");
const columns384 = Array.from({ length: 24 }, (_, index) => String(index + 1));
const primaryTreatmentFilters = ["Cell line", "Compound", "MoA class"];
const secondaryTreatmentFilters = ["Dose (µM)", "Control status"];

function well(page: Page, address: string) {
  return page.getByRole("button", { name: `Well ${address}`, exact: true });
}

function openedPlate(page: Page, name: string) {
  return page.getByRole("region", { name: "Opened plates" })
    .getByRole("button", { name, exact: true });
}

function metadataValue(scope: Locator, label: string) {
  return scope.getByRole("term").filter({ hasText: new RegExp(`^${label}$`) }).locator("..").locator("dd");
}

function acquisitionDetails(metadata: Locator) {
  return metadata.getByText("Acquisition", { exact: true }).locator("..");
}

async function expectCuratedPlateRows(page: Page, name: string) {
  const browse = page.getByRole("region", { name: "Browse plates", exact: true })
    .getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
  await expect(browse.getByRole("button", { name: "Open", exact: true })).toBeVisible();
  await expect(browse).not.toContainText(/OME-Zarr|Zarr v\d/);
  const opened = openedPlate(page, name).locator("..");
  await expect(opened.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
  await expect(opened).not.toContainText(/OME-Zarr|Zarr v\d/);
  const coverage = page.locator(".summary-panel > .status-grid");
  await expect(metadataValue(coverage, "Format")).toHaveText("OME-Zarr 0.5 · Zarr v3");
}

function card(page: Page, plate: string, address: string) {
  return page.getByTestId("well-selection").locator(".comparison-source-card")
    .filter({ hasText: plate })
    .filter({ has: page.getByText(address, { exact: true }) });
}

async function chooseSite(card: Locator, site: number) {
  const trigger = card.getByRole("button", { name: /^Site \d+, pane / });
  await trigger.click();
  await card.getByRole("radio", { name: new RegExp(`^Site ${site},`) }).click();
  await expect(trigger).toHaveText(`Site ${site}`);
}

async function openData(page: Page) {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.getByRole("link", { name: "Data", exact: true }).click();
}

async function browseFixtureFolder(page: Page) {
  await page.locator(".file-list li").filter({ hasText: "site-fixtures" })
    .getByRole("button", { name: "Open folder" }).click();
}

async function openFixtureFolder(page: Page) {
  await openData(page);
  await browseFixtureFolder(page);
}

async function openPlate(page: Page, name: string, label = plateLabels.get(name) ?? name) {
  await page.locator(".file-list li").filter({ has: page.getByText(name, { exact: true }) })
    .getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("heading", { level: 2, name: label, exact: true })).toBeVisible();
  const id = new URL(page.url()).searchParams.get("dataset");
  if (!id) throw new Error("Expected Data to identify the linked plate");
  return id;
}

async function addresses(page: Page, attribute?: "data-has-images" | "data-matches") {
  return page.getByRole("grid", { name: "Plate wells" })
    .locator(attribute ? `button[data-well][${attribute}="true"]` : "button[data-well]")
    .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-well")).sort());
}

async function expectMatches(page: Page, expected: string[]) {
  await expect.poll(() => addresses(page, "data-matches")).toEqual(expected);
}

function watchImageReads(page: Page) {
  const paths: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/wells\/|\/zarr\/|\/measurements?(?:\/|$)/.test(path)) paths.push(path);
  });
  return paths;
}

async function expectLinkPaths(link: Locator, expected: string[]) {
  await expect.poll(async () => {
    const href = await link.getAttribute("href");
    return href ? parseViewerSearch(new URL(href, "http://localhost").search).sources
      .map((source) => source.path) : [];
  }).toEqual(expected);
}

async function horizontalPosition(cell: Locator) {
  return cell.evaluate((element) => {
    const grid = element.closest(".well-grid");
    if (!grid) throw new Error("Expected a cell inside the plate grid");
    const cellBounds = element.getBoundingClientRect();
    const gridBounds = grid.getBoundingClientRect();
    return cellBounds.left >= gridBounds.left - 1 && cellBounds.right <= gridBounds.right + 1;
  });
}

async function expectFinderLayout(page: Page, finder: Locator, width: number) {
  const control = (name: string) => finder.getByRole("combobox", { name, exact: true });
  const controls = finder.getByRole("combobox");
  const more = finder.locator("summary");
  const disclosure = more.locator("..");
  await expect(finder.getByRole("heading", { name: "Find treatments", exact: true })).toBeVisible();
  await expect(finder.getByText(/wells match/)).toHaveCount(0);
  await expect(finder.getByRole("status")).toHaveCount(0);
  await expect(more).toHaveText("More filters");
  await expect(disclosure).not.toHaveAttribute("open", "");
  await expect(controls).toHaveCount(primaryTreatmentFilters.length);

  await controls.first().focus();
  for (const [index, name] of primaryTreatmentFilters.entries()) {
    await expect(controls.nth(index)).toHaveAccessibleName(name);
    await expect(control(name)).toBeFocused();
    await page.keyboard.press("Tab");
  }
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("open", "");
  await expect(controls).toHaveCount(primaryTreatmentFilters.length + secondaryTreatmentFilters.length);
  for (const name of secondaryTreatmentFilters) {
    await page.keyboard.press("Tab");
    await expect(control(name)).toBeFocused();
  }
  for (const label of ["Image availability", "Secondary field"]) {
    await expect(finder.getByText(label, { exact: true })).toHaveCount(0);
  }

  const boxes = await controls.evaluateAll((elements) => elements.map((element) => {
    const { left, right, top } = element.getBoundingClientRect();
    return { left, right, top };
  }));
  const panel = await finder.boundingBox();
  if (!panel) throw new Error("Expected a visible treatment finder");
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(width + 1);
  for (const [index, box] of boxes.entries()) {
    expect(box.left).toBeGreaterThanOrEqual(panel.x);
    expect(box.right).toBeLessThanOrEqual(panel.x + panel.width + 1);
    if (index === 0) continue;
    const previous = boxes[index - 1];
    if (Math.abs(box.top - previous.top) <= 1) expect(box.left).toBeGreaterThan(previous.left);
    else expect(box.top).toBeGreaterThan(previous.top);
  }
  if (width === 1440) {
    expect(boxes[1].top).toBeCloseTo(boxes[0].top, 0);
    expect(boxes[2].top).toBeCloseTo(boxes[0].top, 0);
    expect(boxes[3].top).toBeGreaterThan(boxes[0].top);
    expect(boxes[4].top).toBeCloseTo(boxes[3].top, 0);
  }

  await more.press("Space");
  await expect(more).toBeFocused();
  await expect(disclosure).not.toHaveAttribute("open", "");
  await expect(controls).toHaveCount(primaryTreatmentFilters.length);
}

for (const width of [1440, 720]) {
  test(`shows all physical wells and reaches both column edges at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const reads = watchImageReads(page);
    await openFixtureFolder(page);
    await openPlate(page, u2os);
    await expectCuratedPlateRows(page, u2os);

    const metadata = page.getByTestId("plate-metadata");
    const acquisition = acquisitionDetails(metadata);
    const acquisitionToggle = acquisition.locator("summary");
    await expect(acquisitionToggle).toBeVisible();
    await expect(acquisition).not.toHaveAttribute("open", "");
    await acquisitionToggle.press("Enter");
    await expect(acquisition.getByRole("term")).toHaveText(["Sites per well", "Site layout"]);
    await expect(metadataValue(acquisition, "Sites per well")).toHaveText("5");
    const siteLayout = metadataValue(acquisition, "Site layout");
    await expect(siteLayout).toContainText("Centre and four corners");
    await expect(siteLayout).toContainText("0.640846 mm along each axis");
    await expect(acquisition.getByRole("listitem")).toHaveCount(0);
    await acquisitionToggle.press("Enter");

    const coverage = page.locator(".summary-panel > .status-grid");
    await expect(coverage.locator("dt")).toHaveText(["Format", "Annotated wells", "Imaged wells", "Metadata only"]);
    await expect(coverage.locator("dd")).toHaveText(["OME-Zarr 0.5 · Zarr v3", "4", "3", "2"]);
    const grid = page.getByRole("grid", { name: "Plate wells" });
    await expect(grid.locator("[data-plate-row]")).toHaveText(rows384);
    await expect(grid.locator("[data-plate-column]")).toHaveText(columns384);
    await expect(grid.locator("[data-empty-well]")).toHaveCount(379);
    const first = grid.locator('[data-empty-well="A01"]');
    const last = grid.locator('[data-empty-well="P24"]');
    await expect(first).toHaveText("");
    await expect(last).toHaveText("");
    await expect(first).not.toHaveAttribute("tabindex", /.+/);
    await expect(first).not.toHaveAttribute("data-matches", /.+/);
    await expect(well(page, "A1")).toHaveCount(0);
    await expect(well(page, "P24")).toHaveCount(0);
    await expect.poll(() => horizontalPosition(first)).toBe(true);
    if (width === 1440) await expect.poll(() => horizontalPosition(last)).toBe(true);

    await first.click();
    await expect(page.getByTestId("open-selected")).toHaveCount(0);
    expect(reads).toEqual([]);

    await well(page, "C14").click();
    const wellFacts = metadata.locator(".well-metadata-grid");
    const cellLine = wellFacts.getByText("U2OS", { exact: true });
    await expect(cellLine).toBeVisible();
    await expect(cellLine).toHaveCSS("font-weight", "400");
    await expect(wellFacts.getByText("Dexamethasone · 0.083333 µM", { exact: true })).toBeVisible();
    await expect(wellFacts.getByText("No MoA class", { exact: true })).toBeVisible();
    await expect(metadataValue(wellFacts, "Well seeding density")).toHaveText("400 cells/well");
    await expect(metadataValue(wellFacts, "Well passage")).toHaveCount(0);
    await expect(metadata.getByText("Additional annotations", { exact: true })).toHaveCount(0);
    await metadata.getByText("Biological annotation", { exact: true }).press("Enter");
    await expect(metadata.getByText("Glucocorticoid receptor agonist", { exact: true })).toBeVisible();
    await chooseSite(card(page, u2os, "C14"), 5);
    const beforeInspection = reads.length;
    if (width === 720) {
      await grid.focus();
      await expect(grid).toBeFocused();
      await grid.press("ArrowRight");
      await expect.poll(() => grid.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
      await grid.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
      await expect.poll(() => horizontalPosition(last)).toBe(true);
      await last.click();
      await grid.evaluate((element) => { element.scrollLeft = 0; });
      await expect.poll(() => horizontalPosition(first)).toBe(true);
    }
    await well(page, "C13").press("Enter");
    await expect(page.getByTestId("plate-metadata")).toContainText("Aloxistatin");
    await expect(page.getByTestId("plate-metadata")).toContainText("No images available");
    await expect(acquisitionToggle).toBeVisible();
    await acquisitionToggle.press("Enter");
    await expect(metadataValue(acquisition, "Sites per well")).toHaveText("5");
    await expect(siteLayout).toContainText("0.640846 mm along each axis");
    await expect(page.getByLabel("Well color legend").getByText(/Metadata only$/)).toBeVisible();
    await expect(card(page, u2os, "C13")).toHaveCount(0);
    await expectLinkPaths(page.getByTestId("open-selected"), ["C14_s5.zarr"]);
    await expectMatches(page, allU2os);
    expect(reads).toHaveLength(beforeInspection);
    await disconnect(page);
  });
}

test("inspects the plate union with a full tray and opens the image-only well", async ({ page }) => {
  const reads = watchImageReads(page);
  await openFixtureFolder(page);
  await openPlate(page, u2os);
  await expect(well(page, "B18")).toBeEnabled({ timeout: 5000 });
  await expect.poll(() => addresses(page)).toEqual(allU2os);
  await expect.poll(() => addresses(page, "data-has-images")).toEqual(["C14", "C15", "C16"]);
  await expect(well(page, "B15")).toHaveCount(0);
  await expect(page.getByRole("grid", { name: "Plate wells" }).locator('[data-empty-well="B17"]')).toBeVisible();
  await well(page, "C14").click();
  await chooseSite(card(page, u2os, "C14"), 5);
  await well(page, "C15").click();
  await chooseSite(card(page, u2os, "C15"), 3);

  await openPlate(page, ovcar);
  await well(page, "C13").click();
  await chooseSite(card(page, ovcar, "C13"), 2);
  await well(page, "C14").click();
  await chooseSite(card(page, ovcar, "C14"), 3);
  await openedPlate(page, u2os).click();
  await expect(well(page, "C16")).toBeDisabled();
  const compare = page.getByTestId("open-comparison");
  const paths = ["C14_s5.zarr", "C15_s3.zarr", "C13_s2.zarr", "C14_s3.zarr"];
  await expectLinkPaths(compare, paths);
  const count = reads.length;
  const details = page.getByTestId("plate-metadata");
  await well(page, "B18").press("Enter");
  await expect(details).toContainText("Kuramochi");
  await expect(details).toContainText("No images available");
  await well(page, "C13").click();
  await expect(well(page, "C13")).toHaveAccessibleDescription(/inspected/i);
  await expect(details).toContainText("Aloxistatin");
  await expect(details).toContainText("U2OS");
  await expect(details).toContainText("No images available");
  await expectLinkPaths(compare, paths);
  expect(reads).toHaveLength(count);

  await page.getByRole("button", { name: "Clear tray" }).click();
  await well(page, "C16").click();
  await expect(details).toContainText("Annotation unavailable");
  await chooseSite(card(page, u2os, "C16"), 2);
  const single = page.getByTestId("open-selected");
  await expectLinkPaths(single, ["C16_s2.zarr"]);
  await single.click();
  await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60000 });
  await expect(page.getByTestId("viewer-source-facts").getByText("Cell line", { exact: true }))
    .toHaveCount(0);
  await disconnect(page);
});

test("restores metadata-only focus separately from the comparison tray", async ({ page }) => {
  const reads = watchImageReads(page);
  await openFixtureFolder(page);
  await openPlate(page, u2os);
  await well(page, "C14").click();
  await chooseSite(card(page, u2os, "C14"), 5);
  await well(page, "C15").click();
  await chooseSite(card(page, u2os, "C15"), 3);

  async function expectMetadataOnlyFocus() {
    await expect(well(page, "C13")).toHaveAccessibleDescription(/inspected/i);
    const metadata = page.getByTestId("plate-metadata");
    await expect(metadata).toContainText("Aloxistatin");
    await expect(metadata).toContainText("No images available");
    await expect(card(page, u2os, "C13")).toHaveCount(0);
  }

  const beforeInspection = reads.length;
  await well(page, "C13").click();
  await expectMetadataOnlyFocus();
  await chooseSite(card(page, u2os, "C14"), 2);
  const compare = page.getByTestId("open-comparison");
  const pair = ["C14_s2.zarr", "C15_s3.zarr"];
  await expectLinkPaths(compare, pair);
  expect(reads).toHaveLength(beforeInspection);

  await page.reload();
  await expectMetadataOnlyFocus();
  await expectLinkPaths(compare, pair);
  expect(reads.slice(beforeInspection).map((path) => path.split("/").at(-1)).sort())
    .toEqual(["C14", "C15"]);

  await compare.click();
  await expect(page.getByTestId("viewer-status")).toHaveText("Images ready", { timeout: 60000 });
  await page.goBack();
  await expectMetadataOnlyFocus();
  await expectLinkPaths(compare, pair);

  await card(page, u2os, "C14").getByRole("button", { name: /^Remove / }).click();
  await expectMetadataOnlyFocus();
  const single = page.getByTestId("open-selected");
  await expectLinkPaths(single, ["C15_s3.zarr"]);
  await single.click();
  await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60000 });
  await page.getByRole("link", { name: /Back to data/i }).click();
  await expectMetadataOnlyFocus();
  await expectLinkPaths(single, ["C15_s3.zarr"]);
  expect(reads.filter((path) => /\/wells\/C13$/.test(path))).toEqual([]);

  const beforeClear = reads.length;
  await page.getByRole("button", { name: "Clear tray" }).click();
  await expectMetadataOnlyFocus();
  await page.reload();
  await expectMetadataOnlyFocus();
  await expect(page.getByTestId("well-selection")).toHaveCount(0);
  expect(reads).toHaveLength(beforeClear);
  await disconnect(page);
});

for (const width of [1440, 720]) {
  test(`shares a keyboard-accessible treatment finder with a collapsed disclosure at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const reads = watchImageReads(page);
    const finder = page.getByRole("region", { name: "Well filters", exact: true });
    const clear = finder.getByRole("button", { name: "Clear filters", exact: true });
    const criteria = (name: string) => finder.getByRole("combobox", { name, exact: true });
    const select = (name: string, label: string) => criteria(name).selectOption({ label });
    const lines = criteria("Cell line");
    const compound = criteria("Compound");
    const dose = criteria("Dose (µM)");
    const control = criteria("Control status");
    const more = finder.locator("summary");
    const details = page.getByTestId("plate-metadata");

    await openData(page);
    await openPlate(page, "test_plate");
    await expectCuratedPlateRows(page, "test_plate");
    const acquisition = acquisitionDetails(details);
    const acquisitionToggle = acquisition.locator("summary");
    await expect(acquisitionToggle).toBeVisible();
    await expect(acquisition).not.toHaveAttribute("open", "");
    await acquisitionToggle.press("Enter");
    const uppsalaAcquisition = [
      ["Plate model", "TIMED · Synthetic 4-well plate"],
      ["Time course", "6 timepoints · 60 min interval"],
      ["Sites per well", "2"],
      ["Site spacing", "0.8 × 0.8 mm"],
      ["Autofocus", "Yes"],
      ["Bottom offset", "0.5 mm"],
    ];
    await expect(acquisition.getByRole("term")).toHaveText(uppsalaAcquisition.map(([label]) => label));
    for (const [label, value] of uppsalaAcquisition) {
      await expect(metadataValue(acquisition, label)).toHaveText(value);
    }
    await expect(acquisition.getByRole("listitem")).toHaveText(
      [405, 505, 625].map((wavelength) => `Fluorescence ${wavelength} nm Ex`),
    );
    await acquisitionToggle.press("Enter");
    await expectFinderLayout(page, finder, width);
    await expect(lines.getByRole("option")).toHaveText(["All cell lines", "Synthetic cells"]);
    await expect(lines).toHaveValue("");
    await select("Cell line", "Synthetic cells");
    await expect(well(page, "A1")).toHaveClass(/well-highlighted/);
    await more.press("Enter");
    await dose.selectOption({ label: "1.25" });
    await more.press("Enter");
    await expect(more).toHaveText("More filters · 1.25 µM");
    await expect(dose).toBeHidden();
    await expect(compound).toHaveValue("");
    await expect(well(page, "A1")).toHaveClass(/well-highlighted/);
    await expect(well(page, "A2")).toHaveClass(/well-dimmed/);
    await well(page, "A1").press("Enter");
    await expect(details).toContainText("Compound Alpha · 1.25 µM");
    await expect(acquisitionToggle).toBeVisible();
    const biology = details.locator("details").filter({ hasText: "Biological annotation" });
    await biology.locator("summary").press("Enter");
    for (const [label, value] of [
      ["Treatment type", "compound"], ["MoA class", "AKT"], ["Target", "AKT1"],
      ["Pathway", "PI3K/Akt/mTOR"], ["Mechanism of action", "AKT inhibitor"],
    ]) {
      await expect(metadataValue(biology, label)).toHaveText(value);
    }
    await expect(details.getByText("Additional annotations", { exact: true })).toHaveCount(0);
    await expect(metadataValue(details, "Well passage")).toHaveCount(0);
    await expect(metadataValue(details, "Well seeding density")).toHaveCount(0);
    const experiment = details.locator("details").filter({ hasText: "Plate and experiment" });
    await experiment.locator("summary").press("Enter");
    await expect(metadataValue(experiment, "Plate passage")).toHaveText("1");
    await expect(metadataValue(experiment, "Plate seeding density")).toHaveText(/1[,\s]?200 cells\/well/);

    await browseFixtureFolder(page);
    await openPlate(page, u2os);
    await expectFinderLayout(page, finder, width);
    await expect(lines.getByRole("option")).toHaveText(["All cell lines", "Kuramochi", "U2OS"]);
    await expect(lines).toHaveValue("");
    await expectMatches(page, allU2os);

    const legend = page.getByLabel("Well color legend", { exact: true });
    const unreported = legend.getByText("No MoA class", { exact: true }).locator("i");
    await expect(unreported).toHaveCSS("background-color", await well(page, "C14").evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    ));
    await expect(legend.getByText(/Metadata only$/)).toBeVisible();
    await expect(well(page, "C13")).toHaveAccessibleDescription(/no images available/i);
    await expect(well(page, "C14")).toHaveAttribute("data-has-images", "true");
    await expect(legend.locator("i.control")).toBeVisible();

    const grid = page.getByRole("grid", { name: "Plate wells" });
    if (width === 720) {
      expect(await grid.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
      await grid.press("ArrowRight");
      await expect.poll(() => grid.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    }

    const readsBeforeFiltering = [...reads];
    await select("Cell line", "Kuramochi");
    await expectMatches(page, ["B18"]);
    await select("Cell line", "U2OS");
    await expectMatches(page, ["C13", "C14", "C15"]);
    await clear.press("Enter");
    await expect(lines).toBeFocused();
    await expect(lines).toHaveValue("");
    await expectMatches(page, allU2os);

    await expect(compound).toHaveValue("");
    await more.press("Enter");
    await dose.selectOption({ label: "0.083333" });
    await expectMatches(page, ["C13", "C14"]);
    await more.press("Enter");
    await expect(more).toHaveText("More filters · 0.083333 µM");
    await expect(dose).toBeHidden();
    await expectMatches(page, ["C13", "C14"]);
    await compound.selectOption({ label: "Aloxistatin · 0.083333 µM" });
    await expectMatches(page, ["C13"]);
    await well(page, "C13").press("Enter");
    await expect(details).toContainText("Aloxistatin");
    await expect(details).toContainText("No images available");
    await expect(details.getByText("Additional annotations", { exact: true })).toHaveCount(0);
    await expect(details.getByText("CHEMBL63440", { exact: true })).toHaveCount(0);
    await expect(card(page, u2os, "C13")).toHaveCount(0);
    await clear.press("Enter");
    await expectMatches(page, allU2os);
    await expect(more).toHaveText("More filters");
    await expect(details).toContainText("Aloxistatin");

    await more.press("Enter");
    await dose.selectOption({ label: "0" });
    await control.selectOption({ label: "Treated" });
    await expectMatches(page, []);
    await control.selectOption({ label: "Control" });
    await expectMatches(page, ["C15"]);
    await more.press("Enter");
    await expect(more).toHaveText("More filters · 0 µM · Control");
    await expect(control).toBeHidden();
    await expectMatches(page, ["C15"]);
    await more.press("Enter");
    await expect(dose.locator("option:checked")).toHaveText("0");
    await expect(control.locator("option:checked")).toHaveText("Control");
    await more.press("Enter");
    await clear.press("Enter");
    await expect(lines).toBeFocused();
    await expect(more).toHaveText("More filters");
    await expectMatches(page, allU2os);
    await select("MoA class", "No MoA class");
    await expectMatches(page, ["B18", "C13", "C14"]);
    expect(reads).toEqual(readsBeforeFiltering);

    await openPlate(page, ovcar);
    await expect(lines.getByRole("option")).toHaveText(["All cell lines", "Kuramochi", "OVCAR3"]);
    await expect(criteria("MoA class")).toHaveValue("");
    await expectMatches(page, ["C13", "C14"]);
    await expect(legend.getByText("TUB", { exact: true })).toHaveCount(0);
    await expect(unreported).toBeVisible();
    await select("Cell line", "OVCAR3");
    await expectMatches(page, ["C13"]);
    await select("Cell line", "Kuramochi");
    await expectMatches(page, ["C14"]);
    await select("MoA class", "No MoA class");
    await expectMatches(page, ["C14"]);
    await well(page, "C14").click();
    await expect(details).toContainText("0.083333 µM");
    await expect(details).not.toContainText("0.0833333 µM");

    await openedPlate(page, "test_plate").click();
    await expect(lines.getByRole("option")).toHaveText(["All cell lines", "Synthetic cells"]);
    await expect(lines).toHaveValue("");
    await disconnect(page);
  });
}

test("ignores an older plate response when a newly selected plate finishes first", async ({ page }) => {
  await openFixtureFolder(page);
  const id = await openPlate(page, ovcar);
  await openPlate(page, u2os);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const routeMatch = `**/backend/api/datasets/${id}/metadata`;
  await page.route(routeMatch, async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  try {
    const request = page.waitForRequest(routeMatch);
    await openedPlate(page, ovcar).click();
    await request;
    await openedPlate(page, u2os).click();
    await expect.poll(() => addresses(page)).toEqual(allU2os);
    const olderResponse = page.waitForResponse(routeMatch);
    release();
    await olderResponse;
    await expect(page.getByRole("heading", { level: 2, name: "P1.U2OS", exact: true })).toBeVisible();
    await expect.poll(() => addresses(page)).toEqual(allU2os);
    await well(page, "C13").click();
    await expect(page.getByTestId("plate-metadata")).toContainText("Aloxistatin");
  } finally {
    release();
  }
  await disconnect(page);
});

test("opens the exact image field when plate annotations are unavailable", async ({ page }) => {
  await openFixtureFolder(page);
  await page.route(/\/backend\/api\/datasets\/[^/]+\/metadata$/, (route) =>
    route.fulfill({ json: { available: false, plate: null, wells: [] } }));
  await openPlate(page, u2os);
  await expect(well(page, "C14")).toBeEnabled();
  await expect(well(page, "C13")).toHaveCount(0);
  await expect(page.getByRole("grid", { name: "Plate wells" }).locator('[data-empty-well="P24"]')).toBeVisible();
  await well(page, "C14").click();
  await expect(page.getByTestId("plate-metadata")).toContainText("Annotation unavailable");
  await chooseSite(card(page, u2os, "C14"), 5);
  const single = page.getByTestId("open-selected");
  await expectLinkPaths(single, ["C14_s5.zarr"]);
  await single.click();
  await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60000 });
  await disconnect(page);
});

test("keeps valid fields open after annotation validation fails in Data, direct, and comparison views", async ({ page, browserErrors }) => {
  browserErrors.allow(/server responded with a status of 422/, "The annotations and a later summary fail validation");
  browserErrors.allow(/server responded with a status of 401/, "The test checks that an authentication failure still stops the viewer");
  browserErrors.allow(/server responded with a status of 404/, "The test removes the selected image metadata for the final load");
  await openFixtureFolder(page);
  await openPlate(page, ovcar);
  const datasetId = await openPlate(page, u2os);
  await openedPlate(page, ovcar).click();
  const detail = `Opera annotations for ${u2os} contain duplicate well 'C13'`;
  const datasetRoute = `**/backend/api/datasets/${datasetId}`;
  let metadataStatus = 422;
  await page.route(`${datasetRoute}/metadata`, (route) => route.fulfill({
    status: metadataStatus,
    json: { detail: metadataStatus === 422 ? detail : "Authorization required" },
  }));

  await openedPlate(page, u2os).click();
  await expect(page.getByRole("alert")).toContainText(detail);
  await expect(well(page, "C13")).toHaveCount(0);
  await well(page, "C14").click();
  await expect(page.getByTestId("plate-metadata")).toContainText("Annotation unavailable");
  await chooseSite(card(page, u2os, "C14"), 5);
  const single = page.getByTestId("open-selected");
  await expectLinkPaths(single, ["C14_s5.zarr"]);
  const href = await single.getAttribute("href");
  if (!href) throw new Error("Missing direct viewer link");
  const direct = new URL(href, page.url()).href;
  const status = page.getByTestId("viewer-status");
  const warning = page.getByTestId("viewer-annotation-warning");
  const facts = page.getByTestId("viewer-source-facts");

  async function expectSingle() {
    await expect(status).toHaveText("Image ready", { timeout: 60_000 });
    await expect(warning).toContainText("Plate annotations unavailable");
    await expect(warning).toContainText(detail);
    await expect(facts.getByText("C14", { exact: true })).toBeVisible();
    await expect(facts.getByText("5", { exact: true })).toBeVisible();
    await expect(facts.getByText("Cell line", { exact: true })).toHaveCount(0);
  }

  await single.click();
  await expectSingle();
  await page.goBack();
  await openedPlate(page, ovcar).click();
  await well(page, "C13").click();
  await chooseSite(card(page, ovcar, "C13"), 2);
  const comparison = page.getByTestId("open-comparison");
  await expectLinkPaths(comparison, ["C14_s5.zarr", "C13_s2.zarr"]);
  await comparison.click();
  await expect(status).toHaveText("Images ready", { timeout: 60_000 });
  await expect(warning.locator("p")).toHaveCount(1);
  await expect(warning).toContainText(detail);
  await expect(facts.nth(1).getByText("DMSO", { exact: true })).toBeVisible();
  await expect(facts.nth(1).getByText("OVCAR3", { exact: true })).toBeVisible();

  await page.goto(direct);
  await expectSingle();

  metadataStatus = 401;
  await page.goto(direct);
  await expect(status).toHaveText("Viewer failed");
  await expect(page.getByRole("alert")).toContainText("Authorization required");
  await expect(warning).toHaveCount(0);

  metadataStatus = 422;
  const summaryRoute = `${datasetRoute}/summary`;
  await page.route(summaryRoute, (route) => route.fulfill({
    status: 422, json: { detail: "Invalid image summary" },
  }));
  await page.goto(direct);
  await expect(status).toHaveText("Viewer failed");
  await expect(page.getByRole("alert")).toContainText("Invalid image summary");
  await page.unroute(summaryRoute);

  await page.route(`**/backend/zarr/${datasetId}/C14_s5.zarr/zarr.json`, (route) => route.fulfill({
    status: 404, json: { detail: "Missing image metadata" },
  }));
  await page.goto(direct);
  await expect(status).toHaveText("Viewer failed");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(warning).toContainText(detail);
  await disconnect(page);
});

test("preserves an explicit Opera link name after reload", async ({ page }) => {
  await openFixtureFolder(page);
  const defaultEntry = openedPlate(page, u2os);
  if (await defaultEntry.count()) {
    await defaultEntry.locator("..").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(defaultEntry).toHaveCount(0);
  }
  const name = "October follow-up plate";
  const registry = "**/backend/api/datasets";
  await page.route(registry, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON() as { path: string };
    return route.continue({ postData: { ...body, name } });
  });
  await openPlate(page, u2os, name);
  await page.unroute(registry);
  await page.reload();
  await expect(page.getByRole("heading", { level: 2, name, exact: true })).toBeVisible();
  await expect(well(page, "C14")).toBeEnabled();
  await openedPlate(page, name).locator("..").getByRole("button", { name: "Remove", exact: true }).click();
  await expect(openedPlate(page, name)).toHaveCount(0);
  await disconnect(page);
});
