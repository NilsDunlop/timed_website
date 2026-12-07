import {
  compoundDoseChoices,
  compoundDoseLabel,
  hasOperaAnnotations,
  hasValue,
  NO_MOA_CLASS_LABEL,
  shown,
  wellCellLine,
  type PlateMetadata,
  type WellMetadata,
} from "./plateMetadata";

type Scalar = string | number | boolean | null | undefined;

export const EMPTY_TREATMENT_FILTERS = {
  cellLine: "",
  compound: "",
  moa: "",
  dose: "",
  control: "",
};

export type TreatmentFilterState = typeof EMPTY_TREATMENT_FILTERS;

type FilterDefinition = {
  key: keyof TreatmentFilterState;
  label: string;
  all: string;
  get: (well: WellMetadata | undefined, metadata: PlateMetadata | null) => Scalar;
  format?: (value: Scalar) => string;
  testId?: string;
};

function treatmentCellLine(well: WellMetadata | undefined, metadata: PlateMetadata | null) {
  const recorded = wellCellLine(null, well);
  if (recorded || hasOperaAnnotations(metadata)) return recorded;
  const plateLine = wellCellLine(metadata, undefined);
  // Use the short display name for this recorded Uppsala plate value.
  return plateLine?.toLowerCase() === "u2os_cleo3" ? "U2OS" : plateLine;
}

const definitions: readonly FilterDefinition[] = [
  { key: "cellLine", label: "Cell line", all: "All cell lines", get: treatmentCellLine },
  { key: "compound", label: "Compound", all: "All compounds", get: (well) => well?.compound, testId: "compound-filter" },
  {
    key: "moa",
    label: "MoA class",
    all: "All MoA classes",
    get: (well) => well?.moa,
    format: (value) => hasValue(value) ? String(value) : NO_MOA_CLASS_LABEL,
    testId: "moa-filter",
  },
  { key: "dose", label: "Dose (µM)", all: "All doses", get: (well) => well?.dose_um },
  {
    key: "control",
    label: "Control status",
    all: "All control statuses",
    get: (well) => well?.is_control,
    format: (value) => value === true ? "Control" : value === false ? "Treated" : "Not specified",
    testId: "well-kind-filter",
  },
];

function choiceKey(value: Scalar): string {
  return JSON.stringify(hasValue(value) ? value : null);
}

export function treatmentFilterChoices(metadata: PlateMetadata) {
  const wells = metadata.wells ?? [];
  const opera = hasOperaAnnotations(metadata);
  const compoundLabels = new Map(compoundDoseChoices(wells, opera).map(({ compound, doses }) => [
    compound, compoundDoseLabel(compound, doses, opera),
  ]));

  return definitions.map(({ key, label, all, get, format = shown, testId }) => {
    const values = new Map<string, Scalar>();
    for (const well of wells) {
      const value = get(well, metadata);
      if (!opera && key === "compound" && (well.is_control || !hasValue(value))) continue;
      if (!opera && key === "moa" && !hasValue(value)) continue;
      values.set(choiceKey(value), value);
    }
    if (key === "cellLine" && wells.length === 0) {
      const plateLine = get(undefined, metadata);
      if (hasValue(plateLine)) values.set(choiceKey(plateLine), plateLine);
    }

    const options = [...values].sort(([, left], [, right]) => {
      if (!hasValue(left)) return 1;
      if (!hasValue(right)) return -1;
      if (typeof left === "number" && typeof right === "number") return left - right;
      return format(left).localeCompare(format(right), undefined, { numeric: true });
    }).map(([value, raw]) => ({
      value,
      label: key === "compound" && typeof raw === "string" ? compoundLabels.get(raw) ?? raw : format(raw),
    }));

    return { key, label, all, options, testId };
  });
}

export function hasTreatmentFilters(filters: TreatmentFilterState): boolean {
  return definitions.some(({ key }) => Boolean(filters[key]));
}

export function treatmentWellMatcher(metadata: PlateMetadata | null, filters: TreatmentFilterState) {
  const active = definitions.filter(({ key }) => filters[key]);
  return (well: WellMetadata | undefined) => active.every(({ key, get }) => {
    const value = get(well, metadata);
    return (well != null || hasValue(value)) && choiceKey(value) === filters[key];
  });
}
