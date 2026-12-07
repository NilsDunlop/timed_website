import type { Locator, Page } from "@playwright/test";

import type { Summary } from "../../src/lib/viewerSources";
import { connect, disconnect, expect, test } from "./fixtures";

const labels = [
  "Alexa 488",
  "Alexa 568",
  "Brightfield",
  "ChromaLIVE 488/650-760",
  "ChromaLIVE 640-650-760",
] as const;
type Channel = (typeof labels)[number];

// Match the centre of each circle in scripts/site_stores.py, away from its edge.
const points = {
  green: [16, 16],
  amber: [32, 32],
  red488: [48, 16],
  red640: [16, 48],
  brightfield: [48, 48],
  background: [32, 16],
};

async function samples(page: Page, canvas: Locator) {
  const screenshot = await canvas.screenshot();
  return page.evaluate(async ({ encoded, points }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${encoded}`;
    await image.decode();
    const target = document.createElement("canvas");
    target.width = image.width;
    target.height = image.height;
    const context = target.getContext("2d");
    if (!context) throw new Error("2D canvas is unavailable");
    context.drawImage(image, 0, 0);

    // The square fixture starts centred with Viv's half-step fit margin.
    const scale = Math.min(image.width, image.height) / (64 * Math.SQRT2);
    const entries = Object.entries(points).map(([name, [x, y]]) => {
      const screenX = Math.round(image.width / 2 + (x - 32) * scale);
      const screenY = Math.round(image.height / 2 + (y - 32) * scale);
      const patch = context.getImageData(screenX - 2, screenY - 2, 5, 5).data;
      const rgb = [0, 0, 0].map((_, component) => {
        const values = Array.from({ length: 25 }, (_, index) => patch[4 * index + component]);
        return values.sort((left, right) => left - right)[12];
      });
      return [name, rgb];
    });
    return Object.fromEntries(entries) as Record<keyof typeof points, number[]>;
  }, { encoded: screenshot.toString("base64"), points });
}

function isDark(rgb: number[]) {
  return Math.max(...rgb) < 16;
}

function isRed(rgb: number[]) {
  return rgb[0] > 130 && rgb[0] > 2 * rgb[1] && Math.abs(rgb[1] - rgb[2]) < 8;
}

test("Opera opens with painted fluorescence and routes each display control to its stored plane", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let reorderedSummary = false;
  await page.route(/\/backend\/api\/datasets\/[^/]+\/summary$/, async (route) => {
    const response = await route.fetch();
    const summary: Summary = await response.json();
    if (summary.kind !== "plate" || summary.name !== "KURA_OVCAR_48h_JUMP_CPDs.zarr" || !summary.first_image) {
      await route.fulfill({ response });
      return;
    }
    reorderedSummary = true;
    const first_image = { ...summary.first_image, channels: summary.first_image.channels.toReversed() };
    await route.fulfill({ response, json: { ...summary, first_image } });
  });
  await connect(page, "local-datasets", { dataset: "timed" });
  await page.getByRole("link", { name: "Data", exact: true }).click();
  const fileList = page.locator(".file-list li");
  await fileList.filter({ hasText: "site-fixtures" }).getByRole("button", { name: "Open folder" }).click();
  for (const [plate, well] of [["OVCAR", "C13"], ["U2OS", "C14"]]) {
    const name = `KURA_${plate}_48h_JUMP_CPDs`;
    await fileList.filter({ has: page.getByText(name, { exact: true }) })
      .getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByRole("heading", { level: 2, name: `P1.${plate}`, exact: true })).toBeVisible();
    await page.getByRole("button", { name: `Well ${well}`, exact: true }).click();
  }
  expect(reorderedSummary).toBe(true);
  await expect(page.getByTestId("open-comparison")).toHaveAttribute("href", /\/view\?/);
  await page.getByTestId("open-comparison").click();
  await expect(page.getByTestId("viewer-status")).toHaveText("Images ready", { timeout: 60_000 });

  const checkbox = (name: Channel) => page.getByRole("checkbox", { name, exact: true });
  const canvas = (index: number) => page.getByTestId("comparison-view")
    .locator(".comparison-view").nth(index).locator(".canvas-frame canvas");
  await expect(page.locator(".channel-control legend")).toHaveText([...labels]);
  for (const name of labels) {
    if (name === "Brightfield") await expect(checkbox(name)).not.toBeChecked();
    else await expect(checkbox(name)).toBeChecked();
  }

  async function expectComposite() {
    for (const index of [0, 1]) {
      await expect.poll(async () => {
        const rgb = await samples(page, canvas(index));
        return {
          green: rgb.green[1] > 150 && rgb.green[1] > 2 * rgb.green[0],
          amber: rgb.amber[0] > 150 && rgb.amber[1] > 100 && rgb.amber[2] < 16,
          bothRedPlanes: isRed(rgb.red488) && isRed(rgb.red640),
          darkInterior: isDark(rgb.background) && isDark(rgb.brightfield),
        };
      }, { message: `first-frame fluorescence and dark interior in pane ${index + 1}` })
        .toEqual({ green: true, amber: true, bothRedPlanes: true, darkInterior: true });
    }
  }

  await expectComposite();
  async function isolate(name: Channel) {
    await checkbox(name).check();
    for (const other of labels) {
      if (other !== name) await checkbox(other).uncheck();
    }
  }

  for (const [name, selected, other] of [
    ["ChromaLIVE 488/650-760", "red488", "red640"],
    ["ChromaLIVE 640-650-760", "red640", "red488"],
  ] as const) {
    await isolate(name);
    for (const index of [0, 1]) {
      await expect.poll(async () => {
        const rgb = await samples(page, canvas(index));
        return { selected: isRed(rgb[selected]), other: isDark(rgb[other]), background: isDark(rgb.background) };
      }, { message: `${name} isolation in pane ${index + 1}` })
        .toEqual({ selected: true, other: true, background: true });
    }
  }

  await checkbox("Brightfield").check();
  await expect(checkbox("ChromaLIVE 640-650-760")).toBeChecked();
  await expect(checkbox("ChromaLIVE 488/650-760")).not.toBeChecked();

  await isolate("Brightfield");
  await expect.poll(async () => {
    const rgb = await samples(page, canvas(0));
    const white = Math.min(...rgb.brightfield) > 160
      && Math.max(...rgb.brightfield) - Math.min(...rgb.brightfield) < 5;
    return { white, fluorescenceOff: isDark(rgb.green), background: isDark(rgb.background) };
  }).toEqual({ white: true, fluorescenceOff: true, background: true });

  await checkbox("Brightfield").uncheck();
  for (const name of labels) {
    if (name !== "Brightfield") await checkbox(name).check();
  }
  await expectComposite();
  const viewerAnnotations = page.getByTestId("plate-metadata").last();
  await viewerAnnotations.getByText("Additional annotations", { exact: true }).click();
  await expect(viewerAnnotations.getByText("CHEMBL1", { exact: true })).toBeVisible();
  await disconnect(page);
});
