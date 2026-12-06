import { useMemo, useRef } from "react";

import type { PlateMetadata } from "../lib/plateMetadata";
import {
  EMPTY_TREATMENT_FILTERS,
  hasTreatmentFilters,
  treatmentFilterChoices,
  type TreatmentFilterState,
} from "../lib/treatmentFilters";
import WellFilterPanel from "./WellFilterPanel";
import "./TreatmentFilters.css";

type Props = {
  metadata: PlateMetadata;
  filters: TreatmentFilterState;
  onChange: (filters: TreatmentFilterState) => void;
  counts: { total: number; matching: number; imaged: number };
};

export default function TreatmentFilters({ metadata, filters, onChange, counts }: Props) {
  const choices = useMemo(() => treatmentFilterChoices(metadata), [metadata]);
  const cellLineSelect = useRef<HTMLSelectElement>(null);

  function clearFilters() {
    onChange(EMPTY_TREATMENT_FILTERS);
    cellLineSelect.current?.focus();
  }

  return (
    <WellFilterPanel
      title="Find treatments"
      className="treatment-filter-panel"
      status={(
        <p role="status" className="muted" data-testid="treatment-filter-results">
          {counts.matching} of {counts.total} wells match · {counts.imaged} with images
        </p>
      )}
      onClear={hasTreatmentFilters(filters) ? clearFilters : undefined}
    >
      <div className="metadata-filters treatment-filter-controls">
        {choices.map(({ key, label, all, options, testId }) => (
          <label key={key}>
            <span>{label}</span>
            <select
              ref={key === "cellLine" ? cellLineSelect : undefined}
              data-testid={testId}
              value={filters[key]}
              onChange={(event) => onChange({ ...filters, [key]: event.target.value })}
            >
              <option value="">{all}</option>
              {options.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </WellFilterPanel>
  );
}
