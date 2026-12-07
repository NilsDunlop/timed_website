import type { Locator, Page } from "@playwright/test";
import { parseViewerSearch } from "../../src/lib/viewerLink";
import { connect, disconnect, expect, test } from "./fixtures";

const ovcar = "KURA_OVCAR_48h_JUMP_CPDs";
const u2os = "KURA_U2OS_48h_JUMP_CPDs";
const centre = "Site 1, centre";
const upperLeft = "Site 2, upper left";
const upperRight = "Site 3, upper right";
const lowerLeft = "Site 4, lower left";
const lowerRight = "Site 5, lower right";

function fileEntry(page: Page, name: string) {
  return page.locator(".file-list li").filter({ has: page.getByText(name, { exact: true }) });
}

async function openPlate(page: Page, name: string) {
  await fileEntry(page, name).getByRole("button", { name: "Open", exact: true }).click();
  const heading = name === ovcar ? "P1.OVCAR" : name === u2os ? "P1.U2OS" : name;
  await expect(page.getByRole("heading", { level: 2, name: heading, exact: true })).toBeVisible();
}

async function openData(page: Page) {
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.getByRole("link", { name: "Data", exact: true }).click();
}

async function openSiteFixtures(page: Page) {
  await openData(page);
  await fileEntry(page, "site-fixtures").getByRole("button", { name: "Open folder" }).click();
}

function trayCard(page: Page, plate: string, well: string) {
  return page.getByTestId("well-selection").locator(".comparison-source-card")
    .filter({ hasText: plate })
    .filter({ has: page.getByText(well, { exact: true }) });
}

function trigger(card: Locator) {
  return card.getByRole("button", { name: /^Site \d+, pane [A-D], well / });
}

function picker(card: Locator) {
  return card.getByRole("dialog", { name: /^Choose a site for pane / });
}

function radio(card: Locator, name: string) {
  return picker(card).getByRole("radio", { name, exact: true });
}

async function openPicker(card: Locator, key?: "Enter" | "Space") {
  const control = trigger(card);
  if (key) await control.press(key);
  else await control.click();
  await expect(control).toHaveAttribute("aria-expanded", "true");
  await expect(picker(card)).toBeVisible();
}

async function expectClosed(card: Locator, site: number) {
  await expect(trigger(card)).toHaveText(`Site ${site}`);
  await expect(trigger(card)).toHaveAttribute("aria-expanded", "false");
  await expect(picker(card)).toBeHidden();
}

async function chooseSite(card: Locator, name: string) {
  await openPicker(card);
  await radio(card, name).locator("..").click();
  await expectClosed(card, Number(name.match(/^Site (\d+)/)?.[1]));
}

async function coordinates(choice: Locator) {
  return choice.evaluate((element) => {
    const bounds = (element.closest("label") ?? element).getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  });
}

async function trayBounds(page: Page) {
  return page.getByTestId("well-selection").locator(".comparison-source-card, .comparison-action")
    .evaluateAll((elements) => elements.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x + window.scrollX, y: y + window.scrollY, width, height };
    }));
}

async function expectPickerInViewport(card: Locator) {
  await expect.poll(() => picker(card).evaluate((element) => {
    const box = element.getBoundingClientRect();
    return box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight;
  })).toBe(true);
}

function viewerFields(href: string) {
  return parseViewerSearch(new URL(href, "http://localhost").search).sources;
}

async function expectLinkPaths(link: Locator, paths: string[]) {
  await expect(link).toHaveAttribute("href", /\/view\?/);
  await expect.poll(async () => {
    const href = await link.getAttribute("href");
    return href ? viewerFields(href).map((field) => field.path) : [];
  }).toEqual(paths);
}

function viewerSite(facts: Locator) {
  return facts.getByRole("term").filter({ hasText: /^Site$/ }).locator("..").locator("dd");
}

function observeDataRequests(page: Page) {
  const fieldLists: string[] = [];
  const otherReads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/api\/datasets\/[^/]+\/wells\//.test(path)) fieldLists.push(path);
    if (/\/zarr\/|\/measurements(?:\/|$)/.test(path)) otherReads.push(path);
  });
  return { fieldLists, otherReads };
}

for (const width of [1440, 720]) {
  test(`spatial choices use stored sites and restore an exact field at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route(/\/backend\/api\/datasets\/[^/]+\/wells\/C1[45]$/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, fields: body.fields.toReversed() } });
    });
    const requests = observeDataRequests(page);
    await openSiteFixtures(page);
    await openPlate(page, u2os);
    const annotationOnly = page.getByRole("button", { name: "Well C13", exact: true });
    await expect(annotationOnly).toBeEnabled();
    await annotationOnly.click();
    await expect(page.getByTestId("plate-metadata")).toContainText("No images available");
    await expect(page.getByTestId("open-selected")).toHaveCount(0);
    expect(requests.fieldLists).toEqual([]);

    await page.getByRole("button", { name: "Well C14", exact: true }).click();
    const card = trayCard(page, u2os, "C14");
    await expectClosed(card, 1);
    await expect(trigger(card)).toHaveAccessibleName("Site 1, pane A, well C14");
    await trigger(card).scrollIntoViewIfNeeded();
    const closedBounds = await trayBounds(page);
    await openPicker(card, "Enter");
    await expect(radio(card, centre)).toBeChecked();
    await expect(radio(card, centre)).toBeFocused();
    await expect.poll(() => trayBounds(page)).toEqual(closedBounds);
    await expectPickerInViewport(card);
    const [middle, topLeft, topRight, bottomLeft, bottomRight] = await Promise.all(
      [centre, upperLeft, upperRight, lowerLeft, lowerRight].map((name) => coordinates(radio(card, name))),
    );
    expect(topLeft.x).toBeLessThan(middle.x);
    expect(topLeft.y).toBeLessThan(middle.y);
    expect(topRight.x).toBeGreaterThan(middle.x);
    expect(topRight.y).toBeLessThan(middle.y);
    expect(bottomLeft.x).toBeLessThan(middle.x);
    expect(bottomLeft.y).toBeGreaterThan(middle.y);
    expect(bottomRight.x).toBeGreaterThan(middle.x);
    expect(bottomRight.y).toBeGreaterThan(middle.y);

    const open = page.getByTestId("open-selected");
    await expectLinkPaths(open, ["C14_s1.zarr"]);
    await radio(card, centre).press("ArrowRight");
    await expect(radio(card, upperLeft)).toBeChecked();
    await expect(radio(card, upperLeft)).toBeFocused();
    await expect(radio(card, upperLeft).locator("..")).toHaveCSS("outline-style", "solid");
    await expect(trigger(card)).toHaveText("Site 2");
    await expectLinkPaths(open, ["C14_s2.zarr"]);
    await radio(card, upperLeft).press("Enter");
    await expectClosed(card, 2);
    await expect(trigger(card)).toBeFocused();
    await expect.poll(() => trayBounds(page)).toEqual(closedBounds);

    await openPicker(card, "Space");
    await expect(radio(card, upperLeft)).toBeFocused();
    await radio(card, upperLeft).press("ArrowLeft");
    await radio(card, centre).press("ArrowLeft");
    await expect(radio(card, lowerRight)).toBeChecked();
    await radio(card, lowerRight).press("Escape");
    await expectClosed(card, 5);
    await expect(trigger(card)).toBeFocused();
    await expectLinkPaths(open, ["C14_s5.zarr"]);

    await openPicker(card, "Enter");
    await radio(card, lowerRight).press("Tab");
    await expectClosed(card, 5);
    await expect(card.getByRole("button", { name: /^Remove / })).toBeFocused();
    await openPicker(card);
    await expect(radio(card, lowerRight)).toBeFocused();
    await trigger(card).click();
    await expectClosed(card, 5);
    await expect(trigger(card)).toBeFocused();
    await openPicker(card);
    const outside = page.getByRole("button", { name: "Selection help" });
    await outside.click();
    await expectClosed(card, 5);
    await expect(outside).toBeFocused();
    await chooseSite(card, upperLeft);
    await expectLinkPaths(open, ["C14_s2.zarr"]);
    await chooseSite(card, lowerRight);
    await expectLinkPaths(open, ["C14_s5.zarr"]);
    await expect.poll(() => trayBounds(page)).toEqual(closedBounds);
    expect(requests.fieldLists.map((path) => path.split("/").at(-1))).toEqual(["C14"]);
    expect(requests.otherReads).toEqual([]);

    await open.click();
    await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60_000 });
    await expect(viewerSite(page.getByTestId("viewer-source-facts"))).toHaveText("5");
    await page.reload();
    await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60_000 });
    expect(viewerFields(page.url()).map((field) => field.path)).toEqual(["C14_s5.zarr"]);
    await expect(viewerSite(page.getByTestId("viewer-source-facts"))).toHaveText("5");
    await page.goBack();
    await expectClosed(card, 5);
    await expectLinkPaths(open, ["C14_s5.zarr"]);

    await page.getByRole("button", { name: "Well C14", exact: true }).click();
    await page.getByRole("button", { name: "Well C15", exact: true }).click();
    const sparse = trayCard(page, u2os, "C15");
    await expectClosed(sparse, 1);
    await openPicker(sparse, "Enter");
    await expect(radio(sparse, centre)).toBeChecked();
    await expect(picker(sparse).getByRole("radio")).toHaveCount(4);
    await expect(radio(sparse, upperLeft)).toHaveCount(0);
    const [sparseCentre, sparseUpperRight, sparseLowerLeft, sparseLowerRight] = await Promise.all(
      [centre, upperRight, lowerLeft, lowerRight].map((name) => coordinates(radio(sparse, name))),
    );
    expect(sparseUpperRight.x).toBeGreaterThan(sparseCentre.x);
    expect(sparseUpperRight.y).toBeLessThan(sparseCentre.y);
    expect(sparseLowerLeft.x).toBeLessThan(sparseCentre.x);
    expect(sparseLowerLeft.y).toBeGreaterThan(sparseCentre.y);
    expect(sparseLowerRight.x).toBeGreaterThan(sparseCentre.x);
    expect(sparseLowerRight.y).toBeGreaterThan(sparseCentre.y);
    const sparseOrder = [centre, upperRight, lowerLeft, lowerRight, centre, upperRight];
    for (const [index, name] of sparseOrder.slice(1).entries()) {
      await radio(sparse, sparseOrder[index]).press("ArrowRight");
      await expect(radio(sparse, name)).toBeChecked();
      await expect(radio(sparse, name)).toBeFocused();
    }
    await radio(sparse, upperRight).press("Enter");
    await expectClosed(sparse, 3);
    await expectLinkPaths(open, ["C15_s3.zarr"]);
    await open.click();
    await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60_000 });
    await expect(viewerSite(page.getByTestId("viewer-source-facts"))).toHaveText("3");
    await disconnect(page);
  });
}

for (const count of [2, 4]) {
  test(`keeps each of ${count} Opera comparison panes on its own selected path`, async ({ page }) => {
    const requests = observeDataRequests(page);
    await openSiteFixtures(page);
    await openPlate(page, ovcar);
    await page.getByRole("button", { name: "Well C13", exact: true }).click();
    const ovcarC13 = trayCard(page, ovcar, "C13");
    await chooseSite(ovcarC13, upperLeft);
    if (count === 4) {
      await page.getByRole("button", { name: "Well C14", exact: true }).click();
      await chooseSite(trayCard(page, ovcar, "C14"), lowerLeft);
    }
    await openPlate(page, u2os);
    await page.getByRole("button", { name: "Well C14", exact: true }).click();
    const u2osC14 = trayCard(page, u2os, "C14");
    await chooseSite(u2osC14, lowerRight);
    if (count === 4) {
      await page.getByRole("button", { name: "Well C15", exact: true }).click();
      await chooseSite(trayCard(page, u2os, "C15"), upperRight);
    }
    const paths = count === 2
      ? ["C13_s2.zarr", "C14_s5.zarr"]
      : ["C13_s2.zarr", "C14_s4.zarr", "C14_s5.zarr", "C15_s3.zarr"];
    const compare = page.getByTestId("open-comparison");
    await expectLinkPaths(compare, paths);
    const original = viewerFields((await compare.getAttribute("href"))!);
    const controls = await page.getByTestId("well-selection").getByRole("button", { name: /^Site \d+, pane / })
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-controls")));
    expect(controls).toHaveLength(count);
    expect(controls).not.toContain(null);
    expect(new Set(controls).size).toBe(count);
    const closedBounds = await trayBounds(page);
    await openPicker(ovcarC13);
    await expect(radio(ovcarC13, upperLeft)).toBeChecked();
    const firstGroup = await radio(ovcarC13, upperLeft).getAttribute("name");
    await expect.poll(() => trayBounds(page)).toEqual(closedBounds);
    await openPicker(u2osC14);
    await expectClosed(ovcarC13, 2);
    await expect(page.getByRole("dialog", { name: /^Choose a site for pane / })).toHaveCount(1);
    await expect(radio(u2osC14, lowerRight)).toBeChecked();
    expect(await radio(u2osC14, lowerRight).getAttribute("name")).not.toBe(firstGroup);
    await expect.poll(() => trayBounds(page)).toEqual(closedBounds);
    await radio(u2osC14, upperRight).locator("..").click();
    await expectClosed(u2osC14, 3);
    await expectClosed(ovcarC13, 2);
    await expect.poll(() => trayBounds(page)).toEqual(closedBounds);
    const editedIndex = count === 2 ? 1 : 2;
    const updated = original.map((item, index) => index === editedIndex
      ? { ...item, path: "C14_s3.zarr" }
      : item,
    );
    await expectLinkPaths(compare, updated.map((field) => field.path));
    expect(viewerFields((await compare.getAttribute("href"))!)).toEqual(updated);

    if (count === 4) {
      await page.setViewportSize({ width: 720, height: 760 });
      await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
      const last = trayCard(page, u2os, "C15");
      await expectClosed(last, 3);
      await trigger(last).evaluate((element) => {
        element.scrollIntoView({ block: "end" });
        const { bottom } = element.getBoundingClientRect();
        window.scrollBy(0, bottom - window.innerHeight + 16);
      });
      const zoomedBounds = await trayBounds(page);
      await openPicker(last, "Enter");
      await expect(radio(last, upperRight)).toBeFocused();
      await expectPickerInViewport(last);
      await expect.poll(() => trayBounds(page)).toEqual(zoomedBounds);
      await radio(last, upperRight).press("Escape");
      await expect(trigger(last)).toBeFocused();
      await expectClosed(last, 3);
      await expect.poll(() => trayBounds(page)).toEqual(zoomedBounds);
      await expectLinkPaths(compare, updated.map((field) => field.path));
      await page.evaluate(() => { document.documentElement.style.removeProperty("zoom"); });
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    expect(requests.fieldLists).toHaveLength(count);
    expect(requests.otherReads).toEqual([]);

    await compare.click();
    await expect(page.getByTestId("viewer-status")).toHaveText("Images ready", { timeout: 60_000 });
    expect(viewerFields(page.url())).toEqual(updated);
    const panes = page.getByTestId("comparison-view");
    await expect(panes).toHaveAttribute("data-count", String(count));
    await expect(viewerSite(panes.getByTestId("viewer-source-facts"))).toHaveText(
      count === 2 ? ["2", "3"] : ["2", "4", "3", "3"],
    );
    await page.reload();
    await expect(page.getByTestId("viewer-status")).toHaveText("Images ready", { timeout: 60_000 });
    expect(viewerFields(page.url())).toEqual(updated);
    await page.goBack();
    await expectLinkPaths(compare, updated.map((field) => field.path));
    expect(viewerFields((await compare.getAttribute("href"))!)).toEqual(updated);
    await disconnect(page);
  });
}

test.describe("compact touch site picker", () => {
  test.use({ hasTouch: true, viewport: { width: 720, height: 760 } });

  test("opens and selects on touch without moving the card or issuing another request", async ({ page }) => {
    const requests = observeDataRequests(page);
    await openSiteFixtures(page);
    await openPlate(page, u2os);
    await page.getByRole("button", { name: "Well C14", exact: true }).tap();
    const card = trayCard(page, u2os, "C14");
    await expectClosed(card, 1);
    const bounds = await trayBounds(page);
    await trigger(card).tap();
    await expectPickerInViewport(card);
    await expect.poll(() => trayBounds(page)).toEqual(bounds);
    const target = await radio(card, upperLeft).locator("..").boundingBox();
    expect(target?.width).toBeGreaterThanOrEqual(44);
    expect(target?.height).toBeGreaterThanOrEqual(44);
    await radio(card, upperLeft).locator("..").tap();
    await expectClosed(card, 2);
    await expect.poll(() => trayBounds(page)).toEqual(bounds);
    await expectLinkPaths(page.getByTestId("open-selected"), ["C14_s2.zarr"]);
    expect(requests.fieldLists.map((path) => path.split("/").at(-1))).toEqual(["C14"]);
    expect(requests.otherReads).toEqual([]);
    await disconnect(page);
  });
});

test("keeps native zero-based paths and acquisition labels in the field list", async ({ page }) => {
  await openSiteFixtures(page);
  await openPlate(page, "native-sites");
  const grid = page.getByRole("grid", { name: "Plate wells" });
  await expect(grid.locator("[data-plate-row]")).toHaveText(["A"]);
  await expect(grid.locator("[data-plate-column]")).toHaveText(["1"]);
  await page.getByRole("button", { name: "Well A1", exact: true }).click();
  const list = page.getByRole("combobox", { name: /^Site for native-sites/ });
  await expect(list.getByRole("option")).toHaveText([
    /Site 0.*acquisition 7/,
    /Site 2.*acquisition 7/,
  ]);
  const open = page.getByTestId("open-selected");
  await expectLinkPaths(open, ["A/1/0"]);
  await list.selectOption("A/1/2");
  await expectLinkPaths(open, ["A/1/2"]);
  await open.click();
  await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60_000 });
  await expect(viewerSite(page.getByTestId("viewer-source-facts"))).toHaveText("2");
  await disconnect(page);
});

test("opens both Uppsala fields through its labelled two-site list", async ({ page }) => {
  await openData(page);
  await openPlate(page, "test_plate");
  const grid = page.getByRole("grid", { name: "Plate wells" });
  await expect(grid.locator("[data-plate-row]")).toHaveText(["A", "B"]);
  await expect(grid.locator("[data-plate-column]")).toHaveText(["1", "2"]);
  await page.getByRole("button", { name: "Well A1", exact: true }).click();
  const list = page.getByRole("combobox", { name: /^Site for test_plate/ });
  const open = page.getByTestId("open-selected");
  await expect(list.getByRole("option")).toHaveText(["Site 1", "Site 2"]);
  for (const site of [1, 2]) {
    const path = `A01_s${site}.zarr`;
    await list.selectOption(path);
    await expectLinkPaths(open, [path]);
    await open.click();
    await expect(page.getByTestId("viewer-status")).toHaveText("Image ready", { timeout: 60_000 });
    await expect(viewerSite(page.getByTestId("viewer-source-facts"))).toHaveText(String(site));
    if (site === 1) await page.goBack();
  }
  await disconnect(page);
});
