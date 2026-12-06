import { getChannelStats } from "@hms-dbmi/viv";
import { expect, test } from "@playwright/test";

import type { PlateMetadata } from "../../src/lib/plateMetadata";
import {
  channelControlOrder,
  channelStates,
  contrastStep,
  selectedOperaImage,
} from "../../src/lib/viewerChannels";
import { viewerSourceIdentity } from "../../src/lib/viewerSourceIdentity";
import type {
  ImageSummary,
  Loader,
  ViewerSourceState,
} from "../../src/lib/viewerSources";

type RasterRequest = { selection: Record<string, number> };

function fakeLoader(
  shape: number[],
  getRaster: (request: RasterRequest) => Promise<{ data: Uint16Array }>,
): { loader: Loader; requests: RasterRequest[] } {
  const requests: RasterRequest[] = [];
  const source = {
    labels: ["t", "c", "y", "x"],
    shape,
    dtype: "Uint16",
    getRaster: (request: RasterRequest) => {
      requests.push(request);
      return getRaster(request);
    },
  };
  return { loader: [source] as unknown as Loader, requests };
}

function image(channels: ImageSummary["channels"]): ImageSummary {
  return {
    axes: [],
    channels,
    kind: "image",
    levels: [],
    name: "field",
    ome_zarr_version: "0.5",
    path: "A01_s1.zarr",
    zarr_format: 3,
  };
}

function viewerSource(path: string, metadata: PlateMetadata | null): ViewerSourceState {
  return {
    datasetId: "dataset",
    path,
    image: image([]),
    metadata,
    loader: [],
    readyKey: "",
  };
}

test("channelStates keeps a declared window and reads no pixels", async () => {
  const { loader, requests } = fakeLoader([1, 1, 4, 4], () =>
    Promise.reject(new Error("no pixels should be read")),
  );
  const states = await channelStates(
    loader,
    image([
      {
        name: "DNA",
        color: "0000FF",
        active: true,
        window: { min: 0, max: 27000, start: 101, end: 5250 },
      },
    ]),
  );

  expect(states).toEqual([
    { name: "DNA", color: [0, 0, 255], visible: true, domain: [0, 27000], contrast: [101, 5250] },
  ]);
  expect(requests).toEqual([]);
});

test("channelStates measures a channel without a window up to the domain maximum", async () => {
  // Distinct values, so the measured upper limit (a high percentile) is below the
  // maximum. getChannelStats reorders its input, so every call gets a copy.
  const pixels = Uint16Array.from({ length: 64 * 64 }, (_value, index) => index + 1);
  const { loader, requests } = fakeLoader([2, 2, 64, 64], () =>
    Promise.resolve({ data: pixels.slice() }),
  );
  const states = await channelStates(
    loader,
    image([{ name: "ER", color: null, active: false, window: null }]),
  );
  const statistics = getChannelStats(pixels.slice());
  const domain = [statistics.domain[0], statistics.domain[1]];
  const contrast = [statistics.contrastLimits[0], statistics.domain[1]];

  // Two source channels and one described channel: the second gets a fallback.
  expect(requests).toEqual([{ selection: { t: 0, c: 0 } }, { selection: { t: 0, c: 1 } }]);
  expect(states).toEqual([
    { name: "ER", color: [0, 0, 255], visible: false, domain, contrast },
    { name: "Channel 2", color: [0, 255, 0], visible: true, domain, contrast },
  ]);
  // The automatic path keeps its rule: contrast ends at the domain maximum, not at
  // the measured upper limit.
  expect(statistics.contrastLimits[1]).toBeLessThan(statistics.domain[1]);
});

test("channelStates falls back to the declared range when pixels cannot be read", async () => {
  const { loader } = fakeLoader([1, 1, 4, 4], () =>
    Promise.reject(new Error("tile failed")),
  );
  const states = await channelStates(
    loader,
    image([{ name: "AGP", color: "ff0019", active: true, window: { min: 100, max: 8000 } }]),
  );

  expect(states).toEqual([
    { name: "AGP", color: [255, 0, 25], visible: true, domain: [100, 8000], contrast: [100, 8000] },
  ]);
});

test("channelStates returns no channels for an empty loader", async () => {
  expect(await channelStates([], image([{ name: "DNA" }]))).toEqual([]);
});

test("Opera auto contrast uses both Viv limits and preserves the cached pixels", async () => {
  const pixels = Uint16Array.from({ length: 64 * 64 }, (_value, index) => 100 + index % 151);
  pixels[1024] = 65535;
  const original = pixels.slice();
  const { loader, requests } = fakeLoader([2, 1, 64, 64], async () => ({ data: pixels }));
  const states = await channelStates(loader, { ...image([{ name: "Alexa 488" }]), auto_contrast: true });

  expect(requests).toEqual([{ selection: { t: 0, c: 0 } }]);
  expect(states[0].contrast).toEqual(getChannelStats(original.slice()).contrastLimits);
  expect(states[0].contrast[1]).toBeLessThan(400);
  expect(pixels).toEqual(original);
});

test("Opera contrast sampling sees sparse columns that repeat at a fixed stride", async () => {
  const width = 1024;
  const pixels = Uint16Array.from({ length: width * width }, (_value, index) =>
    index % 128 === 0 ? 2000 : 100,
  );
  const { loader, requests } = fakeLoader([2, 1, width, width], async () => ({ data: pixels }));

  const states = await channelStates(loader, { ...image([{ name: "Alexa 488" }]), auto_contrast: true });

  expect(getChannelStats(pixels.slice()).contrastLimits).toEqual([100, 2000]);
  expect(states[0].contrast).toEqual([100, 2000]);
  expect(requests).toEqual([{ selection: { t: 0, c: 0 } }]);
});

test("Opera auto contrast keeps valid uint16 controls for zero, constant, and unreadable planes", async () => {
  const { loader } = fakeLoader([2, 3, 64, 64], async ({ selection }) => {
    if (selection.c === 2) throw new Error("Unavailable sample");
    return { data: new Uint16Array(64 * 64).fill(selection.c === 0 ? 0 : 140) };
  });
  const states = await channelStates(loader, { ...image([]), auto_contrast: true });
  expect(states.map(({ contrast }) => contrast)).toEqual([[0, 65535], [0, 65535], [0, 65535]]);
  expect(states.map(({ domain }) => domain)).toEqual([[0, 65535], [0, 65535], [0, 65535]]);
});

test("Opera field windows and control order leave the stored channel indexes intact", async () => {
  const { loader, requests } = fakeLoader([2, 3, 64, 64], async () => ({ data: new Uint16Array(4096) }));
  const summary = { ...image([{ name: "First field channel" }]), auto_contrast: true };
  const selected = selectedOperaImage(summary, [
    { label: "ChromaLIVE 488/650-760", color: "D64545", display_order: 3 },
    { label: "Brightfield", color: "FFFFFF", active: false, display_order: 2 },
    { label: "ChromaLIVE 640-650-760", color: "D64545", display_order: 4, window: { start: 112, end: 625 } },
  ]);
  const states = await channelStates(loader, selected);
  expect(channelControlOrder(states)).toEqual([1, 0, 2]);
  expect(states.map(({ name }) => name)).toEqual(["ChromaLIVE 488/650-760", "Brightfield", "ChromaLIVE 640-650-760"]);
  expect(states.map(({ visible, color }) => ({ visible, color }))).toEqual([
    { visible: true, color: [214, 69, 69] },
    { visible: false, color: [255, 255, 255] },
    { visible: true, color: [214, 69, 69] },
  ]);
  expect(states[2].contrast).toEqual([112, 625]);
  expect(requests).toEqual([{ selection: { t: 0, c: 0 } }, { selection: { t: 0, c: 1 } }]);
});

test("Opera contrast uses one central tile for a large coarsest level", async () => {
  const { loader, requests } = fakeLoader([2, 1, 6000, 5000], async () => ({ data: new Uint16Array(4096) }));
  const tileRequests: Array<RasterRequest & { x: number; y: number }> = [];
  Object.assign(loader[0], {
    tileSize: 512,
    getTile(request: RasterRequest & { x: number; y: number }) {
      tileRequests.push(request);
      return Promise.resolve({ data: new Uint16Array(4096) });
    },
  });
  await channelStates(loader, { ...image([{ name: "Alexa 488" }]), auto_contrast: true });
  expect(requests).toEqual([]);
  expect(tileRequests).toEqual([{ selection: { t: 0, c: 0 }, x: 4, y: 5 }]);
});

test("contrastStep puts every whole window value of integer data on the slider", () => {
  const timed = { domain: [0, 65535], contrast: [100, 65535] } as const;
  const cellHealthDna = { domain: [0, 27000], contrast: [292, 11552] } as const;
  for (const dtype of ["Uint8", "Uint16", "Uint32", "Int8", "Int16", "Int32"]) {
    expect(contrastStep(dtype, timed)).toBe(1);
  }
  expect(contrastStep("Uint16", cellHealthDna)).toBe(1);
  // Measured limits of integer data are pixel values, so they are whole too.
  expect(contrastStep("Uint16", { domain: [3, 4093], contrast: [17, 4093] })).toBe(1);
});

test("contrastStep accepts any value for other data and fractional windows", () => {
  expect(contrastStep("Float32", { domain: [0, 1], contrast: [0.1, 0.9] })).toBe("any");
  expect(contrastStep("Float64", { domain: [0, 65535], contrast: [100, 65535] })).toBe(
    "any",
  );
  expect(contrastStep("Uint16", { domain: [0, 65535], contrast: [100.5, 65535] })).toBe(
    "any",
  );
  expect(contrastStep("Uint16", { domain: [0.5, 65535], contrast: [100, 65535] })).toBe(
    "any",
  );
  expect(contrastStep(undefined, { domain: [0, 65535], contrast: [100, 65535] })).toBe(
    "any",
  );
});

test("viewerSourceIdentity describes legacy plate metadata", () => {
  const metadata: PlateMetadata = {
    available: true,
    plate: { plate_id: " PB100140_P2.1 " },
    wells: [
      { well: "C03", compound: " Staurosporine ", dose_um: 10, is_control: false },
      { well: "C04", is_control: true },
    ],
  };

  expect(viewerSourceIdentity(viewerSource("C03_s1.zarr", metadata))).toEqual({
    compoundLabel: "Compound",
    compound: "Staurosporine",
    concentration: "10 µM",
    cellLine: null,
    well: "C03",
    site: "1",
    plate: "PB100140_P2.1",
  });
  expect(viewerSourceIdentity(viewerSource("C04_s2.zarr", metadata))).toEqual({
    compoundLabel: "Compound",
    compound: "Control",
    concentration: "Not specified",
    cellLine: null,
    well: "C04",
    site: "2",
    plate: "PB100140_P2.1",
  });
  expect(viewerSourceIdentity(viewerSource("B/2/0", null))).toEqual({
    compoundLabel: "Compound",
    compound: "Not specified",
    concentration: "Not specified",
    cellLine: null,
    well: "B02",
    site: "0",
    plate: "Not specified",
  });
});

test("viewerSourceIdentity uses labelled metadata and hides a missing dose", () => {
  const metadata: PlateMetadata = {
    available: true,
    labels: { compound: "Gene", moa: "Perturbation", control: "Control" },
    plate: { plate_id: "SQ00014610" },
    wells: [
      { well: "A01", compound: "EMPTY", is_control: true },
      { well: "A02", compound: "TP53", dose_um: 10, is_control: false },
    ],
  };

  expect(viewerSourceIdentity(viewerSource("A01_s1.zarr", metadata))).toEqual({
    compoundLabel: "Gene",
    compound: "EMPTY",
    concentration: null,
    cellLine: null,
    well: "A01",
    site: "1",
    plate: "SQ00014610",
  });
  expect(viewerSourceIdentity(viewerSource("A02_s3.zarr", metadata)).concentration).toBe(
    "10 µM",
  );
});

test("viewerSourceIdentity uses the Opera series label independently of replicate", () => {
  const u2os: PlateMetadata = {
    available: true,
    plate: { plate_id: " U2OS_48h_JUMP_CPDs ", plate_replicate: 7 },
    annotation_fields: [],
    wells: [
      {
        well: "C14",
        compound: "Dexamethasone",
        dose_um: 0.083333,
        cell_line: "U2OS",
        is_control: false,
      },
      { well: "C15", cell_line: "Kuramochi", is_control: null },
    ],
  };
  const ovcar: PlateMetadata = {
    available: true,
    plate: { plate_id: "OVCAR_48h_JUMP_CPDs" },
    annotation_fields: [],
    wells: [{ well: "C13", compound: "DMSO", dose_um: 0, cell_line: "OVCAR3", is_control: true }],
  };

  expect(viewerSourceIdentity(viewerSource("C14_s5.zarr", u2os))).toMatchObject({
    plate: "P1.U2OS",
    cellLine: "U2OS",
    well: "C14",
    site: "5",
    concentration: "0.083333 µM",
  });
  expect(viewerSourceIdentity(viewerSource("C15_s1.zarr", u2os))).toMatchObject({
    plate: "P1.U2OS",
    cellLine: "Kuramochi",
  });
  expect(viewerSourceIdentity(viewerSource("C13_s2.zarr", ovcar))).toMatchObject({
    plate: "P1.OVCAR",
    cellLine: "OVCAR3",
    well: "C13",
    site: "2",
    concentration: "0 µM",
  });
});

test("viewerSourceIdentity keeps an unrecognised plate ID", () => {
  const metadata: PlateMetadata = {
    available: true,
    plate: { plate_id: "u2os_48h_JUMP_CPDs", plate_replicate: 1 },
    annotation_fields: [],
    wells: [{ well: "C14", cell_line: "U2OS", is_control: null }],
  };

  expect(viewerSourceIdentity(viewerSource("C14_s5.zarr", metadata))).toMatchObject({
    plate: "u2os_48h_JUMP_CPDs",
    cellLine: "U2OS",
  });
});
