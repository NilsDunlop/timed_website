import { getChannelStats } from "@hms-dbmi/viv";

import type { ImageSummary, Loader, Source } from "./viewerSources";

export type ChannelState = {
  name: string;
  color: [number, number, number];
  visible: boolean;
  domain: [number, number];
  contrast: [number, number];
  displayOrder?: number;
};

type FieldChannel = {
  label: string;
  color?: string;
  window?: ImageSummary["channels"][number]["window"];
  active?: boolean;
  display_order?: number;
};

const MAX_AUTO_RASTER_PIXELS = 2048 ** 2;
const MAX_AUTO_SAMPLE_PIXELS = 65_536;
const INTEGER_DOMAINS: Record<string, [number, number]> = {
  Uint8: [0, 255],
  Uint16: [0, 65535],
  Uint32: [0, 4294967295],
  Int8: [-128, 127],
  Int16: [-32768, 32767],
  Int32: [-2147483648, 2147483647],
};

const fallbackColors: [number, number, number][] = [
  [0, 0, 255],
  [0, 255, 0],
  [255, 0, 0],
  [255, 255, 255],
  [255, 0, 255],
  [0, 255, 255],
];

function parseColor(value: string | null | undefined, index: number) {
  if (value && /^[0-9a-f]{6}$/i.test(value)) {
    return [
      Number.parseInt(value.slice(0, 2), 16),
      Number.parseInt(value.slice(2, 4), 16),
      Number.parseInt(value.slice(4, 6), 16),
    ] as [number, number, number];
  }
  return fallbackColors[index % fallbackColors.length];
}

/**
 * The `step` of a channel's contrast sliders. Integer data with a whole-valued
 * domain and window steps by 1, so every declared or measured value is a slider
 * position and the label, the slider and the rendered contrast agree. A step
 * derived from the domain would not: span / 1000 moves a declared start of 100
 * on the 0-65,535 domain to 131.07. Any other data accepts any value.
 */
export function contrastStep(
  dtype: string | undefined,
  channel: {
    readonly domain: readonly [number, number];
    readonly contrast: readonly [number, number];
  },
): 1 | "any" {
  const wholeValues = [...channel.domain, ...channel.contrast].every(Number.isInteger);
  return dtype !== undefined && Object.hasOwn(INTEGER_DOMAINS, dtype) && wholeValues ? 1 : "any";
}

export function axisSize(source: Source, axis: string): number {
  const index = Array.from(source.labels).indexOf(axis);
  return index >= 0 ? source.shape[index] ?? 1 : 1;
}

export function selectionFor(
  source: Source,
  channel: number,
  time: number,
  z: number,
): Record<string, number> {
  const values: Record<string, number> = {};
  for (const label of source.labels) {
    if (label === "x" || label === "y" || label === "_c") continue;
    if (label === "c") values[label] = channel;
    else if (label === "t") values[label] = time;
    else if (label === "z") values[label] = z;
    else values[label] = 0;
  }
  return values;
}

export function selectedOperaImage(image: ImageSummary, fieldChannels?: readonly FieldChannel[]): ImageSummary {
  if (!image.auto_contrast || !fieldChannels?.length) return image;
  return {
    ...image,
    channels: fieldChannels.map((channel) => ({
      name: channel.label,
      color: channel.color,
      window: channel.window,
      active: channel.active,
      display_order: channel.display_order,
    })),
  };
}

export function channelControlOrder(channels: readonly ChannelState[]): number[] {
  const rank = (index: number) => channels[index].displayOrder ?? channels.length + index;
  return channels.map((_channel, index) => index).sort((left, right) => rank(left) - rank(right));
}

function orderedLimits(low: number | null | undefined, high: number | null | undefined): [number, number] | null {
  return low != null && high != null && Number.isFinite(low) && Number.isFinite(high) && low < high
    ? [low, high]
    : null;
}

async function sampleAutoContrast(source: Source, index: number) {
  const width = axisSize(source, "x");
  const height = axisSize(source, "y");
  const selection = selectionFor(source, index, 0, 0);
  if (width * height <= MAX_AUTO_RASTER_PIXELS) return source.getRaster({ selection });
  // Large sources without a coarse enough level need only one bounded central tile.
  const tileSize = source.tileSize;
  if (!Number.isInteger(tileSize) || tileSize <= 0 || tileSize ** 2 > MAX_AUTO_RASTER_PIXELS) return null;
  return source.getTile({
    selection,
    x: Math.floor(width / 2 / tileSize),
    y: Math.floor(height / 2 / tileSize),
  });
}

async function operaContrast(source: Source, index: number, window: FieldChannel["window"]) {
  const dtypeDomain: [number, number] = INTEGER_DOMAINS[source.dtype] ?? [0, 1];
  const declaredDomain = orderedLimits(window?.min, window?.max);
  const declared = orderedLimits(window?.start, window?.end);
  if (declared) {
    const domain = declaredDomain ?? dtypeDomain;
    if (declared[0] >= domain[0] && declared[1] <= domain[1]) return { domain, contrast: declared };
  }

  try {
    const raster = await sampleAutoContrast(source, index);
    if (raster) {
      const pixels = raster.data;
      const size = Math.min(pixels.length, MAX_AUTO_SAMPLE_PIXELS);
      const sample = new Float64Array(size);
      // Vary the position within each bin to avoid repeatedly sampling the same image columns.
      const phaseStep = (Math.sqrt(5) - 1) / 2;
      let count = 0;
      for (let i = 0; i < size; i += 1) {
        const start = Math.floor(i * pixels.length / size);
        const end = Math.floor((i + 1) * pixels.length / size);
        const phase = (i * phaseStep) % 1;
        const value = pixels[start + Math.floor(phase * (end - start))];
        if (Number.isFinite(value)) sample[count++] = value;
      }
      if (count > 0) {
        // Viv's percentile selection mutates its input. The render cache keeps the original raster.
        const statistics = getChannelStats(sample.subarray(0, count));
        const contrast = orderedLimits(statistics.contrastLimits[0], statistics.contrastLimits[1]);
        if (contrast) {
          const domain: [number, number] = [
            Math.min(dtypeDomain[0], contrast[0]),
            Math.max(dtypeDomain[1], contrast[1]),
          ];
          return { domain, contrast };
        }
      }
    }
  } catch {
    // A failed sample still leaves an editable window for the source dtype.
  }
  return { domain: dtypeDomain, contrast: dtypeDomain };
}

export async function channelStates(
  loader: Loader,
  image: ImageSummary,
): Promise<ChannelState[]> {
  const source = loader.at(-1);
  if (!source) return [];
  const channelCount = Math.max(axisSize(source, "c"), image.channels.length, 1);
  const states: ChannelState[] = [];

  for (let index = 0; index < channelCount; index += 1) {
    const metadata = image.channels[index];
    const channel = {
      name: metadata?.name ?? "Channel " + String(index + 1),
      color: parseColor(metadata?.color, index),
      visible: metadata?.active ?? true,
      ...(metadata?.display_order != null ? { displayOrder: metadata.display_order } : {}),
    };
    if (image.auto_contrast) {
      states.push({ ...channel, ...await operaContrast(source, index, metadata?.window) });
      continue;
    }
    const minimum = metadata?.window?.min ?? 0;
    const maximum = metadata?.window?.max ?? 65535;
    let start = metadata?.window?.start;
    let end = metadata?.window?.end;
    let domain: [number, number] = [minimum, maximum];
    const declaredContrast: [number, number] | null =
      start != null && end != null ? [start, end] : null;

    if (declaredContrast == null) {
      try {
        const raster = await source.getRaster({
          selection: selectionFor(source, index, 0, 0),
        });
        const statistics = getChannelStats(raster.data.slice());
        domain = [statistics.domain[0], statistics.domain[1]];
        [start, end] = statistics.contrastLimits;
      } catch {
        start = minimum;
        end = maximum;
      }
    }

    states.push({
      ...channel,
      domain,
      contrast: declaredContrast ?? [start ?? domain[0], domain[1]],
    });
  }
  return states;
}
