const VIEW_LABELS = {
  Intensity: "Intensity",
  AreaShape: "Size and shape",
  RadialDistribution: "Radial distributions",
  Texture: "Texture",
  Colocalization: "Colocalization",
  Granularity: "Granularity",
  Neighbors: "Neighbours",
  Organization: "Organization",
  Count: "Count",
  "All families": "All measurements",
  Pinned: "Pinned",
} as const;

const LEGACY_FAMILY_LABELS: Record<string, string> = {
  Intensity: "Signal intensity",
  RadialDistribution: "Radial signal distribution",
  Texture: "Image texture",
  Colocalization: "Channel overlap and correlation",
  Neighbors: "Cell neighbors",
  Organization: "Golgi organization",
};

export function measurementViewLabel(view = "Intensity") {
  return Object.hasOwn(VIEW_LABELS, view) ? VIEW_LABELS[view as keyof typeof VIEW_LABELS] : view;
}

export function measurementFamilySearchText(family = "Intensity") {
  return [family, measurementViewLabel(family), LEGACY_FAMILY_LABELS[family]].join(" ");
}

export function measurementSignalLabel(signal: string) {
  return signal === "None" ? "Not channel-specific" : signal;
}

export function formatMeasurementValue(value: number, format?: string) {
  if (value !== 0 && Math.abs(value) < 0.001) return Number(value.toPrecision(4)).toString();
  const text = value.toFixed(4);
  return format === "area" || format === "count" ? text.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") : text;
}
