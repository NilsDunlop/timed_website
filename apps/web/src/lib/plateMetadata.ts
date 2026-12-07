import type { components } from "./api/dataserver-schema";
import { wellIdFromPath } from "./fieldPath";

export type PlateMetadata = components["schemas"]["PlateMetadataResponse"];
export type WellMetadata = components["schemas"]["WellMetadataSummary"];
export type PlateMetadataLabels = components["schemas"]["PlateMetadataLabels"];
export type WellAnnotationField = NonNullable<PlateMetadata["annotation_fields"]>[number];
type WellAnnotationValue = string | number | boolean | null | undefined;

export const NO_MOA_CLASS_LABEL = "No MoA class";
export const METADATA_ONLY_LABEL = "Metadata only";

const operaPlateLabels = new Map([
  ["U2OS_48h_JUMP_CPDs", "P1.U2OS"],
  ["OVCAR_48h_JUMP_CPDs", "P1.OVCAR"],
]);

export function operaPlateLabel(plateId: string): string | undefined {
  return operaPlateLabels.get(plateId);
}

const wellFieldDefinitions = {
  well_type: { label: "Well type", kind: "categorical" },
  seeding_density_cells_per_well: { label: "Seeding density", kind: "number", unit: "cells/well" },
  target: { label: "Target", kind: "categorical" },
  pathway: { label: "Pathway", kind: "categorical" },
  mechanism_of_action: { label: "Mechanism of action", kind: "text" },
} as const;

const wellFields: WellAnnotationField[] = Object.entries(wellFieldDefinitions)
  .map(([key, definition]) => ({ key, ...definition }));

const defaultLabels: PlateMetadataLabels = {
  compound: "Compound",
  moa: "MOA",
  control: "Control",
};

export function shown(value: string | number | boolean | null | undefined): string {
  if (value == null || value === "") return "Not specified";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

export function hasValue(value: unknown): boolean {
  return value != null && value !== "";
}

export function metadataLabels(
  metadata: PlateMetadata | null | undefined,
): PlateMetadataLabels {
  return metadata?.labels ?? defaultLabels;
}

export function doseLabel(value: number | null | undefined, exact = false): string {
  if (value == null) return "Not specified";
  return (exact ? String(value) : value.toLocaleString(undefined, { maximumFractionDigits: 4 })) + " µM";
}

export function compoundDoseChoices(wells: readonly WellMetadata[], includeControls = false) {
  const compounds = new Map<string, Set<number>>();
  for (const well of wells) {
    if (!well.compound || (!includeControls && well.is_control)) continue;
    const doses = compounds.get(well.compound) ?? new Set<number>();
    if (well.dose_um != null) doses.add(well.dose_um);
    compounds.set(well.compound, doses);
  }
  return Array.from(compounds, ([compound, doses]) => ({
    compound,
    doses: Array.from(doses).sort((left, right) => left - right),
  })).sort((left, right) => left.compound.localeCompare(right.compound));
}

export function compoundDoseLabel(compound: string, doses: readonly number[], exact = false): string {
  if (doses.length === 0) return compound;
  return `${compound} · ${doses.map((dose) => doseLabel(dose, exact)).join(", ")}`;
}

export function hasOperaAnnotations(metadata: PlateMetadata | null | undefined): boolean {
  return metadata?.annotation_fields != null;
}

export function wellCellLine(
  metadata: PlateMetadata | null | undefined,
  well: WellMetadata | null | undefined,
): string | undefined {
  const cellLine = well?.cell_line?.trim();
  if (cellLine) return cellLine;
  if (!well && hasOperaAnnotations(metadata)) return undefined;
  return metadata?.plate?.cell_line?.trim() || undefined;
}

export function annotationFields(metadata: PlateMetadata | null): WellAnnotationField[] {
  return hasOperaAnnotations(metadata) ? [...wellFields, ...(metadata?.annotation_fields ?? [])] : [];
}

export function annotationValue(
  well: WellMetadata,
  field: WellAnnotationField,
): WellAnnotationValue {
  const { key } = field;
  if (Object.hasOwn(wellFieldDefinitions, key)) {
    return well[key as keyof typeof wellFieldDefinitions];
  }
  return well.annotations?.[key] ?? field.common_value;
}

export function annotationLabel(field: WellAnnotationField, value: WellAnnotationValue): string {
  return field.unit && hasValue(value) ? `${shown(value)} ${field.unit}` : shown(value);
}

export function canonicalWellAddress(value: string): string | undefined {
  const trimmed = value.trim();
  const match = /^([A-Za-z]+)(\d+)$/.exec(wellIdFromPath(trimmed) ?? trimmed);
  if (!match) return undefined;
  const column = match[2].replace(/^0+(?=\d)/, "");
  return match[1].toUpperCase() + column.padStart(2, "0");
}

export function findWellMetadata(
  metadata: PlateMetadata | null,
  selectedWell: string | undefined,
): WellMetadata | undefined {
  if (!selectedWell) return undefined;
  const canonical = canonicalWellAddress(selectedWell);
  if (!canonical) return undefined;
  return metadata?.wells?.find((well) => canonicalWellAddress(well.well) === canonical);
}
