import { useMemo, useRef } from "react";

import {
  EMPTY_OPERA_FILTERS,
  exactDoseFilter,
  filterChoices,
  hasOperaFilters,
  populatedAnnotationFields,
  primaryOperaFilters,
  type OperaFilterState,
} from "../lib/operaWellFilters";
import {
  annotationValue,
  compoundDoseChoices,
  compoundDoseLabel,
  hasValue,
  METADATA_ONLY_LABEL,
  shown,
  type PlateMetadata,
} from "../lib/plateMetadata";
import WellFilterPanel from "./WellFilterPanel";
import "./OperaWellFilters.css";

type Props = {
  metadata: PlateMetadata;
  filters: OperaFilterState;
  onChange: (filters: OperaFilterState) => void;
  counts: { total: number; matching: number; imaged: number };
};

const emptyWells: NonNullable<PlateMetadata["wells"]> = [];
const imageOptions = [
  { value: "with-images", label: "With images" },
  { value: "without-images", label: METADATA_ONLY_LABEL },
];

export default function OperaWellFilters({ metadata, filters, onChange, counts }: Props) {
  const moreSummary = useRef<HTMLElement>(null);
  const wells = metadata.wells ?? emptyWells;
  const secondaryFields = useMemo(() => populatedAnnotationFields(metadata), [metadata]);
  const field = secondaryFields.find((candidate) => candidate.key === filters.secondaryField);
  const fieldLabel = field?.unit ? `${field.label} (${field.unit})` : field?.label;
  const useInput = field?.kind === "text" || field?.kind === "number";
  const secondaryChoices = useMemo(() => field && !useInput
    ? filterChoices(wells, (well) => annotationValue(well, field))
    : [], [field, useInput, wells]);
  const secondaryHasMissing = useInput && field != null &&
    wells.some((well) => !hasValue(annotationValue(well, field)));
  const choiceOptions = useMemo(() => {
    const dosesByCompound = new Map(compoundDoseChoices(wells, true).map(({ compound, doses }) => [compound, doses]));
    const compoundLabel: typeof shown = (value) => {
      const doses = typeof value === "string" ? dosesByCompound.get(value) : undefined;
      return compoundDoseLabel(shown(value), doses ?? [], true);
    };
    return new Map([...primaryOperaFilters, exactDoseFilter].map(({ key, get, format }) => [
      key, filterChoices(wells, get, key === "compound" ? compoundLabel : format),
    ]));
  }, [wells]);

  function update<Key extends keyof OperaFilterState>(key: Key, value: OperaFilterState[Key]) {
    onChange({ ...filters, [key]: value });
  }

  function setSecondary(fieldKey: string) {
    onChange({ ...filters, secondaryField: fieldKey, secondaryValue: "", secondaryMissing: false });
  }

  function renderChoices({ key, label, all }: (typeof primaryOperaFilters)[number]) {
    return (
      <label key={key} className={key === "compound" ? "opera-compound-filter" : undefined}>
        <span>{label}</span>
        <select aria-label={label} value={filters[key]} onChange={(event) => update(key, event.target.value)}>
          <option value="">{all}</option>
          {choiceOptions.get(key)?.map(({ value, label }) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
      </label>
    );
  }

  const activeDose = choiceOptions.get("dose")?.find(({ value }) => value === filters.dose);
  const activeImages = imageOptions.find(({ value }) => value === filters.images);
  const activeSecondary = useInput ? filters.secondaryValue.trim()
    : secondaryChoices.find(({ value }) => value === filters.secondaryValue)?.label;
  const collapsedFilters: { key: string; label: string; clear: () => void }[] = [];
  if (activeDose) {
    collapsedFilters.push({
      key: "dose",
      label: activeDose.value === "null" ? "Dose not specified" : `Dose ${activeDose.label} µM`,
      clear: () => update("dose", ""),
    });
  }
  if (activeImages) {
    collapsedFilters.push({ key: "images", label: activeImages.label, clear: () => update("images", "") });
  }
  if (field && (filters.secondaryMissing || activeSecondary)) {
    const value = filters.secondaryMissing ? "Not specified"
      : `${activeSecondary}${field.unit ? " " + field.unit : ""}`;
    collapsedFilters.push({
      key: "secondary",
      label: `${field.label} · ${value}`,
      clear: () => setSecondary(""),
    });
  }

  return (
    <WellFilterPanel
      title="Find treatments"
      className="opera-filter-panel"
      status={(
        <p role="status" className="muted" data-testid="opera-filter-results">
          {counts.matching} of {counts.total} wells match · {counts.imaged} with images
        </p>
      )}
      onClear={hasOperaFilters(filters) || filters.secondaryField ? () => onChange(EMPTY_OPERA_FILTERS) : undefined}
    >
      <div className="metadata-filters opera-filter-controls opera-primary-filters">
        {primaryOperaFilters.filter(({ key }) => key !== "cellLine" ||
          (choiceOptions.get(key)?.length ?? 0) > 1).map(renderChoices)}
      </div>

      <details className="opera-filter-more">
        <summary ref={moreSummary}>More filters</summary>
        <div className="metadata-filters opera-filter-controls">
          {renderChoices(exactDoseFilter)}
          <label>
            <span>Image availability</span>
            <select
              aria-label="Image availability"
              value={filters.images}
              onChange={(event) => update("images", event.target.value)}
            >
              <option value="">All wells</option>
              {imageOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>

          {secondaryFields.length > 0 && (
            <label>
              <span>Secondary field</span>
              <select
                aria-label="Secondary field"
                value={filters.secondaryField}
                onChange={(event) => setSecondary(event.target.value)}
              >
                <option value="">Choose a field</option>
                {secondaryFields.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
          )}

          {field && (useInput ? (
            <>
              {secondaryHasMissing && (
                <label>
                  <span>Match mode</span>
                  <select
                    aria-label="Match mode"
                    value={filters.secondaryMissing ? "missing" : "value"}
                    onChange={(event) => update("secondaryMissing", event.target.value === "missing")}
                  >
                    <option value="value">{field.kind === "text" ? "Contains text" : "Exact value"}</option>
                    <option value="missing">Not specified</option>
                  </select>
                </label>
              )}
              {!filters.secondaryMissing && (
                <label>
                  <span>{fieldLabel}</span>
                  <input
                    aria-label={fieldLabel}
                    type={field.kind === "number" ? "number" : "search"}
                    step={field.kind === "number" ? "any" : undefined}
                    value={filters.secondaryValue}
                    onChange={(event) => update("secondaryValue", event.target.value)}
                  />
                </label>
              )}
            </>
          ) : (
            <label>
              <span>{field.label}</span>
              <select
                aria-label={field.label}
                value={filters.secondaryValue}
                onChange={(event) => update("secondaryValue", event.target.value)}
              >
                <option value="">Any value</option>
                {secondaryChoices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          ))}
        </div>
      </details>
      {collapsedFilters.length > 0 && (
        <ul className="opera-collapsed-filters" aria-label="Active additional filters">
          {collapsedFilters.map(({ key, label, clear }) => (
            <li key={key}>
              <button
                type="button"
                className="secondary compact-button"
                aria-label={`Clear ${label} filter`}
                onClick={() => {
                  clear();
                  moreSummary.current?.focus();
                }}
              >
                {label} <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </WellFilterPanel>
  );
}
