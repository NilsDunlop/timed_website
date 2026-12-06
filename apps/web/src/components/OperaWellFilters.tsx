import { useMemo } from "react";

import {
  EMPTY_OPERA_FILTERS,
  filterChoices,
  hasOperaFilters,
  moaFilter,
  populatedAnnotationFields,
  primaryOperaFilters,
  type OperaFilterState,
} from "../lib/operaWellFilters";
import { annotationValue, hasValue, type PlateMetadata } from "../lib/plateMetadata";
import "./OperaWellFilters.css";

type Props = {
  metadata: PlateMetadata;
  filters: OperaFilterState;
  onChange: (filters: OperaFilterState) => void;
  counts: { total: number; matching: number; imaged: number };
};

const emptyWells: NonNullable<PlateMetadata["wells"]> = [];

export default function OperaWellFilters({ metadata, filters, onChange, counts }: Props) {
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
  const choiceOptions = useMemo(() => new Map([...primaryOperaFilters, moaFilter].map(({ key, get, format }) => [
    key, filterChoices(wells, get, format),
  ])), [wells]);

  function update<Key extends keyof OperaFilterState>(key: Key, value: OperaFilterState[Key]) {
    onChange({ ...filters, [key]: value });
  }

  function renderChoices({ key, label, all }: (typeof primaryOperaFilters)[number]) {
    return (
      <label key={key}>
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

  return (
    <section className="metadata-filter-panel opera-filter-panel stack" aria-label="Well filters">
      <div className="section-heading">
        <div>
          <h3>Filter wells</h3>
          <p role="status" className="muted" data-testid="opera-filter-results">
            {counts.matching} of {counts.total} wells match · {counts.imaged} with images
          </p>
        </div>
        {(hasOperaFilters(filters) || filters.secondaryField) && (
          <button type="button" className="text-button" onClick={() => onChange(EMPTY_OPERA_FILTERS)}>
            Clear filters
          </button>
        )}
      </div>

      <div className="metadata-filters opera-filter-controls">
        {primaryOperaFilters.map(renderChoices)}
      </div>

      <details className="opera-filter-more">
        <summary>More filters</summary>
        <div className="metadata-filters opera-filter-controls">
          {renderChoices(moaFilter)}
          <label>
            <span>Image availability</span>
            <select
              aria-label="Image availability"
              value={filters.images}
              onChange={(event) => update("images", event.target.value)}
            >
              <option value="">All wells</option>
              <option value="with-images">With images</option>
              <option value="without-images">No images</option>
            </select>
          </label>

          {secondaryFields.length > 0 && (
            <label>
              <span>Secondary field</span>
              <select
                aria-label="Secondary field"
                value={filters.secondaryField}
                onChange={(event) => onChange({
                  ...filters,
                  secondaryField: event.target.value,
                  secondaryValue: "",
                  secondaryMissing: false,
                })}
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
    </section>
  );
}
