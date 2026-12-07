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
};

const additionalFilterKeys = new Set<keyof TreatmentFilterState>(["dose", "control"]);

export default function TreatmentFilters({ metadata, filters, onChange }: Props) {
  const choices = useMemo(() => treatmentFilterChoices(metadata), [metadata]);
  const cellLineSelect = useRef<HTMLSelectElement>(null);
  const primaryFilters = choices.filter(({ key }) => !additionalFilterKeys.has(key));
  const additionalFilters = choices.filter(({ key }) => additionalFilterKeys.has(key));
  const summaryParts = ["More filters"];

  for (const { key, options } of additionalFilters) {
    const option = options.find(({ value }) => value === filters[key]);
    if (!option) continue;
    if (key === "dose") {
      summaryParts.push(option.value === "null" ? "Dose not specified" : `${option.label} µM`);
    } else {
      summaryParts.push(option.label);
    }
  }

  function clearFilters() {
    onChange(EMPTY_TREATMENT_FILTERS);
    cellLineSelect.current?.focus();
  }

  function renderFilter({ key, label, all, options, testId }: (typeof choices)[number]) {
    return (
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
    );
  }

  return (
    <WellFilterPanel
      title="Find treatments"
      onClear={hasTreatmentFilters(filters) ? clearFilters : undefined}
    >
      <div className="metadata-filters treatment-filter-controls">
        {primaryFilters.map(renderFilter)}
      </div>
      <details className="treatment-filter-more">
        <summary>{summaryParts.join(" · ")}</summary>
        <div className="metadata-filters treatment-filter-controls">
          {additionalFilters.map(renderFilter)}
        </div>
      </details>
    </WellFilterPanel>
  );
}
