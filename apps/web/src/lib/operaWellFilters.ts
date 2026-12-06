import {
  annotationFields,
  annotationValue,
  hasValue,
  NO_MOA_CLASS_LABEL,
  shown,
  type PlateMetadata,
  type WellAnnotationField,
  type WellMetadata,
} from "./plateMetadata";

export { hasOperaAnnotations } from "./plateMetadata";

type Scalar = string | number | boolean | null | undefined;

export type OperaFilterState = {
  cellLine: string;
  compound: string;
  dose: string;
  control: string;
  moa: string;
  images: string;
  secondaryField: string;
  secondaryValue: string;
  secondaryMissing: boolean;
};

export const EMPTY_OPERA_FILTERS: OperaFilterState = {
  cellLine: "",
  compound: "",
  dose: "",
  control: "",
  moa: "",
  images: "",
  secondaryField: "",
  secondaryValue: "",
  secondaryMissing: false,
};

type ChoiceFilterKey = "cellLine" | "compound" | "dose" | "control" | "moa";
type ChoiceFilter = {
  key: ChoiceFilterKey;
  label: string;
  all: string;
  get: (well: WellMetadata) => Scalar;
  format?: (value: Scalar) => string;
};

export const primaryOperaFilters: ChoiceFilter[] = [
  { key: "cellLine", label: "Cell line", all: "All cell lines", get: (well) => well.cell_line },
  { key: "compound", label: "Compound and dose", all: "All compounds", get: (well) => well.compound },
  {
    key: "moa",
    label: "MoA class",
    all: "All MoA classes",
    get: (well) => well.moa,
    format: (value) => hasValue(value) ? String(value) : NO_MOA_CLASS_LABEL,
  },
  {
    key: "control",
    label: "Control status",
    all: "All control statuses",
    get: (well) => well.is_control,
    format: (value) => value === true ? "Control" : value === false ? "Treated" : "Not specified",
  },
];

export const exactDoseFilter: ChoiceFilter = {
  key: "dose", label: "Dose (µM)", all: "All doses", get: (well) => well.dose_um,
};

const choiceFilters = [...primaryOperaFilters, exactDoseFilter];

function choiceKey(value: Scalar): string {
  return JSON.stringify(hasValue(value) ? value : null) ?? "null";
}

export function filterChoices(
  wells: readonly WellMetadata[],
  get: (well: WellMetadata) => Scalar,
  format = shown,
): { value: string; label: string }[] {
  const distinct = new Map(wells.map((well) => {
    const value = get(well);
    return [choiceKey(value), value];
  }));
  return [...distinct]
    .sort(([, a], [, b]) => {
      if (!hasValue(a)) return 1;
      if (!hasValue(b)) return -1;
      if (typeof a === "number" && typeof b === "number") return a - b;
      return format(a).localeCompare(format(b), undefined, { numeric: true });
    })
    .map(([value, raw]) => ({ value, label: format(raw) }));
}

export function populatedAnnotationFields(metadata: PlateMetadata | null): WellAnnotationField[] {
  const wells = metadata?.wells ?? [];
  return annotationFields(metadata)
    .filter((field) => wells.some((well) => hasValue(annotationValue(well, field))))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function hasOperaFilters(filters: OperaFilterState): boolean {
  return Boolean(filters.images || choiceFilters.some(({ key }) => filters[key]) ||
    (filters.secondaryField && (filters.secondaryValue.trim() || filters.secondaryMissing)));
}

type FilterWell = { annotation?: WellMetadata; hasImages: boolean };

export function operaWellMatcher(metadata: PlateMetadata | null, filters: OperaFilterState) {
  const activeChoices = choiceFilters.filter(({ key }) => filters[key]);
  const secondary = annotationFields(metadata).find((field) => field.key === filters.secondaryField);
  const query = filters.secondaryValue.trim();
  const useSecondary = secondary != null && (filters.secondaryMissing || query !== "");

  return ({ annotation, hasImages }: FilterWell): boolean => {
    if (filters.images === "with-images" && !hasImages) return false;
    if (filters.images === "without-images" && hasImages) return false;
    if (!annotation) return activeChoices.length === 0 && !useSecondary;
    if (activeChoices.some(({ key, get }) => choiceKey(get(annotation)) !== filters[key])) return false;
    if (!useSecondary) return true;

    const value = annotationValue(annotation, secondary);
    if (filters.secondaryMissing) return !hasValue(value);
    if (secondary.kind === "text") {
      return typeof value === "string" && value.toLowerCase().includes(query.toLowerCase());
    }
    if (secondary.kind === "number") return typeof value === "number" && value === Number(query);
    return choiceKey(value) === query;
  };
}
