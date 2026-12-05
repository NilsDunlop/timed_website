import { useCallback, useId, useRef, useState } from "react";

import { wellIdFromPath } from "../../lib/fieldPath";
import type { ViewerSourceState } from "../../lib/viewerSources";
import { formatMeasurementValue, measurementViewLabel } from "./measurementPresentation";
import type { MeasurementFeature, SourceMeasurements } from "./useMeasurements";

const catalogue: { column: MeasurementFeature; name: string }[] = [
  {
    column: "Nuc_Intensity_Mean_DNA",
    name: "Primary nucleus DNA mean (625 nm)",
  },
  {
    column: "Cell_Intensity_Mean_Actin",
    name: "Whole-cell Actin mean (505 nm)",
  },
];

type Props = {
  sources: readonly ViewerSourceState[];
  readings: ReadonlyMap<string, SourceMeasurements>;
  feature: MeasurementFeature;
  onFeatureChange: (feature: MeasurementFeature) => void;
  inspecting: boolean;
  onToggleInspect: () => void;
};

function exactIntensity(reading: SourceMeasurements["well" | "pick"]) {
  if (reading?.status !== "ready" || reading.value.status !== "measured") return undefined;
  const { value } = reading.value;
  if (value == null || Number(formatMeasurementValue(value)) === value) return undefined;
  return `Exact reading ${value} scaled intensity`;
}

function wellText(reading: SourceMeasurements["well"] | undefined): string {
  if (reading?.status === "loading") return "Loading well measurement…";
  if (reading?.status === "error") return "Well measurement could not be loaded";
  if (reading?.status === "ready") {
    const { status, value, n } = reading.value;
    if (status === "measured" && value != null) {
      const intensity = formatMeasurementValue(value);
      return n == null ? intensity : `${intensity} · n = ${n}`;
    }
    if (status === "no_contributors") return "No finite contributors · n = 0";
    if (status === "ambiguous") return "Ambiguous published well data";
  }
  return "No published well measurement";
}

function objectText(reading: SourceMeasurements | undefined): string {
  if (reading?.pick?.status === "loading") return "Loading object measurement…";
  if (reading?.pick?.status === "error") return "Object measurement could not be loaded";
  if (reading?.pick?.status === "ready") {
    const { status, label, value } = reading.pick.value;
    switch (status) {
      case "measured":
        if (value != null) return `${formatMeasurementValue(value)} · label ${label}`;
        return `No published measurement · label ${label}`;
      case "unmatched": return `No published measurement · label ${label}`;
      case "ambiguous": return `Ambiguous published measurements · label ${label}`;
      case "background": return "No object selected";
      case "incompatible_run": return "Object picking unavailable for this mask model";
      case "unavailable": return "Object picking unavailable";
    }
  }
  return reading?.well.status === "loading" ||
    (reading?.well.status === "ready" && reading.well.value.can_pick)
    ? "No object selected"
    : "Object picking unavailable";
}

export default function MeasurementsPanel({
  sources,
  readings,
  feature,
  onFeatureChange,
  inspecting,
  onToggleInspect,
}: Props) {
  const [search, setSearch] = useState<string | null>(null);
  const searchId = useId();
  const findButton = useRef<HTMLButtonElement>(null);
  const focusSearch = useCallback((input: HTMLInputElement | null) => input?.focus(), []);
  const query = search?.trim().toLowerCase() ?? "";
  const heading = measurementViewLabel("Intensity");
  const rows = catalogue.filter(({ name }) => name.toLowerCase().includes(query));
  const canPick = [...readings.values()].some(
    ({ well }) => well.status === "ready" && well.value.can_pick,
  );
  const object = feature === "Nuc_Intensity_Mean_DNA" ? "nucleus" : "cell";
  const sourceReadings = sources.map((source, index) => {
    const letter = "ABCD"[index];
    const well = wellIdFromPath(source.path);
    const reading = readings.get(source.readyKey);
    return {
      key: source.readyKey,
      letter,
      heading: ["Well", sources.length > 1 && letter, well].filter(Boolean).join(" "),
      reading,
      wellPrecision: exactIntensity(reading?.well),
      objectPrecision: exactIntensity(reading?.pick),
    };
  });

  return (
    <section className="subpanel stack measurements-panel" aria-label="Measurements" data-testid="measurements">
      <h3>Measurements</h3>
      <div id={searchId} hidden={search === null}>
        {search !== null && (
          <label className="measurement-search">
            Search measurements
            <input
              type="search"
              ref={focusSearch}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                setSearch(null);
                findButton.current?.focus();
              }}
            />
          </label>
        )}
      </div>
      <div className="measurement-catalogue">
        <table className="qc-data-table" aria-label={heading}>
          <thead><tr><th scope="col">{heading}</th></tr></thead>
          <tbody>
            {rows.map(({ column, name }) => (
              <tr key={column}>
                <td>
                  <button
                    type="button"
                    className={feature === column ? undefined : "secondary"}
                    aria-pressed={feature === column}
                    onClick={() => onFeatureChange(column)}
                  >
                    {name}
                  </button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td>No matching features</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="measurement-sources">
        {sourceReadings.map(({ key, letter, heading, reading, wellPrecision, objectPrecision }) => (
          <div key={key} className="measurement-source">
            <h4>{heading}</h4>
            <dl className="status-grid measurement-values">
              <div>
                <dt>Well median · pooled sites</dt>
                <dd aria-live="polite" data-testid={`measurement-well-${letter}`}
                  aria-description={wellPrecision} title={wellPrecision}>{wellText(reading?.well)}</dd>
              </div>
              <div>
                <dt>Selected {object}</dt>
                <dd aria-live="polite" data-testid={`measurement-object-${letter}`}
                  aria-description={objectPrecision} title={objectPrecision}>{objectText(reading)}</dd>
              </div>
            </dl>
          </div>
        ))}
      </div>
      <details>
        <summary>Measurement details</summary>
        <dl className="status-grid measurement-values">
          <div><dt>Export</dt><dd>CellProfiler</dd></div>
          <div><dt>Column</dt><dd>{feature}</dd></div>
          <div><dt>Population</dt><dd>all</dd></div>
          <div><dt>Scale</dt><dd>Raw intensity divided by 65,535 (0–1)</dd></div>
        </dl>
      </details>
      <div className="measurement-tools">
        <div className="measurement-actions">
          <button
            type="button"
            className={inspecting ? undefined : "secondary"}
            aria-pressed={inspecting}
            disabled={!canPick && !inspecting}
            onClick={onToggleInspect}
          >
            Inspect {object}
          </button>
          <button
            type="button"
            className="secondary measurement-find"
            aria-expanded={search !== null}
            aria-controls={searchId}
            ref={findButton}
            onClick={() => setSearch(search === null ? "" : null)}
          >
            Find feature
          </button>
        </div>
        {inspecting && canPick && <p className="measurement-instruction">Click a {object} in the image.</p>}
      </div>
    </section>
  );
}
