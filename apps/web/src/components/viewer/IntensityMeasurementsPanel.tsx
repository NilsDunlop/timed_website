import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { ViewerSourceState } from "../../lib/viewerSources";
import MeasurementPins from "./MeasurementPins";
import { formatMeasurementValue, measurementSignalLabel, measurementViewLabel } from "./measurementPresentation";
import {
  INTENSITY_BLOCK_SIZE,
  INTENSITY_COMPARTMENTS,
  intensityCompartment,
  type IntensityFeature,
  type IntensityMeasurements,
  type MeasurementView,
  type NumericColumn,
  type NumericMeasure,
  type NumericOperation,
  type NumericOrder,
  type NumericUnitFilter,
} from "./useIntensityMeasurements";

type Props = {
  sources: readonly ViewerSourceState[];
  table: IntensityMeasurements;
  displayedTime: number | null;
  timeCount: number;
};

const unavailable: Record<string, string> = {
  absent: "—",
  ambiguous: "Ambiguous",
  background: "—",
  error: "Could not load",
  incompatible_run: "—",
  insufficient_controls: "Insufficient control wells",
  loading: "Loading…",
  missing_column: "No column",
  no_contributors: "No contributors",
  no_primary_nucleus: "No primary nucleus",
  null: "No value",
  revision_changed: "Reference changed. Reload viewer.",
  unavailable: "Unavailable",
  unmatched: "Unmatched",
  unselected: "—",
  unsupported: "Unsupported",
  well_revision_changed: "Well export changed. Reload viewer.",
};

const DMSO_HELP = "Median of DMSO well medians on this plate at this hour. Each contributing well counts once.";

function displayUnit(feature: IntensityFeature) {
  if (["scaled", "number", "ratio", "fraction", "count"].includes(feature.format)) return "";
  if (feature.format === "percent") return "%";
  return feature.unit.replace(/px\^([3-7])/g, (_, power: string) => `px${"³⁴⁵⁶⁷"[Number(power) - 3]}`);
}

type DisplayReading = { text: string; label?: string; precision?: string };

function measurementValue(
  reading: { status: string; value?: number | null } | string,
  feature: IntensityFeature,
): DisplayReading {
  if (typeof reading === "string") return { text: unavailable[reading] ?? "—" };
  if (reading.status !== "measured" || reading.value == null) return { text: unavailable[reading.status] ?? "—" };
  const value = formatMeasurementValue(reading.value, feature.format);
  return {
    text: value, label: `${value} ${feature.unit}`,
    precision: Number(value) === reading.value ? undefined : `Exact reading ${reading.value} ${feature.unit}`,
  };
}

type WellReading = ReturnType<IntensityMeasurements["wellReading"]>;
type DmsoReading = ReturnType<IntensityMeasurements["dmsoReading"]>;
type PaneReadings = {
  key: string;
  letter: string;
  well: WellReading;
  dmso: DmsoReading | undefined;
  excludesWell: boolean;
};

function contributorText(reading: WellReading) {
  if (reading === "loading") return "Loading object count…";
  if (typeof reading === "string" || reading.n == null) return "Object count unavailable";
  if (reading.n === 0) return "No contributing objects across sites (0)";
  const objects = reading.n === 1 ? "1 object" : `${reading.n} objects`;
  return `${objects} across sites`;
}

function controlContributorText(reading: DmsoReading, excludesWell: boolean) {
  if (reading === "loading") return "Loading control-well count…";
  if (typeof reading === "string" || reading.n_values == null) return "Control-well count unavailable";
  const relation = excludesWell ? "other " : "";
  const count = reading.n_values;
  const wells = reading.n_wells;
  if (wells != null && wells !== count) {
    const valuesLabel = `${count} contributing ${count === 1 ? "value" : "values"}`;
    const wellsLabel = `${wells} reported ${relation}control ${wells === 1 ? "well" : "wells"}`;
    return `${valuesLabel} from ${wellsLabel}`;
  }
  if (count === 0) return `No ${relation}control wells contributed (0)`;
  return `${count} ${relation}control ${count === 1 ? "well" : "wells"}`;
}

function differenceValue(
  reading: ReturnType<IntensityMeasurements["differenceReading"]>,
  feature: IntensityFeature,
  baseline: "well" | "DMSO",
): DisplayReading {
  if (typeof reading === "string" || reading.status !== "measured" || reading.value == null) {
    return measurementValue(reading, feature);
  }
  const sign = reading.value < 0 ? "−" : reading.value > 0 ? "+" : "";
  const magnitude = Math.abs(reading.value);
  const compact = formatMeasurementValue(magnitude, feature.format);
  const value = `${sign}${compact}`;
  return {
    text: `${value} vs ${baseline}`, label: `${value} ${feature.unit} vs ${baseline}`,
    precision: Number(compact) === magnitude ? undefined : `Exact difference ${sign}${magnitude} ${feature.unit} vs ${baseline}`,
  };
}

function ValueCell({ column, letter, value, difference }: {
  column: "well" | "object";
  letter?: string;
  value: ReturnType<typeof measurementValue>;
  difference?: ReturnType<typeof differenceValue>;
}) {
  const suffix = letter ? `-${letter}` : "";
  const secondary = difference && difference.text !== value.text ? difference : undefined;
  const precision = [value.precision, secondary?.precision].filter(Boolean).join(". ") || undefined;
  return (
    <td className="intensity-number" aria-label={secondary
      ? `${value.label ?? value.text}. ${secondary.label ?? secondary.text}` : value.label}
      aria-description={precision} title={precision}>
      <span data-testid={`measurement-${column}${suffix}`}>{value.text}</span>
      {secondary && (
        <span className="intensity-difference" data-testid={`measurement-${column}-difference${suffix}`}>{secondary.text}</span>
      )}
    </td>
  );
}

function FeatureRow({ feature, index, panes, hasDmso, columnCount, table, onRemovePin }: {
  feature: IntensityFeature;
  index: number;
  panes: readonly PaneReadings[];
  hasDmso: boolean;
  columnCount: number;
  table: IntensityMeasurements;
  onRemovePin: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const description = feature.description || feature.definition;
  const unit = displayUnit(feature);
  const object = table.objectReading(feature);
  const selectedValue = object === "incompatible_target" ? { text: `Inspect ${feature.join_target}` }
    : measurementValue(object, feature);
  const showDifferences = table.numeric.status !== "error" && table.numeric.status !== "revision_changed";
  const objectDifference = showDifferences && object !== "incompatible_target" && table.numeric.object.measure === "difference"
    ? differenceValue(table.differenceReading("object", feature), feature, "well") : undefined;
  const wellDifference = showDifferences && table.numeric.well.measure === "difference"
    ? differenceValue(table.differenceReading("well", feature), feature, "DMSO") : undefined;
  const pinned = table.pinnedIds.has(feature.id);
  const pinAction = pinned ? "Unpin feature" : "Pin feature";
  return (
    <>
      <tr data-feature-id={feature.id} data-testid={`measurement-feature-${feature.id}`}
        data-feature-block={Math.floor(index / INTENSITY_BLOCK_SIZE)}>
        <th scope="row" className="intensity-feature" aria-label={`${feature.label} · ${feature.id}`}>
          <button type="button" className="secondary intensity-feature-toggle" aria-label={`Description for ${feature.id}`}
            aria-expanded={expanded} aria-controls={detailId}
            aria-description={hasDmso
              ? "Includes the feature definition, contributing object counts, and DMSO control-well counts."
              : "Includes the feature definition and contributing object counts."}
            onClick={() => setExpanded(!expanded)}>
            <span><strong>{feature.label}</strong>
              {unit && <small className="intensity-feature-unit"> ({unit})</small>}
            </span>
          </button>
          <code>{feature.id}</code>
        </th>
        <td>{intensityCompartment(feature)}</td>
        <td aria-label={feature.signal === "None" ? measurementSignalLabel(feature.signal) : undefined}>
          {feature.signal === "None" ? "—" : measurementSignalLabel(feature.signal)}
        </td>
        {panes.map(({ key, letter, well, dmso }) => {
          const control = dmso === undefined ? null : measurementValue(dmso, feature);
          return (
            <Fragment key={key}>
              <ValueCell column="well" letter={letter} value={measurementValue(well, feature)}
                difference={table.activeSource?.readyKey === key ? wellDifference : undefined} />
              {control && (
                <td className="intensity-number intensity-dmso" data-testid={`measurement-dmso-${letter}`}
                  aria-label={control.label} aria-description={control.precision} title={control.precision}>
                  {control.text}
                </td>
              )}
            </Fragment>
          );
        })}
        <ValueCell column="object" value={selectedValue} difference={objectDifference} />
      </tr>
      <tr id={detailId} hidden={!expanded} className="intensity-feature-details"
        data-testid={`measurement-details-${feature.id}`}>
        {expanded && (
          <td colSpan={columnCount}>
            <div className="intensity-feature-detail-grid">
              <div>
                <strong>Description</strong>
                <p>{description}</p>
                {feature.method && <p><strong>Method and region</strong> {feature.method}</p>}
                {feature.availability && <p><strong>Availability</strong> {feature.availability}</p>}
                {description !== feature.definition && (
                  <details className="measurement-export-definition">
                    <summary>Export definition</summary>
                    <p>{feature.definition}</p>
                  </details>
                )}
              </div>
              <div className="intensity-feature-contributors">
                <strong>Contributors</strong>
                <dl>
                  {panes.map(({ key, letter, well, dmso, excludesWell }) => {
                    const paneSuffix = panes.length > 1 ? ` (${letter})` : "";
                    return (
                      <Fragment key={key}>
                        <dt>Well median{paneSuffix}</dt>
                        <dd data-testid={`measurement-count-${letter}`}>{contributorText(well)}</dd>
                        {dmso !== undefined && (
                          <>
                            <dt>DMSO median{paneSuffix}</dt>
                            <dd data-testid={`measurement-dmso-count-${letter}`}>{controlContributorText(dmso, excludesWell)}</dd>
                          </>
                        )}
                      </Fragment>
                    );
                  })}
                </dl>
              </div>
              <button type="button" className="secondary measurement-pin-row"
                aria-label={`Pin feature ${feature.id}`} aria-pressed={pinned}
                onClick={(event) => {
                  if (pinned && table.family === "Pinned") onRemovePin();
                  else event.currentTarget.focus({ preventScroll: true });
                  table.togglePin(feature);
                }}>
                <span className="measurement-pin-icon" aria-hidden="true" />
                <span className="measurement-pin-text" aria-hidden="true">Pin feature</span>
                <span className="measurement-pin-tooltip" aria-hidden="true">{pinAction}</span>
              </button>
            </div>
          </td>
        )}
      </tr>
    </>
  );
}

function HeaderFilter({
  title, name = title, active, summary, start, children, unavailable,
}: {
  title: string;
  name?: string;
  active: boolean;
  summary: string;
  start: () => void;
  children: (close: () => void) => ReactNode;
  unavailable?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const summaryId = useId();
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const button = trigger.current;
    const popup = popover.current;
    if (!open || !button || !popup) return;
    const position = () => {
      const zoom = popup.currentCSSZoom || 1;
      const gap = 6 * zoom;
      const anchor = button.getBoundingClientRect();
      const panel = button.closest(".intensity-panel")?.getBoundingClientRect();
      const { innerWidth: widthLimit, innerHeight: heightLimit } = window;
      const leftEdge = Math.max(gap, panel?.left ?? 0);
      const rightEdge = Math.min(widthLimit - gap, panel?.right ?? widthLimit);
      popup.style.maxInlineSize = `${Math.max(0, (rightEdge - leftEdge) / zoom)}px`;
      popup.style.maxBlockSize = `${Math.max(0, (heightLimit - 2 * gap) / zoom)}px`;
      const { width, height } = popup.getBoundingClientRect();
      const below = anchor.bottom + gap;
      const above = anchor.top - gap - height;
      const top = below + height <= heightLimit - gap ? below
        : above >= gap ? above : heightLimit - height - gap;
      popup.style.left = `${Math.max(leftEdge, Math.min(anchor.left, rightEdge - width)) / zoom}px`;
      popup.style.top = `${Math.max(gap, top) / zoom}px`;
    };
    position();
    popup.querySelector<HTMLElement>("input:not(:disabled), select:not(:disabled)")?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(popup);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (unavailable && open) {
      popover.current?.hidePopover();
      trigger.current?.focus({ preventScroll: true });
    }
  }, [open, unavailable]);

  function close() {
    popover.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <>
      <span className="intensity-column-heading">
        <span>{title}</span>
        <button ref={trigger} type="button" className="secondary intensity-funnel"
          aria-label={`Filter ${name}`} aria-describedby={summaryId}
          aria-disabled={unavailable ? true : undefined}
          aria-haspopup="dialog" aria-controls={popoverId} aria-expanded={open}
          popoverTarget={unavailable ? undefined : popoverId} data-active={active}
          title={unavailable || (active ? summary : undefined)}
          onClick={() => {
            if (!open && !unavailable) start();
          }} />
        <span id={summaryId} className="visually-hidden">
          {unavailable || summary}
        </span>
      </span>
      <div id={popoverId} ref={popover} className="intensity-filter-popover" popover="auto"
        role="dialog" aria-label={`Filter ${name}`}
        onToggle={(event) => setOpen(event.newState === "open")}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          close();
        }}>
        {children(close)}
      </div>
    </>
  );
}

function ColumnFilter<Option extends string>({
  title, options, values, apply, label = (value) => value,
}: {
  title: string;
  options: readonly Option[];
  values: readonly Option[];
  apply: (values: readonly Option[]) => void;
  label?: (option: Option) => string;
}) {
  const [draft, setDraft] = useState(values);
  const active = values.length !== options.length;
  const summary = active ? (values.length ? `Filtered to ${values.map(label).join(", ")}` : "No values selected") : "All values";

  return (
    <HeaderFilter title={title} active={active} summary={summary} start={() => setDraft(values)}>
      {(close) => (
        <form onSubmit={(event) => {
          event.preventDefault();
          apply(options.filter((option) => draft.includes(option)));
          close();
        }}>
          <fieldset>
            <legend>{title}</legend>
            {options.map((value) => (
              <label key={value}>
                <input type="checkbox" checked={draft.includes(value)} onChange={(event) => {
                  const checked = event.target.checked;
                  setDraft((current) => checked ? [...current, value] : current.filter((item) => item !== value));
                }} />
                {label(value)}
              </label>
            ))}
          </fieldset>
          <div className="intensity-filter-actions">
            <button type="button" className="secondary" onClick={() => setDraft(options)}>Select all</button>
            <button type="submit">Apply</button>
            <button type="button" className="secondary" onClick={close}>Cancel</button>
          </div>
        </form>
      )}
    </HeaderFilter>
  );
}

const NUMERIC_UNITS: Record<NumericUnitFilter, string> = {
  all: "All units",
  scaled: "Scaled intensity",
  integrated: "Integrated intensity × px²",
  distance: "Distance (px)",
  area: "Area (px²)",
  number: "Dimensionless",
  ratio: "Ratio",
  count: "Count",
  "px^3": "px³",
  "px^4": "px⁴",
  "px^5": "px⁵",
  "px^6": "px⁶",
  "px^7": "px⁷",
  percent: "Percentage (%)",
  fraction: "Fraction",
  rad: "Angle (rad)",
  "cells/px²": "Density (cells/px²)",
  "nuclear diameters": "Distance (nuclear diameters)",
};

const RAW_ORDERS = {
  feature: "Feature order",
  highest: "Highest first",
  lowest: "Lowest first",
} as const;

const NUMERIC_COLUMNS: Record<NumericColumn, string> = {
  well: "Well median",
  dmso: "DMSO median",
  object: "Selected object",
};

const NUMERIC_MEASURES = {
  well: { raw: "Well value", difference: "Difference from DMSO", baseline: "DMSO" },
  object: { raw: "Selected value", difference: "Difference from well", baseline: "well median" },
};

function differenceOrders(baseline: string) {
  return {
    farthest: `Farthest from ${baseline}`,
    closest: `Closest to ${baseline}`,
    feature: RAW_ORDERS.feature,
    highest: "Highest signed difference",
    lowest: "Lowest signed difference",
  };
}

function comparisonLabel(column: "well" | "object", order: NumericOrder) {
  const { baseline, difference } = NUMERIC_MEASURES[column];
  const orders = differenceOrders(baseline);
  if (order === "feature") return difference;
  if (order === "farthest" || order === "closest") return orders[order];
  return `${difference} · ${orders[order]}`;
}

function usesValues({ minimum, maximum, order }: NumericOperation) {
  return minimum != null || maximum != null || order !== "feature";
}

function numericBound(text: string) {
  const value = text.trim().replaceAll("−", "-");
  if (!value) return null;
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN;
}

function NumericFilter({
  title, name, column, numeric, scope,
}: {
  title: string;
  name: string;
  column: NumericColumn;
  numeric: IntensityMeasurements["numeric"];
  scope?: string;
}) {
  const { minimum, maximum, order, measure } = numeric[column];
  const available = { well: numeric.wellAvailable, dmso: numeric.dmsoAvailable, object: numeric.objectAvailable }[column];
  const differenceAvailable = column === "well" ? numeric.wellDifferenceAvailable : numeric.objectDifferenceAvailable;
  const measures = column === "dmso" ? undefined : NUMERIC_MEASURES[column];
  const differenceReason = column === "well"
    ? "Difference from DMSO requires a well median and an hourly DMSO reference for the same feature."
    : "Difference from well requires a well profile for a selected-object feature in this pane.";
  const [draft, setDraft] = useState({
    minimum: "", maximum: "", order: "feature" as NumericOrder, unit: "all" as NumericUnitFilter, measure: "raw" as NumericMeasure,
  });
  const [submitted, setSubmitted] = useState(false);
  const [rangeOpen, setRangeOpen] = useState(false);
  const errorId = useId();
  const unitId = useId();
  const lockId = useId();
  const differenceReasonId = useId();
  const columnActive = measure === "difference" || usesValues(numeric[column]);
  const unitApplied = numeric.unit !== "all";
  const active = columnActive || unitApplied;
  const lockingColumns = (Object.keys(NUMERIC_COLUMNS) as NumericColumn[])
    .filter((other) => other !== column && usesValues(numeric[other]));
  const unitLocked = lockingColumns.length > 0;
  const units = numeric.unit !== "all" && !numeric.units.includes(numeric.unit)
    ? [numeric.unit, ...numeric.units] : numeric.units;
  const draftUnit = unitLocked ? numeric.unit : draft.unit === "all" || units.includes(draft.unit) ? draft.unit : "all";
  const unitLabel = (unit: NumericUnitFilter) => `${NUMERIC_UNITS[unit]} (${numeric.unitCounts[unit]})`;
  const min = numericBound(draft.minimum);
  const max = numericBound(draft.maximum);
  const operation: NumericOperation = { minimum: min, maximum: max, order: draft.order, measure: draft.measure };
  const comparable = usesValues(operation);
  const defaultUnit = numeric.units.length === 1 ? numeric.units[0] :
    numeric.units.includes("scaled") ? "scaled" : "all";
  const unit = comparable && draftUnit === "all" ? defaultUnit : draftUnit;
  const needsUnit = comparable && unit === "all";
  const badMin = min != null && !Number.isFinite(min);
  const badMax = max != null && !Number.isFinite(max);
  const inverted = min != null && max != null && min > max;
  const error = badMin || badMax ? "Enter a finite number for each bound." :
    inverted ? "Minimum must be less than or equal to maximum." : null;
  const orders = draft.measure === "difference" && measures ? differenceOrders(measures.baseline) : RAW_ORDERS;
  const summary = [
    measure === "difference" && column !== "dmso" ? comparisonLabel(column, order) :
      order === "feature" ? null : RAW_ORDERS[order as keyof typeof RAW_ORDERS],
    unitApplied && columnActive ? NUMERIC_UNITS[numeric.unit] : null,
    minimum == null ? null : `Minimum ${minimum}`,
    maximum == null ? null : `Maximum ${maximum}`,
    unitApplied && !columnActive ? "Feature unit filter applied" : null,
    scope,
  ].filter(Boolean).join(" · ");
  const reason = {
    well: "Well profiles are unavailable for this pane.",
    dmso: "Hourly DMSO references are unavailable for this pane.",
    object: "Pick an eligible object in this pane to filter its readings.",
  }[column];
  const canApply = available && !needsUnit && (draft.measure === "raw" || differenceAvailable);

  return (
    <HeaderFilter title={title} name={name} active={active} summary={summary || "All values"}
      unavailable={available || columnActive ? undefined : reason}
      start={() => {
        setSubmitted(false);
        setRangeOpen(minimum != null || maximum != null);
        setDraft({ minimum: minimum?.toString() ?? "", maximum: maximum?.toString() ?? "", order, unit: numeric.unit, measure });
      }}>
      {(close) => (
        <form className="intensity-numeric-filter" noValidate onSubmit={(event) => {
          event.preventDefault();
          setSubmitted(true);
          if (error) {
            setRangeOpen(true);
            return;
          }
          if (!canApply) return;
          numeric.apply(column, operation, unit);
          close();
        }}>
          <fieldset>
            <legend>{name}</legend>
            {scope && <p className="intensity-numeric-scope">Scope · {scope}</p>}
            {!available && <p>{reason}</p>}
            {measures && (
              <>
                <label>
                  Filter by
                  <select value={draft.measure} aria-describedby={!differenceAvailable ? differenceReasonId : undefined}
                    onChange={(event) => {
                      const measure = event.target.value as NumericMeasure;
                      setSubmitted(false);
                      setRangeOpen(false);
                      setDraft({ ...draft, measure, minimum: "", maximum: "",
                        order: measure === "difference" ? "farthest" : "feature" });
                    }}>
                    <option value="raw">{measures.raw}</option>
                    <option value="difference" disabled={!differenceAvailable}>{measures.difference}</option>
                  </select>
                </label>
                {!differenceAvailable && (
                  <p id={differenceReasonId} className="intensity-numeric-scope">{differenceReason}</p>
                )}
              </>
            )}
            <label>
              Order
              <select value={draft.order} onChange={(event) => setDraft({ ...draft, order: event.target.value as NumericOrder })}>
                {Object.entries(orders).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            {units.length > 1 ? (
              <label>
                Features measured in
                <select value={unit} disabled={unitLocked} aria-describedby={unitLocked ? lockId : undefined}
                  onChange={(event) => setDraft({ ...draft, unit: event.target.value as NumericUnitFilter })}>
                  <option value="all" disabled={comparable}>{needsUnit ? "Choose a comparable unit" : unitLabel("all")}</option>
                  {units.map((value) => <option key={value} value={value}>{unitLabel(value)}</option>)}
                </select>
              </label>
            ) : (
              <p id={unitId} className="intensity-numeric-unit">
                Features measured in · {units.length ? unitLabel(units[0]) : "No matching features"}
              </p>
            )}
            {unitLocked && (
              <p id={lockId} className="intensity-numeric-unit">
                Clear {lockingColumns.map((other) => NUMERIC_COLUMNS[other]).join(" and ")} to change the shared unit.
              </p>
            )}
            <details className="intensity-numeric-range" open={rangeOpen}
              onToggle={(event) => setRangeOpen(event.currentTarget.open)}>
              <summary>Value range</summary>
              <div className="intensity-numeric-bounds">
                <label>
                  Minimum
                  <input inputMode="decimal" value={draft.minimum}
                    aria-describedby={units.length <= 1 ? unitId : undefined}
                    aria-invalid={submitted && (badMin || inverted) ? true : undefined}
                    aria-errormessage={submitted && (badMin || inverted) ? errorId : undefined}
                    onChange={(event) => setDraft({ ...draft, minimum: event.target.value })} />
                </label>
                <label>
                  Maximum
                  <input inputMode="decimal" value={draft.maximum}
                    aria-describedby={units.length <= 1 ? unitId : undefined}
                    aria-invalid={submitted && (badMax || inverted) ? true : undefined}
                    aria-errormessage={submitted && (badMax || inverted) ? errorId : undefined}
                    onChange={(event) => setDraft({ ...draft, maximum: event.target.value })} />
                </label>
              </div>
              {submitted && error && <p className="intensity-numeric-error" id={errorId} role="alert">{error}</p>}
            </details>
          </fieldset>
          <div className="intensity-filter-actions">
            <button type="button" className="secondary" onClick={() => {
              numeric.clear(column);
              close();
            }}>Clear</button>
            <button type="submit" disabled={!canApply}>Apply</button>
            <button type="button" className="secondary" onClick={close}>Cancel</button>
          </div>
        </form>
      )}
    </HeaderFilter>
  );
}

function ariaSort(order: NumericOrder) {
  return order === "highest" ? "descending" : order === "lowest" ? "ascending"
    : order === "farthest" || order === "closest" ? "other" : undefined;
}

export default function IntensityMeasurementsPanel({ sources, table, displayedTime, timeCount }: Props) {
  const scrollRegion = useRef<HTMLDivElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const pinButton = useRef<HTMLButtonElement>(null);
  const viewSelector = useRef<HTMLSelectElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchId = useId();
  const dmsoHelpId = useId();
  const [searchOpen, setSearchOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const { rows, showFeatures, family, families, filter, filterKey, totalFeatures, activeSource, current, selected, numeric, hasDmso } = table;
  const familyLabel = measurementViewLabel(family);
  const showFamilies = families.length > 2 || family !== "Intensity" || table.pins.length > 0;

  useLayoutEffect(() => {
    if (scrollRegion.current) scrollRegion.current.scrollTop = 0;
  }, [filterKey]);

  useEffect(() => {
    if (!searchOpen) return;
    searchInput.current?.focus();
  }, [searchOpen]);
  function closeSearch() {
    setSearchOpen(false);
    findButton.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    const root = scrollRegion.current;
    if (!root || rows.length === 0) return;
    const visibleRows = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visibleRows.add(entry.target);
        else visibleRows.delete(entry.target);
      }
      const blocks = new Set([...visibleRows].map((row) => Number(row.getAttribute("data-feature-block"))));
      if (blocks.size) {
        const features = [...blocks].sort((a, b) => a - b).flatMap((block) =>
          rows.slice(block * INTENSITY_BLOCK_SIZE, (block + 1) * INTENSITY_BLOCK_SIZE).map(({ id }) => id));
        showFeatures(features);
      }
    }, { root });
    root.querySelectorAll("tr[data-feature-block]").forEach((row) => observer.observe(row));
    return () => observer.disconnect();
  }, [rows, showFeatures]);

  const comparing = sources.length > 1;
  const sourceDetails = sources.map((source, index) => ({ source, letter: "ABCD"[index] }));
  const columnCount = 4 + sourceDetails.length * (hasDmso ? 2 : 1);
  const selectedSource = sourceDetails.find(({ source }) => source.readyKey === current?.key);
  const activePane = sourceDetails.find(({ source }) => source.readyKey === activeSource?.readyKey);
  const numericScope = comparing && activePane ? `Pane ${activePane.letter}` : undefined;
  const numericLoading = numeric.status === "loading";
  const numericError = numeric.status === "error" || numeric.status === "revision_changed";
  const numericErrorText = numeric.status === "revision_changed"
    ? `The ${numeric.changedExport === "well" ? "well export" : "DMSO reference"} changed. Reload the viewer.`
    : "Numeric results could not be loaded. Showing raw readings.";
  const numericReady = !numericLoading && !numericError;
  const activeCatalogue = activeSource ? table.catalogues.get(activeSource.readyKey) : undefined;
  const cellFirst = activeCatalogue?.cell_primary_nucleus === true;
  const targets = cellFirst ? (["cell"] as const) : (["cell", "nucleus"] as const);
  const canPick = (target: "cell" | "nucleus") => activeSource && table.pickModel(activeSource.readyKey, target);
  const label = selected?.label;
  const subject = current?.target === "nucleus" ? "Nucleus" : "Cell";
  const pane = comparing && selectedSource ? `Pane ${selectedSource.letter} · ` : "";
  const primaryNucleus = cellFirst && current?.target === "cell" ? selected?.primary_nucleus_label : null;
  let selectionSuffix = "";
  if (selected?.status === "unmatched") selectionSuffix = " · No published object match";
  else if (selected?.status === "ambiguous") selectionSuffix = " · Ambiguous object match";
  else if (primaryNucleus != null) selectionSuffix = ` · Nucleus ${primaryNucleus}`;
  else if (table.noPrimaryNucleus) selectionSuffix = " · No primary nucleus";
  const selectionText = current?.reading.status === "loading" ? "Inspecting…" :
    current?.reading.status === "error" ? "Object could not be loaded. Pick again." :
    selected?.status === "background" ? "No object at this point" :
    label != null ? `${subject} ${label}${selectionSuffix}` : current ? "Object unavailable" : null;

  return (
    <section className="subpanel stack measurements-panel intensity-panel" aria-label="Measurements" data-testid="measurements">
      <h3>Measurements</h3>
      {table.failed && (
        <div className="measurement-actions" role="status">
          {!numericError && <span>Some measurements could not be loaded.</span>}
          <button type="button" className="secondary" onClick={table.retry}>Retry measurements</button>
        </div>
      )}
      {table.loading && totalFeatures === 0 && <p role="status">Loading measurement catalogue…</p>}
      {table.unsupported && (totalFeatures === 0 || activeCatalogue?.profile_status === "unsupported" ||
        activeCatalogue?.object_status === "unsupported") && (
        <p role="status">This source includes an unsupported measurement export.</p>
      )}
      {(totalFeatures > 0 || family === "Pinned") && (
        <>
          <form className="intensity-table-heading" onSubmit={(event) => {
            event.preventDefault();
            if (searchOpen) {
              table.applyFilter(draft);
              closeSearch();
            } else {
              setDraft(filter);
              setSearchOpen(true);
            }
          }} onKeyDown={(event) => {
            if (event.key !== "Escape" || !searchOpen) return;
            event.preventDefault();
            closeSearch();
          }}>
            <div className="intensity-table-context">
              <h4 className={showFamilies ? "visually-hidden" : undefined}>{familyLabel}</h4>
              {showFamilies && (
                <label className="intensity-family">
                  <span className="visually-hidden">Measurement family</span>
                  <select ref={viewSelector} value={family} onChange={(event) => {
                    table.selectFamily(event.target.value as MeasurementView);
                    setSearchOpen(false);
                  }}>
                    {families.map((name) => <option value={name} key={name}>{measurementViewLabel(name)}</option>)}
                  </select>
                </label>
              )}
              <div className="intensity-feature-count">
                <p data-testid="measurement-context" aria-live="polite">
                  {numericLoading ? "Computing numeric results…" : numericError ? numericErrorText
                    : table.hasFilters ? `${rows.length} of ${totalFeatures} features` : `${totalFeatures} features`}
                </p>
                {filter && !searchOpen && (
                  <button type="button" className="secondary intensity-query"
                    aria-label="Clear feature search" onClick={() => {
                      table.applyFilter("");
                      findButton.current?.focus({ preventScroll: true });
                    }}>
                    <span>{filter}</span><span aria-hidden="true">×</span>
                  </button>
                )}
                {numeric.unit !== "all" && (
                  <button type="button" className="secondary intensity-query" data-testid="measurement-unit-filter"
                    aria-label="Clear feature units"
                    aria-description={`${NUMERIC_UNITS[numeric.unit]} is applied.${
                      numeric.active ? " Also clears numeric ranges and order." : ""}`}
                    onClick={() => {
                      numeric.clearUnit();
                      findButton.current?.focus({ preventScroll: true });
                    }}>
                    <span>{NUMERIC_UNITS[numeric.unit]}</span><span aria-hidden="true">×</span>
                  </button>
                )}
              </div>
              {(["object", "well"] as const).map((column) => numeric[column].measure === "difference" && (
                <p key={column} className="intensity-active-comparison" data-testid="measurement-active-comparison">
                  {[comparisonLabel(column, numeric[column].order),
                    numeric.unit === "all" ? null : NUMERIC_UNITS[numeric.unit], numericScope].filter(Boolean).join(" · ")}
                </p>
              ))}
              {(family === "All families" || family === "Pinned" || numeric.unit === "number") &&
                [numeric.well, numeric.object].some(({ measure, order }) => measure === "difference" && order !== "feature") && (
                <p>Ranks raw differences within the selected unit.</p>
              )}
              {selectionText && (
                <p data-testid="measurement-inspection" role="status"
                  aria-label={primaryNucleus != null ? `${pane}Cell ${label} · assigned primary nucleus ${primaryNucleus}` : undefined}>
                  {pane}{selectionText}
                </p>
              )}
            </div>
            <div className="intensity-search-group" data-open={searchOpen}>
              <label className="intensity-search" hidden={!searchOpen} id={searchId}>
                <span className="visually-hidden">
                  {family === "All families" ? "Filter all measurements" : `Filter ${familyLabel} features`}
                </span>
                <input ref={searchInput} type="search" value={draft} onChange={(event) => setDraft(event.target.value)} />
              </label>
              <button type="submit" className="secondary intensity-find" ref={findButton}
                aria-controls={searchId} aria-expanded={searchOpen}>
                {!searchOpen && <span className="intensity-search-icon" aria-hidden="true" />}
                {searchOpen ? "Apply filter" : "Find feature"}
              </button>
              {!searchOpen && (
                <MeasurementPins buttonRef={pinButton} catalogue={table.catalogueFeatures}
                  pins={table.pins} applyPins={table.applyPins} />
              )}
            </div>
          </form>
          {comparing && (
            <div className="measurement-actions" role="group" aria-label="Inspection source">
              {sourceDetails.map(({ source, letter }) => (
                <button key={source.readyKey} type="button" className="secondary"
                  aria-pressed={source.readyKey === activeSource?.readyKey}
                  onClick={() => table.selectSource(source.readyKey)}>
                  Pane {letter}
                </button>
              ))}
            </div>
          )}
          <div className="intensity-scroll" ref={scrollRegion} tabIndex={0} role="region"
            aria-label={family === "All families" ? familyLabel : `${familyLabel} measurements`} data-testid="measurement-scroll">
            {hasDmso && <span className="visually-hidden" id={dmsoHelpId}>{DMSO_HELP}</span>}
            <table className="qc-data-table intensity-table" aria-label={familyLabel}>
              <thead>
                <tr>
                  <th scope="col">Feature</th>
                  <th scope="col" aria-label="Compartment">
                    <ColumnFilter title="Compartment" options={INTENSITY_COMPARTMENTS}
                      values={table.compartments} apply={table.setCompartments} />
                  </th>
                  <th scope="col" aria-label="Signal">
                    <ColumnFilter title="Signal" options={table.signalOptions} label={measurementSignalLabel}
                      values={table.signals} apply={table.setSignals} />
                  </th>
                  {sourceDetails.map(({ source, letter }) => (
                    <Fragment key={source.readyKey}>
                      <th scope="col" className="intensity-number"
                        aria-label={comparing ? `Well median (${letter})` : "Well median"}
                        aria-sort={numericReady && source.readyKey === activeSource?.readyKey ? ariaSort(numeric.well.order) : undefined}>
                        {source.readyKey === activeSource?.readyKey ? (
                          <NumericFilter title={comparing ? `Well median (${letter})` : "Well median"} name="Well median"
                            column="well" numeric={numeric} scope={numericScope} />
                        ) : `Well median (${letter})`}
                      </th>
                      {hasDmso && (
                        <th scope="col" className="intensity-number intensity-dmso"
                          aria-label={comparing ? `DMSO median (${letter})` : "DMSO median"}
                          aria-sort={numericReady && source.readyKey === activeSource?.readyKey ? ariaSort(numeric.dmso.order) : undefined}
                          aria-describedby={dmsoHelpId} title={DMSO_HELP}>
                          {source.readyKey === activeSource?.readyKey ? (
                            <NumericFilter title={comparing ? `DMSO median (${letter})` : "DMSO median"} name="DMSO median"
                              column="dmso" numeric={numeric} scope={numericScope} />
                          ) : `DMSO median (${letter})`}
                        </th>
                      )}
                    </Fragment>
                  ))}
                  <th scope="col" className="intensity-number" aria-label="Selected object"
                    aria-sort={numericReady ? ariaSort(numeric.object.order) : undefined}>
                    <NumericFilter title="Selected object" name="Selected object" column="object" numeric={numeric}
                      scope={numericScope} />
                  </th>
                </tr>
              </thead>
              <tbody aria-busy={numericLoading}>
                {rows.map((feature, index) => {
                  const panes = sourceDetails.map(({ source, letter }): PaneReadings => ({
                    key: source.readyKey,
                    letter,
                    well: table.wellReading(source.readyKey, feature.id),
                    dmso: hasDmso ? table.dmsoReading(source.readyKey, feature.id) : undefined,
                    excludesWell: !!table.catalogues.get(source.readyKey)?.dmso_excluded_well,
                  }));
                  return (
                    <FeatureRow key={feature.id} feature={feature} index={index} panes={panes} hasDmso={hasDmso}
                      columnCount={columnCount} table={table} onRemovePin={() => {
                        viewSelector.current?.focus({ preventScroll: true });
                      }} />
                  );
                })}
                {rows.length === 0 && !numericLoading && !numericError &&
                  <tr><td colSpan={columnCount}>
                    {family === "Pinned" && !totalFeatures ? "No features pinned" : "No matching features"}
                  </td></tr>}
              </tbody>
            </table>
          </div>
          <div className="measurement-actions">
            {targets.map((target) => (
              <button key={target} type="button" className={table.target === target ? undefined : "secondary"}
                disabled={!canPick(target) && table.target !== target} aria-pressed={table.target === target}
                onClick={() => table.toggleTarget(target)}>
                Inspect {target}
              </button>
            ))}
            <p className="visually-hidden" role="status">
              {table.target && canPick(table.target) ? `Click a ${table.target} in the image.` : ""}
            </p>
          </div>
          <details className="intensity-details">
            <summary>Measurement details</summary>
            <dl className="status-grid measurement-values intensity-details-grid">
              <div><dt>Frame</dt><dd>{displayedTime == null ? "—" : `${displayedTime + 1} of ${timeCount}`}</dd></div>
              <div><dt>Export</dt><dd>CellProfiler v1</dd></div>
              <div><dt>Population</dt><dd>All eligible observations pooled across sites in the well</dd></div>
              <div><dt>Scale</dt><dd>{family === "Intensity"
                ? "Scaled intensity is the raw signal divided by 65,535"
                : "Each feature retains its exported unit."}</dd></div>
            </dl>
          </details>
        </>
      )}
    </section>
  );
}
