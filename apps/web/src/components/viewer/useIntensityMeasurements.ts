import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { dataServerClient } from "../../lib/api/client";
import type { paths } from "../../lib/api/dataserver-schema";
import { parseFieldPath } from "../../lib/fieldPath";
import type { ViewerSourceState } from "../../lib/viewerSources";
import { measurementFamilySearchText, measurementSignalLabel } from "./measurementPresentation";
import { INTENSITY_BLOCK_SIZE, useMeasurementValues, type ValueRequest } from "./useMeasurementValues";
import type { ImagePoint } from "./useMeasurements";

type MeasurementRoute =
  | "/api/datasets/{dataset_id}/measurements/catalogue"
  | "/api/datasets/{dataset_id}/measurements/well-block"
  | "/api/datasets/{dataset_id}/measurements/inspect"
  | "/api/datasets/{dataset_id}/measurements/object-block";
type Payload<Route extends MeasurementRoute> = paths[Route]["get"]["responses"][200]["content"]["application/json"];
type Catalogue = Payload<"/api/datasets/{dataset_id}/measurements/catalogue">;
type WellBlock = Payload<"/api/datasets/{dataset_id}/measurements/well-block">;
type WellReading = WellBlock["values"][string] | Exclude<Catalogue["profile_status"], "available"> |
  "unavailable" | "missing_column" | "loading" | "error" | "well_revision_changed";
type DmsoValue = NonNullable<WellBlock["dmso"]>[string];
type DmsoReading = DmsoValue | "unavailable" | "loading" | "error";
type ObjectBlock = Payload<"/api/datasets/{dataset_id}/measurements/object-block">;
type Inspect = Payload<"/api/datasets/{dataset_id}/measurements/inspect">;
export type IntensityFeature = Catalogue["features"][number];
export type InspectionTarget = "cell" | "nucleus";
export type InspectionOutline = { data_url: string; bounds: [number, number, number, number] };

export { INTENSITY_BLOCK_SIZE };
export const INTENSITY_COMPARTMENTS = ["Nucleus", "Cell", "Cytoplasm", "Golgi"] as const;
const MEASUREMENT_SIGNALS = ["DNA", "Actin", "Golgi", "None"] as const;
const MEASUREMENT_FAMILIES = [
  "Intensity", "AreaShape", "RadialDistribution", "Texture", "Colocalization",
  "Granularity", "Neighbors", "Organization", "Count",
] as const;
const FAMILY_NAMES = new Set<string>(MEASUREMENT_FAMILIES);
const ALL_ONLY_FAMILIES = new Set(["Organization", "Count"]);
export type IntensityCompartment = (typeof INTENSITY_COMPARTMENTS)[number];
type MeasurementSignal = (typeof MEASUREMENT_SIGNALS)[number];
export type MeasurementFamily = (typeof MEASUREMENT_FAMILIES)[number];
export type MeasurementView = MeasurementFamily | "All families" | "Pinned";

function browseView(view: MeasurementView): MeasurementView {
  return ALL_ONLY_FAMILIES.has(view) ? "All families" : view;
}

const COMPARTMENT_NAMES = { Nuc: "Nucleus", Cell: "Cell", Cyto: "Cytoplasm", Golgi: "Golgi" } as const;
const DEFAULT_FILTERS: IntensityFilters = {
  compartments: INTENSITY_COMPARTMENTS,
  signals: MEASUREMENT_SIGNALS,
  text: "",
};
const OBJECT_GROUP = "selection";
const UNIT_ORDER = [
  "scaled", "integrated", "distance", "area", "number", "ratio", "count", "px^3", "px^4", "px^5", "px^6", "px^7",
  "percent", "fraction", "rad", "cells/px²", "nuclear diameters",
] as const;

const NUMERIC_COLUMNS = ["well", "dmso", "object"] as const;
export type NumericColumn = (typeof NUMERIC_COLUMNS)[number];
export type NumericOrder = "feature" | "highest" | "lowest" | "farthest" | "closest";
export type NumericMeasure = "raw" | "difference";
export type NumericUnit = IntensityFeature["format"];
export type NumericUnitFilter = NumericUnit | "all";
export type NumericOperation = {
  measure: NumericMeasure;
  minimum: number | null;
  maximum: number | null;
  order: NumericOrder;
};
const NO_OPERATION: NumericOperation = { measure: "raw", minimum: null, maximum: null, order: "feature" };
type NumericState = Record<NumericColumn, NumericOperation> & {
  unit: NumericUnit;
  unitFilter: NumericUnitFilter;
  objectVisit: symbol | null;
};
type BrowseState = {
  family: MeasurementView;
  filters: IntensityFilters;
  numeric: NumericState;
};
const DEFAULT_BROWSE: BrowseState = {
  family: "Intensity",
  filters: DEFAULT_FILTERS,
  numeric: {
    unit: "scaled", unitFilter: "all",
    well: NO_OPERATION, dmso: NO_OPERATION, object: NO_OPERATION, objectVisit: null,
  },
};

function hasRange(operation: NumericOperation) {
  return operation.minimum !== null || operation.maximum !== null;
}

function usesValues(operation: NumericOperation) {
  return hasRange(operation) || operation.order !== "feature";
}

function withinRange(value: number | null, { minimum, maximum }: NumericOperation) {
  return (minimum === null && maximum === null) ||
    (value !== null && (minimum === null || value >= minimum) && (maximum === null || value <= maximum));
}

type ValueReading = { status: string; value?: number | null } | string | undefined;

function finiteValue(reading: ValueReading) {
  return typeof reading === "object" && reading.status === "measured" &&
    typeof reading.value === "number" && Number.isFinite(reading.value)
    ? reading.value : null;
}

function subtract(value: number | null, baseline: number | null) {
  return value === null || baseline === null ? null : value - baseline;
}

function scanStatus(ids: ReadonlySet<string>, values: ReadonlyMap<string, Reading<ValueReading>> | undefined) {
  let pending = false;
  for (const id of ids) {
    const entry = values?.get(id);
    if (entry?.status === "error") return "error";
    if (entry?.status === "ready" && typeof entry.value === "object" && entry.value.status === "revision_changed") {
      return "revision_changed";
    }
    if (!entry) pending = true;
  }
  return pending ? "loading" : "ready";
}

type IntensityFilters = {
  compartments: readonly IntensityCompartment[];
  signals: readonly MeasurementSignal[];
  text: string;
};
type Reading<Value> = { status: "ready"; value: Value } | { status: "error" };
type Scope = symbol;
type SourceField = {
  path: { dataset_id: string };
  query: { well: string; site: number };
};
type WellRequest = {
  path: SourceField["path"];
  query: SourceField["query"] & { t: number; features: string; well_scope?: string };
};
type DmsoRequest = WellRequest & { query: WellRequest["query"] & { dmso_scope: string } };
type ObjectRequest = Omit<WellRequest, "query"> & {
  query: WellRequest["query"] & { model: string; target: InspectionTarget; selection: string };
};
type Selection = {
  key: string;
  scope: Scope;
  target: InspectionTarget;
  reading: Reading<Inspect> | { status: "loading" };
};

const EMPTY_RESULTS = new Map<never, never>();
const EMPTY_FEATURES: readonly IntensityFeature[] = [];

export function intensityCompartment(feature: IntensityFeature): string {
  const prefix = feature.id.split("_", 1)[0] as keyof typeof COMPARTMENT_NAMES;
  return COMPARTMENT_NAMES[prefix] ?? feature.compartment;
}

function featureSignals(feature: IntensityFeature) {
  return feature.signal.split(/\s*\/\s*/);
}

export function measurementFeatureText(feature: IntensityFeature) {
  return [feature.id, feature.label, intensityCompartment(feature), feature.signal,
    measurementSignalLabel(feature.signal), feature.signal === "None" ? "No signal" : "",
    measurementFamilySearchText(feature.family), feature.subgroup, feature.unit,
    ...(feature.aliases ?? []),
    ...Object.values(feature.parameters ?? {}),
  ].join(" ");
}

function searchKey(text: string) {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function sameChoices<T>(left: readonly T[], right: readonly T[]) {
  return left.length === right.length && left.every((choice, index) => choice === right[index]);
}

function acceptsTarget(feature: IntensityFeature, target: InspectionTarget, cellPrimaryNucleus: boolean) {
  return feature.join_target === target ||
    (target === "cell" && cellPrimaryNucleus && feature.join_target === "nucleus");
}

function offersTarget(catalogue: Catalogue | undefined, target: InspectionTarget) {
  return catalogue?.targets.includes(target) &&
    (target === "cell" || catalogue.cell_primary_nucleus !== true);
}

// Within a scope, keep completed and pending blocks for backscroll. A scope
// covers only this catalogue, frame/list, or selection, so all maps are bounded.
function useRequests<Request, Value>(
  scope: Scope,
  requests: ReadonlyMap<string, Request>,
  load: (request: Request, signal: AbortSignal) => Promise<Value | undefined>,
) {
  const [result, setResult] = useState<{ scope: Scope; entries: Map<string, Reading<Value>> }>();
  const entries = result?.scope === scope ? result.entries : EMPTY_RESULTS;
  const attempted = useMemo(() => new Map<string, AbortController>(), [scope]);

  useLayoutEffect(() => () => {
    for (const controller of attempted.values()) controller.abort();
    attempted.clear();
  }, [attempted]);

  useEffect(() => {
    for (const [key, request] of requests) {
      if (attempted.has(key) || entries.has(key)) continue;
      const controller = new AbortController();
      attempted.set(key, controller);
      const settle = (reading: Reading<Value>) => {
        if (controller.signal.aborted) return;
        setResult((current) => controller.signal.aborted ? current : ({
          scope,
          entries: new Map(current?.scope === scope ? current.entries : undefined).set(key, reading),
        }));
      };
      void load(request, controller.signal).then(
        (value) => settle(value === undefined ? { status: "error" } : { status: "ready", value }),
        () => settle({ status: "error" }),
      );
    }
  }, [attempted, entries, load, requests, scope]);

  const failed = [...requests.keys()].filter((key) => entries.get(key)?.status === "error");
  function retry() {
    for (const key of failed) attempted.delete(key);
    setResult((current) => {
      if (current?.scope !== scope) return current;
      const next = new Map(current.entries);
      for (const key of failed) next.delete(key);
      return { scope, entries: next };
    });
  }

  return { entries, failed: failed.length > 0, retry };
}

async function readCatalogue({ path, query }: SourceField, signal: AbortSignal) {
  const { data, error, response } = await dataServerClient.GET(
    "/api/datasets/{dataset_id}/measurements/catalogue",
    { params: { path, query: { ...query, family: "all" } }, signal },
  );
  const body: unknown = error;
  if (response.status === 404 && body && typeof body === "object" &&
      "detail" in body && body.detail === "Not Found") return "legacy" as const;
  return data;
}

async function readWell(request: WellRequest, signal: AbortSignal) {
  return (await dataServerClient.GET(
    "/api/datasets/{dataset_id}/measurements/well-block", { params: request, signal },
  )).data;
}

async function readDmso(request: DmsoRequest, signal: AbortSignal) {
  const { data } = await dataServerClient.GET("/api/datasets/{dataset_id}/measurements/well-block", {
    params: { path: request.path, query: { ...request.query, product: "dmso" } }, signal,
  });
  return data?.dmso == null ? undefined : { values: data.dmso };
}

async function readObject(request: ObjectRequest, signal: AbortSignal) {
  return (await dataServerClient.GET(
    "/api/datasets/{dataset_id}/measurements/object-block", { params: request, signal },
  )).data;
}

export function useIntensityMeasurements(
  sources: readonly ViewerSourceState[],
  displayedTime: number | null,
  model: string | null,
) {
  const sourceFields = useMemo(() => {
    const fields = new Map<string, SourceField>();
    for (const source of sources) {
      const field = parseFieldPath(source.path);
      if (field && source.loader[0]?.labels.includes("t")) {
        fields.set(source.readyKey, { path: { dataset_id: source.datasetId }, query: field });
      }
    }
    return fields;
  }, [sources]);
  const catalogueScope = useMemo(() => Symbol(), [sourceFields]);
  const discovery = useRequests(catalogueScope, sourceFields, readCatalogue);
  const catalogues = useMemo(() => {
    const result = new Map<string, Catalogue>();
    for (const [key, reading] of discovery.entries) {
      if (reading.status === "ready" && reading.value !== "legacy") result.set(key, reading.value);
    }
    return result;
  }, [discovery.entries]);
  const featuresByFamily = useMemo(() => {
    const groups = new Map<MeasurementFamily, IntensityFeature[]>();
    const seen = new Set<string>();
    for (const key of sourceFields.keys()) {
      for (const feature of catalogues.get(key)?.features ?? []) {
        const family = (feature.family ?? "Intensity") as MeasurementFamily;
        if (!FAMILY_NAMES.has(family) || seen.has(feature.id)) continue;
        const group = groups.get(family) ?? [];
        group.push(feature);
        groups.set(family, group);
        seen.add(feature.id);
      }
    }
    return groups;
  }, [catalogues, sourceFields]);
  const catalogueFeatures = useMemo(() => MEASUREMENT_FAMILIES.flatMap(
    (family) => featuresByFamily.get(family) ?? EMPTY_FEATURES,
  ), [featuresByFamily]);
  const catalogueIndex = useMemo(() => new Map(catalogueFeatures.map((feature) => [feature.id, feature])),
    [catalogueFeatures]);
  const [pins, setPins] = useState<readonly IntensityFeature[]>(EMPTY_FEATURES);
  const pinnedIds = useMemo(() => new Set(pins.map(({ id }) => id)), [pins]);
  const [storedBrowse, setBrowse] = useState<BrowseState>(DEFAULT_BROWSE);
  const requestedFamily = browseView(storedBrowse.family);
  const families = useMemo<MeasurementView[]>(() => {
    const choices: MeasurementView[] = MEASUREMENT_FAMILIES.filter(
      (family) => !ALL_ONLY_FAMILIES.has(family) && featuresByFamily.has(family),
    );
    if (choices.length > 1 || featuresByFamily.size > choices.length ||
      (featuresByFamily.size && requestedFamily === "All families")) choices.push("All families");
    if (choices.length || pins.length) choices.push("Pinned");
    return choices;
  }, [featuresByFamily, pins.length, requestedFamily]);
  const family = families.includes(requestedFamily) ? requestedFamily : families[0] ?? "Intensity";
  const browse = storedBrowse.family === family ? storedBrowse : { ...DEFAULT_BROWSE, family };
  const { filters, numeric: numericState } = browse;
  const descriptors = useMemo(() => {
    if (family === "Pinned") return pins.map((feature) => catalogueIndex.get(feature.id) ?? feature);
    if (family === "All families") return catalogueFeatures;
    return featuresByFamily.get(family) ?? EMPTY_FEATURES;
  }, [catalogueFeatures, catalogueIndex, family, featuresByFamily, pins]);
  const featureCoverage = useMemo(() => new Map([...catalogues].map(([key, catalogue]) => [
    key, new Map(catalogue.features.map((feature) => [feature.id, feature])),
  ])), [catalogues]);
  const legacy = sourceFields.size > 0 && [...sourceFields.keys()].every((key) => {
    const reading = discovery.entries.get(key);
    return reading?.status === "ready" && reading.value === "legacy";
  });
  const loading = discovery.entries.size < sourceFields.size;
  const unsupported = [...catalogues.values()].some((catalogue) =>
    catalogue.profile_status === "unsupported" || catalogue.object_status === "unsupported");
  const available = !legacy && (loading || discovery.failed || unsupported || catalogueFeatures.length > 0 || pins.length > 0);

  const [activeKey, setActiveKey] = useState<string | null>(null);
  const activeSource = sources.find(({ readyKey }) => readyKey === activeKey) ?? sources[0];
  const activeCatalogue = activeSource ? catalogues.get(activeSource.readyKey) : undefined;
  const [armedTarget, setTarget] = useState<InspectionTarget | null>(null);
  const target = armedTarget && offersTarget(activeCatalogue, armedTarget) ? armedTarget : null;
  const [selection, setSelection] = useState<Selection | null>(null);
  const [confirmedUnassigned, setConfirmedUnassigned] = useState<string | null>(null);
  const pendingPick = useRef<AbortController | null>(null);
  const pickScope = useMemo(() => Symbol(), [sourceFields, displayedTime, model, target]);
  const current = target && selection?.scope === pickScope ? selection : null;

  const clearPick = useCallback(() => {
    pendingPick.current?.abort();
    pendingPick.current = null;
    setSelection(null);
    setConfirmedUnassigned(null);
  }, []);

  useLayoutEffect(() => () => {
    pendingPick.current?.abort();
    pendingPick.current = null;
  }, [pickScope]);

  function selectSource(key: string) {
    if (key === activeSource?.readyKey) return;
    clearPick();
    setTarget((previous) => previous && offersTarget(catalogues.get(key), previous) ? previous : null);
    setActiveKey(key);
  }

  function toggleTarget(next: InspectionTarget) {
    clearPick();
    setTarget((target) => target === next ? null : next);
  }

  const pickModel = useCallback((key: string, target: InspectionTarget) => {
    const catalogue = catalogues.get(key);
    const configured = catalogue?.pick_model;
    return configured && (!model || configured === model) && offersTarget(catalogue, target)
      ? configured : null;
  }, [catalogues, model]);

  const pick = useCallback((key: string, point: ImagePoint) => {
    const source = sourceFields.get(key);
    const activeModel = target && pickModel(key, target);
    if (!source || !target || !activeModel || displayedTime == null) return;
    clearPick();
    setActiveKey(key);
    const controller = new AbortController();
    pendingPick.current = controller;
    const next: Selection = { key, target, scope: pickScope, reading: { status: "loading" } };
    setSelection(next);
    const finish = (reading: Reading<Inspect>) => {
      if (pendingPick.current !== controller) return;
      pendingPick.current = null;
      setSelection((selected) => selected === next ? { ...next, reading } : selected);
    };
    void dataServerClient.GET("/api/datasets/{dataset_id}/measurements/inspect", {
      params: { path: source.path, query: { ...source.query, t: displayedTime, model: activeModel, target, ...point } },
      signal: controller.signal,
    }).then(({ data }) => {
      if (!data) return finish({ status: "error" });
      const bounds = data.outline?.bounds;
      if (bounds && bounds.length !== 4) return finish({ status: "error" });
      const outline = data.outline && bounds ? {
        data_url: data.outline.data_url,
        bounds: [bounds[0], bounds[1], bounds[2], bounds[3]] as InspectionOutline["bounds"],
      } : null;
      finish({ status: "ready", value: { ...data, outline } });
    }, () => finish({ status: "error" }));
  }, [clearPick, displayedTime, pickModel, pickScope, sourceFields, target]);

  const [viewport, setViewport] = useState<{ key: symbol; ids: string[] }>();
  const { compartments, text: filter } = filters;
  const signalOptions = useMemo(() => {
    const availableSignals = new Set(descriptors.flatMap(featureSignals));
    return MEASUREMENT_SIGNALS.filter((signal) => availableSignals.has(signal));
  }, [descriptors]);
  const signals = useMemo(() => signalOptions.filter((signal) => filters.signals.includes(signal)),
    [filters.signals, signalOptions]);
  const query = searchKey(filter);
  const filterCompartment = compartments.length < INTENSITY_COMPARTMENTS.length;
  const filterSignal = signals.length < signalOptions.length;
  const metadataFiltered = filterCompartment || filterSignal || query !== "";
  const candidates = useMemo(() => {
    if (!metadataFiltered) return descriptors;
    const exactId = query && descriptors.find((feature) => feature.id.toLowerCase() === query)?.id;
    const terms = query ? query.split(" ") : [];
    return descriptors.filter((feature) => {
      if (filterCompartment && !compartments.some((choice) => choice === intensityCompartment(feature))) return false;
      if (filterSignal) {
        const channels = featureSignals(feature);
        if (!signals.some((choice) => channels.includes(choice))) return false;
      }
      if (exactId) return feature.id === exactId;
      if (!terms.length) return true;
      const text = measurementFeatureText(feature).toLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }, [compartments, descriptors, filterCompartment, filterSignal, metadataFiltered, query, signals]);

  function updateFilters(next: IntensityFilters) {
    if (sameChoices(next.compartments, compartments) && sameChoices(next.signals, signals) &&
      searchKey(next.text) === query) return;
    setViewport(undefined);
    setBrowse({ ...browse, filters: next });
  }

  function selectFamily(next: MeasurementView) {
    const view = browseView(next);
    if (view === family || !families.includes(view)) return;
    setViewport(undefined);
    setBrowse({ ...DEFAULT_BROWSE, family: view });
  }

  function applyPins(next: readonly IntensityFeature[]) {
    setPins(next);
    setViewport(undefined);
    setBrowse(next.length ? { ...DEFAULT_BROWSE, family: "Pinned" } : DEFAULT_BROWSE);
  }

  function togglePin(feature: IntensityFeature) {
    setPins((previous) => previous.some(({ id }) => id === feature.id)
      ? previous.filter(({ id }) => id !== feature.id) : [...previous, feature]);
  }

  const wellGroups = useMemo(() => {
    const groups = new Map<string, string>();
    if (displayedTime == null) return groups;
    for (const [key, catalogue] of catalogues) {
      if (catalogue.profile_status !== "available") continue;
      const time = catalogue.producer_times[displayedTime];
      groups.set(key, JSON.stringify(catalogue.well_scope != null && time != null
        ? ["well", catalogue.well_scope, time] : ["source", key, displayedTime]));
    }
    return groups;
  }, [catalogues, displayedTime]);
  const canReadDmso = useCallback((key: string, id: string) => {
    const feature = featureCoverage.get(key)?.get(id);
    return feature !== undefined && feature.dmso !== false;
  }, [featureCoverage]);
  const dmsoSources = useMemo(() => [...catalogues.entries()].filter(([key, catalogue]) =>
    catalogue.dmso_scope != null && descriptors.some(({ id }) => canReadDmso(key, id)),
  ), [canReadDmso, catalogues, descriptors]);
  const hasDmso = dmsoSources.length > 0;
  const dmsoGroups = useMemo(() => {
    const groups = new Map<string, { scope: string; cacheKey: string }>();
    if (displayedTime == null) return groups;
    for (const [key, catalogue] of dmsoSources) {
      const time = catalogue.producer_times[displayedTime];
      if (catalogue.dmso_scope != null && time != null) {
        groups.set(key, { scope: catalogue.dmso_scope, cacheKey: JSON.stringify([catalogue.dmso_scope, time]) });
      }
    }
    return groups;
  }, [displayedTime, dmsoSources]);

  const selected = current?.reading.status === "ready" ? current.reading.value : null;
  const cellPrimaryNucleus = !!current && catalogues.get(current.key)?.cell_primary_nucleus === true;
  const activeSourceKey = activeSource?.readyKey;
  const activeWellGroup = activeSourceKey == null ? undefined : wellGroups.get(activeSourceKey);
  const activeDmsoGroup = activeSourceKey == null ? undefined : dmsoGroups.get(activeSourceKey);
  const canReadWell = useCallback((feature: IntensityFeature) =>
    activeSourceKey != null && featureCoverage.get(activeSourceKey)?.get(feature.id)?.well === true,
  [activeSourceKey, featureCoverage]);
  const canReadActiveDmso = useCallback((feature: IntensityFeature) =>
    activeSourceKey != null && canReadDmso(activeSourceKey, feature.id),
  [activeSourceKey, canReadDmso]);
  const wellAvailable = activeWellGroup !== undefined && descriptors.some(canReadWell);
  const dmsoAvailable = activeDmsoGroup !== undefined;
  const canReadObject = useCallback((feature: IntensityFeature) =>
    !!current && acceptsTarget(feature, current.target, cellPrimaryNucleus) &&
    featureCoverage.get(current.key)?.get(feature.id)?.object === true,
  [cellPrimaryNucleus, current, featureCoverage]);
  const objectAvailable = current?.key === activeSourceKey && !!selected?.selection &&
    selected.status === "selected" && !!current && !!pickModel(current.key, current.target) &&
    descriptors.some(canReadObject);
  const objectScope = useMemo(() => Symbol(), [current]);
  const wellDifferenceAvailable = wellAvailable && dmsoAvailable &&
    descriptors.some((feature) => canReadWell(feature) && canReadActiveDmso(feature));
  const objectDifferenceAvailable = objectAvailable && wellAvailable &&
    descriptors.some((feature) => canReadWell(feature) && canReadObject(feature));
  const wellOperation = wellAvailable && (numericState.well.measure === "raw" || wellDifferenceAvailable)
    ? numericState.well : NO_OPERATION;
  const dmsoOperation = dmsoAvailable ? numericState.dmso : NO_OPERATION;
  const objectOperation = objectAvailable && numericState.objectVisit === objectScope &&
    (numericState.object.measure === "raw" || objectDifferenceAvailable)
    ? numericState.object : NO_OPERATION;
  const operations = useMemo(() => ({ well: wellOperation, dmso: dmsoOperation, object: objectOperation }),
    [wellOperation, dmsoOperation, objectOperation]);
  const useWell = usesValues(wellOperation);
  const useDmso = usesValues(dmsoOperation);
  const useObject = usesValues(objectOperation);
  const numericActive = useWell || useDmso || useObject;
  const unit = numericActive ? numericState.unit : numericState.unitFilter;
  const unitCounts = useMemo(() => {
    const counts: Record<NumericUnitFilter, number> = {
      all: candidates.length, scaled: 0, integrated: 0, distance: 0, area: 0, number: 0, ratio: 0, count: 0,
      "px^3": 0, "px^4": 0, "px^5": 0, "px^6": 0, "px^7": 0,
      percent: 0, fraction: 0, rad: 0, "cells/px²": 0, "nuclear diameters": 0,
    };
    for (const { format } of candidates) counts[format]++;
    return counts;
  }, [candidates]);
  const units = useMemo(() => UNIT_ORDER.filter((group) => unitCounts[group] > 0), [unitCounts]);
  const unitRows = useMemo(() => unit === "all" ? candidates :
    candidates.filter(({ format }) => format === unit), [candidates, unit]);
  const rankedSource = numericActive ? activeSourceKey : null;
  const rankedFrame = numericActive ? displayedTime : null;
  const viewKey = useMemo(() => Symbol(), [
    unitRows, operations, rankedFrame, rankedSource,
  ]);
  const filterKey = useMemo(() => ({ family, filters, operations, unit }), [family, filters, operations, unit]);
  const showFeatures = useCallback((ids: string[]) => {
    setViewport((previous) => previous?.key === viewKey && sameChoices(previous.ids, ids)
      ? previous : { key: viewKey, ids });
  }, [viewKey]);

  const visibleFeatures = useMemo(() => {
    if (viewport?.key !== viewKey) return numericActive ? [] : unitRows.slice(0, INTENSITY_BLOCK_SIZE);
    const byId = new Map(unitRows.map((feature) => [feature.id, feature]));
    return viewport.ids.flatMap((id) => {
      const feature = byId.get(id);
      return feature ? [feature] : [];
    });
  }, [numericActive, unitRows, viewKey, viewport]);

  const scanObjectDifference = useObject && objectOperation.measure === "difference";
  const scanWellDifference = useWell && wellOperation.measure === "difference";
  const wellIds = useMemo(() => new Set(unitRows.filter((feature) =>
    canReadWell(feature) && (
      (useWell && (!scanWellDifference || canReadActiveDmso(feature))) ||
      (scanObjectDifference && canReadObject(feature))
    ),
  ).map(({ id }) => id)), [canReadActiveDmso, canReadObject, canReadWell, scanObjectDifference,
    scanWellDifference, unitRows, useWell]);
  const dmsoIds = useMemo(() => new Set(unitRows.filter((feature) =>
    canReadActiveDmso(feature) && (useDmso || (scanWellDifference && canReadWell(feature))),
  ).map(({ id }) => id)), [canReadActiveDmso, canReadWell, scanWellDifference, unitRows, useDmso]);
  const objectIds = useMemo(() => new Set(useObject
    ? unitRows.filter((feature) => canReadObject(feature) && (!scanObjectDifference || canReadWell(feature)))
      .map(({ id }) => id) : []),
  [canReadObject, canReadWell, scanObjectDifference, unitRows, useObject]);

  const wellScope = useMemo(() => Symbol(), [displayedTime, sourceFields]);
  const wellRequests = useMemo(() => {
    const requests = new Map<string, ValueRequest<WellRequest>>();
    if (displayedTime == null) return requests;
    const time = displayedTime;
    function add(key: string, ids: Iterable<string>) {
      const group = wellGroups.get(key);
      const source = sourceFields.get(key);
      if (!source || group === undefined) return;
      const catalogue = catalogues.get(key);
      const scope = catalogue?.producer_times[time] != null ? catalogue.well_scope ?? undefined : undefined;
      const existing = requests.get(group);
      const wanted = new Set([...(existing?.ids ?? []), ...ids]);
      if (wanted.size) requests.set(group, {
        ids: wanted,
        request: existing?.request ?? ((features) => ({
          path: source.path, query: { ...source.query, t: time, features, well_scope: scope },
        })),
      });
    }
    if (activeSourceKey) add(activeSourceKey, wellIds);
    for (const key of wellGroups.keys()) {
      add(key, visibleFeatures.filter(({ id }) => featureCoverage.get(key)?.get(id)?.well).map(({ id }) => id));
    }
    return requests;
  }, [activeSourceKey, catalogues, displayedTime, featureCoverage, sourceFields, visibleFeatures, wellGroups, wellIds]);
  const well = useMeasurementValues<WellRequest, WellBlock["values"][string]>(wellScope, wellRequests, readWell);

  const dmsoRequests = useMemo(() => {
    const requests = new Map<string, ValueRequest<DmsoRequest>>();
    if (displayedTime == null) return requests;
    const time = displayedTime;
    // The published reference is shared by fields with the same plate-time selector.
    function add(key: string, ids: Iterable<string>) {
      const group = dmsoGroups.get(key);
      const source = sourceFields.get(key);
      if (!source || !group) return;
      const { scope, cacheKey } = group;
      const existing = requests.get(cacheKey);
      const wanted = new Set([...(existing?.ids ?? []), ...ids]);
      if (wanted.size) requests.set(cacheKey, {
        ids: wanted, request: existing?.request ?? ((features) => ({
          path: source.path, query: { ...source.query, t: time, features, dmso_scope: scope },
        })),
      });
    }
    if (activeSourceKey) add(activeSourceKey, dmsoIds);
    for (const key of dmsoGroups.keys()) {
      add(key, visibleFeatures.filter(({ id }) => canReadDmso(key, id)).map(({ id }) => id));
    }
    return requests;
  }, [activeSourceKey, canReadDmso, displayedTime, dmsoGroups, dmsoIds, sourceFields, visibleFeatures]);
  const dmso = useMeasurementValues<DmsoRequest, DmsoValue>(wellScope, dmsoRequests, readDmso);

  const objectRequests = useMemo(() => {
    const requests = new Map<string, ValueRequest<ObjectRequest>>();
    if (!current || !selected?.selection || displayedTime == null) return requests;
    const source = sourceFields.get(current.key);
    const model = pickModel(current.key, current.target);
    if (!source || !model) return requests;
    const { selection } = selected;
    const ids = new Set([...objectIds, ...visibleFeatures.filter(canReadObject).map(({ id }) => id)]);
    if (ids.size) requests.set(OBJECT_GROUP, { ids, request: (features) => ({
      path: source.path,
      query: { ...source.query, t: displayedTime, model, target: current.target, selection, features },
    }) });
    return requests;
  }, [canReadObject, current, displayedTime, objectIds, pickModel, selected, sourceFields, visibleFeatures]);
  const object = useMeasurementValues<ObjectRequest, ObjectBlock["values"][string]>(objectScope, objectRequests, readObject);
  const objectValues = object.readings.get(OBJECT_GROUP);

  const activeWellValues = activeWellGroup === undefined ? undefined : well.readings.get(activeWellGroup);
  const activeDmsoValues = activeDmsoGroup === undefined ? undefined : dmso.readings.get(activeDmsoGroup.cacheKey);
  const wellScanStatus = scanStatus(wellIds, activeWellValues);
  const dmsoScanStatus = scanStatus(dmsoIds, activeDmsoValues);
  const scans = [wellScanStatus, dmsoScanStatus,
    scanStatus(objectIds, objectValues)];
  const changedExport = wellScanStatus === "revision_changed" ? "well" :
    dmsoScanStatus === "revision_changed" ? "dmso" : null;
  const numericStatus = !numericActive ? "idle" :
    changedExport ? "revision_changed" :
    scans.includes("error") ? "error" : scans.includes("loading") ? "loading" : "ready";
  const rows = useMemo(() => {
    if (numericStatus === "loading") return [];
    if (numericStatus !== "ready") return unitRows;
    function value(ids: ReadonlySet<string>, entries: ReadonlyMap<string, Reading<ValueReading>> | undefined, id: string) {
      const entry = ids.has(id) ? entries?.get(id) : undefined;
      return finiteValue(entry?.status === "ready" ? entry.value : undefined);
    }
    const result = unitRows.map((feature) => {
      const well = value(wellIds, activeWellValues, feature.id);
      const dmso = value(dmsoIds, activeDmsoValues, feature.id);
      const object = value(objectIds, objectValues, feature.id);
      return {
        feature,
        well: operations.well.measure === "difference" ? subtract(well, dmso) : well,
        dmso,
        object: operations.object.measure === "difference" ? subtract(object, well) : object,
      };
    }).filter((row) => NUMERIC_COLUMNS.every((column) => withinRange(row[column], operations[column])));
    const column = NUMERIC_COLUMNS.find((key) => operations[key].order !== "feature");
    if (column) {
      const { order } = operations[column];
      result.sort((left, right) => {
        const a = left[column];
        const b = right[column];
        if (a === null) return b === null ? 0 : 1;
        if (b === null) return -1;
        if (order === "farthest") return Math.abs(b) - Math.abs(a);
        if (order === "closest") return Math.abs(a) - Math.abs(b);
        return order === "highest" ? b - a : a - b;
      });
    }
    return result.map(({ feature }) => feature);
  }, [activeDmsoValues, activeWellValues, dmsoIds, numericStatus, objectIds, objectValues, operations, unitRows, wellIds]);

  function applyNumeric(column: NumericColumn, operation: NumericOperation, group: NumericUnitFilter) {
    if (operation.measure === "difference" &&
      !(column === "well" ? wellDifferenceAvailable : column === "object" && objectDifferenceAvailable)) return;
    const previous = operations[column];
    const others = NUMERIC_COLUMNS.filter((key) => key !== column);
    const otherActive = others.some((key) => usesValues(operations[key]));
    const applyingValues = usesValues(operation);
    if ((otherActive && group !== numericState.unit) || (applyingValues && group === "all")) return;
    const nextUnit = group === "all" ? numericState.unit : group;
    // A numeric operation can borrow a comparable unit without pinning it for browsing.
    const nextUnitFilter = otherActive || (applyingValues && numericState.unitFilter === "all")
      ? numericState.unitFilter : group;
    if (previous.measure === operation.measure &&
      previous.minimum === operation.minimum && previous.maximum === operation.maximum &&
      previous.order === operation.order && nextUnitFilter === numericState.unitFilter &&
      (!applyingValues || nextUnit === numericState.unit)) return;
    setViewport(undefined);
    const nextOperations = { ...operations, [column]: operation };
    if (operation.order !== "feature") {
      for (const key of others) {
        if (nextOperations[key].order !== "feature") nextOperations[key] = { ...nextOperations[key], order: "feature" };
      }
    }
    setBrowse({
      ...browse,
      numeric: {
        ...nextOperations,
        unit: nextUnit,
        unitFilter: nextUnitFilter,
        objectVisit: column === "object" ? objectScope : numericState.objectVisit,
      },
    });
  }

  function clearUnit() {
    setViewport(undefined);
    setBrowse({ ...browse, numeric: DEFAULT_BROWSE.numeric });
  }

  function clearNumeric(column: NumericColumn) {
    const operation = operations[column];
    const columnActive = usesValues(operation) || operation.measure === "difference";
    const otherActive = NUMERIC_COLUMNS.some((key) => key !== column && usesValues(operations[key]));
    const group = otherActive ? numericState.unit : columnActive ? numericState.unitFilter : "all";
    applyNumeric(column, NO_OPERATION, group);
  }

  // A null inspection label also covers unsupported or conflicting associations.
  // Keep only confirmed absences across filters without issuing an extra read.
  const unassignedCandidate = cellPrimaryNucleus && current?.target === "cell" &&
    selected?.status === "selected" && selected.primary_nucleus_label == null ? selected.selection : null;
  const confirmsUnassigned = !!unassignedCandidate && [...(objectValues?.values() ?? [])].some(
    (entry) => entry.status === "ready" && entry.value?.status === "no_primary_nucleus",
  );
  useEffect(() => {
    if (confirmsUnassigned && unassignedCandidate) setConfirmedUnassigned(unassignedCandidate);
  }, [confirmsUnassigned, unassignedCandidate]);
  const noPrimaryNucleus = !!unassignedCandidate && (confirmsUnassigned || confirmedUnassigned === unassignedCandidate);

  function wellReading(source: string, feature: string): WellReading {
    const catalogue = catalogues.get(source);
    if (family === "Pinned" && !featureCoverage.get(source)?.has(feature)) return "unavailable";
    if (catalogue?.profile_status !== "available") return catalogue?.profile_status ?? "unavailable";
    if (!featureCoverage.get(source)?.get(feature)?.well) return "missing_column";
    const group = wellGroups.get(source);
    const entry = group === undefined ? undefined : well.readings.get(group)?.get(feature);
    if (entry?.status === "ready" && entry.value?.status === "revision_changed") return "well_revision_changed";
    return entry?.status === "ready" ? entry.value ?? "missing_column" : entry?.status ?? "loading";
  }

  function dmsoReading(source: string, feature: string): DmsoReading {
    const group = dmsoGroups.get(source);
    if (group === undefined) return "unavailable";
    if (family === "Pinned" && !featureCoverage.get(source)?.has(feature)) return "unavailable";
    if (!canReadDmso(source, feature)) return { status: "missing_column" };
    const entry = dmso.readings.get(group.cacheKey)?.get(feature);
    return entry?.status === "ready" ? entry.value ?? "unavailable" : entry?.status ?? "loading";
  }

  function objectReading(feature: IntensityFeature) {
    if (!current || !selected) return "unselected";
    if (family === "Pinned" && !featureCoverage.get(current.key)?.has(feature.id)) return "unavailable";
    if (!acceptsTarget(feature, current.target, cellPrimaryNucleus)) return "incompatible_target";
    if (selected.status !== "selected") return selected.status;
    if (!featureCoverage.get(current.key)?.get(feature.id)?.object) return "missing_column";
    const entry = objectValues?.get(feature.id);
    return entry?.status === "ready" ? entry.value ?? "missing_column" : entry?.status ?? "loading";
  }

  function differenceReading(column: "well" | "object", feature: IntensityFeature) {
    if (!activeSourceKey) return "unavailable";
    const well = wellReading(activeSourceKey, feature.id);
    const [value, baseline] = column === "well" ? [well, dmsoReading(activeSourceKey, feature.id)] :
      [objectReading(feature), well];
    const result = subtract(finiteValue(value), finiteValue(baseline));
    if (result !== null) return { status: "measured" as const, value: result };
    const valueStatus = typeof value === "string" ? value : value.status;
    const baselineStatus = typeof baseline === "string" ? baseline : baseline.status;
    if (valueStatus === "error" || baselineStatus === "error") return "error";
    if (valueStatus === "well_revision_changed" || baselineStatus === "well_revision_changed") {
      return "well_revision_changed";
    }
    return valueStatus !== "measured" ? valueStatus : baselineStatus;
  }

  const failed = discovery.failed || well.failed || dmso.failed || object.failed;
  function retry() {
    if (discovery.failed) discovery.retry();
    if (well.failed) well.retry();
    if (dmso.failed) dmso.retry();
    if (object.failed) object.retry();
  }

  return {
    activeSource, available, catalogueFeatures, catalogues, compartments, current, failed, families, family, filter, filterKey,
    hasDmso, hasFilters: metadataFiltered || unit !== "all", legacy, loading,
    noPrimaryNucleus, pins, pinnedIds, rows, selected, selectSource, showFeatures, target, toggleTarget, pick, pickModel,
    numeric: {
      ...operations, unit, units, unitCounts, wellAvailable, dmsoAvailable, objectAvailable,
      wellDifferenceAvailable, objectDifferenceAvailable,
      active: numericActive || wellOperation.measure === "difference" || objectOperation.measure === "difference",
      status: numericStatus, changedExport, apply: applyNumeric, clear: clearNumeric, clearUnit,
    },
    selectFamily, signalOptions, signals, totalFeatures: descriptors.length,
    applyPins, togglePin,
    applyFilter: (text: string) => updateFilters({ ...filters, text: text.trim() }),
    setCompartments: (choices: readonly IntensityCompartment[]) =>
      updateFilters({ ...filters, compartments: INTENSITY_COMPARTMENTS.filter((value) => choices.includes(value)) }),
    setSignals: (choices: readonly MeasurementSignal[]) =>
      updateFilters({ ...filters, signals: signalOptions.filter((value) => choices.includes(value)) }),
    differenceReading, dmsoReading, objectReading, retry, unsupported, wellReading,
  };
}

export type IntensityMeasurements = ReturnType<typeof useIntensityMeasurements>;
