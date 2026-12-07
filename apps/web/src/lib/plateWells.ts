import type { components } from "./api/dataserver-schema";
import { canonicalWellAddress, type WellMetadata } from "./plateMetadata";

type PlateSummary = components["schemas"]["PlateSummary"];
type ImageWell = components["schemas"]["WellSummary"];

export type PlateWellCoordinate = {
  address: string;
  row: string;
  column: string;
  image?: ImageWell;
  annotation?: WellMetadata;
  hasImages: boolean;
};

function columnKey(column: string): string {
  return column.replace(/^0+(?=\d)/, "");
}

function rowNumber(row: string): number {
  if (!/^[A-Za-z]+$/.test(row)) return NaN;
  return Array.from(row.toUpperCase()).reduce(
    (number, letter) => number * 26 + letter.charCodeAt(0) - 64,
    0,
  );
}

function rowLabel(number: number): string {
  let name = "";
  while (number > 0) {
    number--;
    name = String.fromCharCode(65 + (number % 26)) + name;
    number = Math.floor(number / 26);
  }
  return name;
}

function addAxisLabel(
  labels: string[],
  label: string,
  numberOf: (value: string) => number,
  labelAt: (number: number) => string,
): string[] {
  const number = numberOf(label);
  const known = labels.map(numberOf).filter(Number.isSafeInteger);
  const first = Math.min(...known);
  const last = Math.max(...known);
  let added = [label];
  if (Number.isSafeInteger(number) && number < first && first - number <= 96) {
    added = Array.from({ length: first - number }, (_, index) => labelAt(number + index));
  } else if (Number.isSafeInteger(number) && number > last && number - last <= 96) {
    added = Array.from({ length: number - last }, (_, index) => labelAt(last + index + 1));
  }
  // Keep the summary's existing order and gaps. Fill physical spacing only beyond its edges.
  const index = labels.findIndex((value) => numberOf(value) > numberOf(added[0]));
  labels.splice(index === -1 ? labels.length : index, 0, ...added);
  return added;
}

export function plateWellUnion(
  plate: PlateSummary | null,
  annotations: readonly WellMetadata[],
) {
  const rows = [...(plate?.rows ?? [])];
  const columns = [...(plate?.columns ?? [])];
  const physicalLayout = plate?.physical_layout === true;
  const rowLabels = new Map(rows.map((row) => [row.toUpperCase(), row]));
  const columnLabels = new Map(columns.map((column) => [columnKey(column), column]));
  const byAddress = new Map<string, PlateWellCoordinate>();
  if (!plate) return { rows, columns, physicalLayout, byAddress };

  for (const image of plate.wells) {
    const row = physicalLayout ? rowLabels.get(image.row.toUpperCase()) ?? image.row : image.row;
    const column = physicalLayout ? columnLabels.get(columnKey(image.column)) ?? image.column : image.column;
    const address = canonicalWellAddress(row + column) ?? row + column;
    byAddress.set(address, { address, row, column, image, hasImages: true });
  }

  for (const annotation of annotations) {
    const address = canonicalWellAddress(annotation.well);
    if (!address) continue;
    const existing = byAddress.get(address);
    if (existing) {
      existing.annotation = annotation;
      continue;
    }

    const rowKey = address.replace(/\d+$/, "");
    const colKey = columnKey(address.slice(rowKey.length));
    if (physicalLayout && (!rowLabels.has(rowKey) || !columnLabels.has(colKey))) continue;
    const row = rowLabels.get(rowKey) ?? rowKey;
    const column = columnLabels.get(colKey) ?? colKey;
    if (!rowLabels.has(rowKey)) {
      for (const added of addAxisLabel(rows, row, rowNumber, rowLabel)) {
        rowLabels.set(added.toUpperCase(), added);
      }
    }
    if (!columnLabels.has(colKey)) {
      for (const added of addAxisLabel(columns, column, Number, String)) {
        columnLabels.set(columnKey(added), added);
      }
    }
    byAddress.set(address, { address, row, column, annotation, hasImages: false });
  }
  return { rows, columns, physicalLayout, byAddress };
}
