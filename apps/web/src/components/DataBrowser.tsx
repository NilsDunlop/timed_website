import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { accessIssues, accessMessage, collectionIssue } from "../lib/accessIssues";
import type { components } from "../lib/api/dataserver-schema";
import {
  apiErrorMessage,
  connectorClient,
  dataServerClient,
  webClientHeaders,
} from "../lib/api/client";
import {
  carrySelectionAcrossDatasets,
  clearCollectionPlace,
  collectionCarriesWellBetweenPlates,
  collectionEntryName,
  dataSelectionHref,
  initialCollection,
  pathIsInCollection,
  readCollectionPlace,
  readCollectionPreference,
  writeCollectionPlace,
  writeCollectionPreference,
  type CollectionPlace,
  type DataCollection,
} from "../lib/collectionNavigation";
import { fieldSiteId } from "../lib/fieldPath";
import {
  channelLabelsMatch,
  imageAxisSize,
  imageChannelLabels,
} from "../lib/imageSummary";
import {
  METADATA_ONLY_LABEL,
  NO_MOA_CLASS_LABEL,
  canonicalWellAddress,
  compoundDoseChoices,
  compoundDoseLabel,
  doseLabel,
  hasOperaAnnotations,
  metadataLabels,
  operaPlateLabel,
  type PlateMetadata,
} from "../lib/plateMetadata";
import {
  EMPTY_TREATMENT_FILTERS,
  hasTreatmentFilters,
  treatmentWellMatcher,
} from "../lib/treatmentFilters";
import { plateWellUnion, type PlateWellCoordinate } from "../lib/plateWells";
import { viewerQueryHref, writeViewerLink } from "../lib/viewerLink";
import PlateMetadataPanel from "./PlateMetadataPanel";
import PlateGrid, {
  plateGridKey,
  type PlateGridWell,
} from "./PlateGrid";
import SiteSelector from "./SiteSelector";
import TreatmentFilters from "./TreatmentFilters";
import WellFilterPanel from "./WellFilterPanel";

type Dataset = components["schemas"]["DatasetRecord"];
type Entry = components["schemas"]["FilesystemEntry"];
type Summary =
  | components["schemas"]["ImageSummary"]
  | components["schemas"]["PlateSummary"];
type Field = components["schemas"]["FieldSummary"];
type Breadcrumb = { label: string; path: string | null };
type WellSelection = {
  datasetId: string;
  datasetName: string;
  collectionId: string | null;
  path: string;
  fields: Field[];
  fieldPath: string;
  channelLabels: string[];
  opera: boolean;
  timepointCount: number;
};
type RestoredWell = { selection: WellSelection | null; inspectedWell?: string };
type ViewerSource = {
  datasetId: string;
  imagePath: string;
};
type FocusedGridWell = { datasetId: string; address: string };
type WellHighlightMode = "gene" | "control";
type BusyAction = "plate" | "other";

const MAX_COMPARISON_SOURCES = 4;
type RememberedTrayWell = Pick<WellSelection, "datasetId" | "path" | "fieldPath">;

function wellFocus(datasetId: string, path: string): FocusedGridWell {
  return { datasetId, address: canonicalWellAddress(path) ?? path };
}

function readTrayHistory(): RememberedTrayWell[] {
  const entries: unknown = window.history.state?.timedComparisonTray;
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry: unknown): entry is RememberedTrayWell =>
    entry != null && typeof entry === "object" &&
    "datasetId" in entry && typeof entry.datasetId === "string" &&
    "path" in entry && typeof entry.path === "string" &&
    "fieldPath" in entry && typeof entry.fieldPath === "string",
  ).slice(0, MAX_COMPARISON_SOURCES);
}

const metadataColors = [
  "#3b82a0",
  "#b86b35",
  "#668f3d",
  "#9367a8",
  "#c24f65",
  "#9a812f",
];

function imageFromSummary(summary: Summary | null) {
  if (!summary) return null;
  return summary.kind === "image" ? summary : (summary.first_image ?? null);
}

function datasetHeadingName(dataset: Dataset, summary: Summary, collectionOpen: boolean): string {
  const basename = dataset.path.split(/[\\/]/).at(-1);
  if (summary.kind === "plate" && summary.first_image?.auto_contrast && basename?.startsWith("KURA_")) {
    const alias = operaPlateLabel(collectionEntryName(basename).slice("KURA_".length));
    if (alias) return dataset.name === basename ? alias : dataset.name;
  }
  return collectionOpen ? collectionEntryName(dataset.name) : dataset.name;
}

async function loadDatasetSummary(datasetId: string): Promise<Summary> {
  const result = await dataServerClient.GET("/api/datasets/{dataset_id}/summary", {
    params: { path: { dataset_id: datasetId } },
  });
  if (!result.data) {
    throw new Error(apiErrorMessage(result.error, "Could not load dataset summary"));
  }
  return result.data;
}

function pluralizeFilterLabel(label: string): string {
  const lower = label.toLocaleLowerCase();
  if (lower.endsWith("y")) return lower.slice(0, -1) + "ies";
  if (lower.endsWith("s")) return lower;
  return lower + "s";
}

function viewerHref(
  primary: ViewerSource,
  comparisons: ViewerSource[] = [],
  collectionId: string | null = null,
  returnDatasetId: string | null = null,
): string {
  return viewerQueryHref(
    writeViewerLink(new URLSearchParams(), {
      primary: { datasetId: primary.datasetId, path: primary.imagePath },
      comparisons: comparisons.map((comparison) => ({
        datasetId: comparison.datasetId,
        path: comparison.imagePath,
      })),
      collectionId,
      returnDatasetId,
    }),
  );
}

function ComparisonTray({
  wells,
  busy,
  returnDatasetId,
  onClear,
  onSelectField,
  onRemoveWell,
}: {
  wells: WellSelection[];
  busy: boolean;
  returnDatasetId: string | null;
  onClear: () => void;
  onSelectField: (
    datasetId: string,
    wellPath: string,
    fieldPath: string,
  ) => void;
  onRemoveWell: (datasetId: string, wellPath: string) => void;
}) {
  if (wells.length === 0) return null;
  const singleTimepoint = wells.every((well) => well.timepointCount <= 1);
  // Opera's selected field headers are checked by Viewer. The plate summary
  // carries only the first image's channel order.
  const channelMismatch = wells
    .slice(1)
    .some((well) => !(wells[0].opera && well.opera) &&
      !channelLabelsMatch(wells[0].channelLabels, well.channelLabels),
    );
  return (
    <div className="subpanel well-selection-panel" data-testid="well-selection">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Comparison tray</p>
          <h3>
            {wells.length === 1
              ? "Choose a site for side A"
              : "Choose a site for each well"}
          </h3>
        </div>
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={onClear}
        >
          Clear tray
        </button>
      </div>

      <div
        className={
          "comparison-field-grid" +
          (wells.length === 1 ? " comparison-field-grid-single" : "")
        }
        data-count={wells.length}
      >
        {wells.map((well, index) => (
          <div
            className="comparison-source-card"
            key={well.datasetId + "\u0000" + well.path}
          >
            <div className="comparison-source-heading">
              <span className="comparison-index" aria-hidden="true">
                {"ABCD"[index]}
              </span>
              <div className="comparison-source-identity">
                <strong>{well.datasetName}</strong>
                <div className="comparison-source-facts">
                  <small>{well.path}</small>
                  <SiteSelector
                    fields={well.fields}
                    value={well.fieldPath}
                    label={`Site for ${well.datasetName} ${well.path}`}
                    pane={"ABCD"[index]}
                    well={well.path}
                    disabled={busy}
                    onChange={(path) => onSelectField(well.datasetId, well.path, path)}
                  />
                </div>
              </div>
              <button
                type="button"
                className="text-button"
                aria-label={
                  "Remove " + well.datasetName + " " + well.path + " from tray"
                }
                disabled={busy}
                onClick={() => onRemoveWell(well.datasetId, well.path)}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="comparison-action">
        <p
          className="muted"
          data-testid={channelMismatch ? "comparison-guard" : undefined}
        >
          {channelMismatch
            ? "Comparison is unavailable because the selected fields have different channel labels."
            : wells.length === 1
              ? "Inspect side A now, or open another well to add side B."
              : singleTimepoint
                ? "Channels, pan, and zoom will stay synchronized."
                : "Time, channels, pan, and zoom will stay synchronized."}
        </p>
        {wells.length === 1 && wells[0].fieldPath && (
          <a
            className="button-link"
            data-testid="open-selected"
            href={viewerHref(
              {
                datasetId: wells[0].datasetId,
                imagePath: wells[0].fieldPath,
              },
              [],
              wells[0].collectionId,
              returnDatasetId,
            )}
          >
            {wells[0].timepointCount <= 1 ? "Open field" : "Open trajectory"}
          </a>
        )}
        {wells.length >= 2 &&
          wells.every((well) => well.fieldPath) &&
          (channelMismatch ? (
            <button
              type="button"
              className="button-link"
              data-testid="open-comparison"
              disabled
            >
              Compare {wells.length} {singleTimepoint ? "fields" : "trajectories"}
            </button>
          ) : (
            <a
              className="button-link"
              data-testid="open-comparison"
              href={viewerHref(
                {
                  datasetId: wells[0].datasetId,
                  imagePath: wells[0].fieldPath,
                },
                wells.slice(1).map((well) => ({
                  datasetId: well.datasetId,
                  imagePath: well.fieldPath,
                })),
                wells[0].collectionId,
                returnDatasetId,
              )}
            >
              Compare {wells.length}{" "}
              {singleTimepoint ? "fields" : "trajectories"}
            </a>
          ))}
      </div>
    </div>
  );
}

export default function DataBrowser() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [collections, setCollections] = useState<DataCollection[]>([]);
  const [profileId, setProfileId] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [activeCollectionId, setActiveCollectionId] = useState<string | null>(
    null,
  );
  const [collectionRootPath, setCollectionRootPath] = useState<string | null>(
    null,
  );
  const [breadcrumbs, setBreadcrumbs] = useState<Breadcrumb[]>([
    { label: "Data roots", path: null },
  ]);
  const [selected, setSelected] = useState<Dataset | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [metadata, setMetadata] = useState<PlateMetadata | null>(null);
  const [selectedWells, setSelectedWells] = useState<WellSelection[]>([]);
  const [focusedGridWell, setFocusedGridWell] =
    useState<FocusedGridWell | null>(null);
  const [wellHighlightMode, setWellHighlightMode] =
    useState<WellHighlightMode | null>(null);
  const [compoundFilter, setCompoundFilter] = useState("");
  const [moaFilter, setMoaFilter] = useState("");
  const [wellKind, setWellKind] = useState<"all" | "treatment" | "control">("all");
  const [treatmentFilters, setTreatmentFilters] = useState(EMPTY_TREATMENT_FILTERS);
  const [entryFilter, setEntryFilter] = useState("");
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const latestAction = useRef(0);
  const busy = busyAction != null;

  const activeCollection =
    collections.find((collection) => collection.id === activeCollectionId) ?? null;
  const isTimedCollection = activeCollection?.id === "timed";
  const currentPath = breadcrumbs.at(-1)?.path ?? null;

  const loadListing = useCallback(async (path: string | null) => {
    const result = await dataServerClient.GET("/api/fs/list", {
      params: { query: path ? { path } : {} },
    });
    if (!result.data) {
      throw new Error(apiErrorMessage(result.error, "Could not list data folder"));
    }
    setEntries(result.data.entries);
    return result.data.path;
  }, []);

  const loadDatasets = useCallback(async () => {
    const result = await dataServerClient.GET("/api/datasets");
    if (!result.data) {
      throw new Error(apiErrorMessage(result.error, "Could not list linked datasets"));
    }
    setDatasets(result.data.datasets);
    return result.data.datasets;
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      setBusyAction("other");
      try {
        const [profilesResult, sessionResult, linked] = await Promise.all([
          connectorClient.GET("/connector/profiles"),
          connectorClient.GET("/connector/session"),
          loadDatasets(),
        ]);
        if (!profilesResult.data) {
          throw new Error(
            apiErrorMessage(profilesResult.error, "Could not load connector profiles"),
          );
        }
        if (!sessionResult.data) {
          throw new Error(
            apiErrorMessage(sessionResult.error, "Could not load connector session"),
          );
        }
        const profile = profilesResult.data.find(
          (candidate) => candidate.id === sessionResult.data.profile_id,
        );
        const nextProfileId = profile?.id ?? "";
        const availableCollections = profile?.collections ?? [];
        const requested = new URLSearchParams(window.location.search);
        const rememberedCollectionId = nextProfileId
          ? readCollectionPreference(window.localStorage, nextProfileId)
          : null;
        const collection =
          availableCollections.length > 0
            ? initialCollection(
                availableCollections,
                requested.get("collection"),
                rememberedCollectionId,
              )
            : null;
        if (!active) return;
        setProfileId(nextProfileId);
        setCollections(availableCollections);
        setActiveCollectionId(collection?.id ?? null);
        // A dataset this account can't read is shown as unavailable, unopened.
        const blocked = collection
          ? collectionIssue(accessIssues(sessionResult.data.handshake), collection.path)
          : null;
        if (collection && blocked) {
          setUnavailable(accessMessage(blocked, availableCollections));
          setBreadcrumbs([{ label: collection.title, path: null }]);
          return;
        }
        const listedPath = await loadListing(collection?.path ?? null);
        const canonicalCollectionPath = collection
          ? (listedPath ?? collection.path)
          : null;
        setCollectionRootPath(canonicalCollectionPath);
        setBreadcrumbs(
          collection
            ? [{ label: collection.title, path: canonicalCollectionPath }]
            : [{ label: "Data roots", path: null }],
        );

        if (collection) {
          if (nextProfileId) {
            writeCollectionPreference(
              window.localStorage,
              nextProfileId,
              collection.id,
            );
          }
          const requestedDatasetId = requested.get("dataset");
          const rememberedPlace = nextProfileId
            ? readCollectionPlace(
                window.localStorage,
                nextProfileId,
                collection.id,
              )
            : null;
          const datasetId =
            requestedDatasetId ?? rememberedPlace?.datasetId ?? null;
          const reopened =
            linked.find(
              (dataset) =>
                dataset.id === datasetId &&
                pathIsInCollection(dataset.path, canonicalCollectionPath ?? collection.path),
            ) ?? null;
          replaceDataUrl(collection.id, reopened?.id ?? null);
          if (reopened) {
            const restorePlace =
              rememberedPlace?.datasetId === reopened.id
                ? rememberedPlace
                : null;
            try {
              const history = readTrayHistory();
              const restored = await selectDataset(
                reopened,
                collection,
                restorePlace,
                null,
                () => active,
              );
              if (!active) return;
              if (history.length > 0) {
                await restoreComparisonTray(
                  history, linked, canonicalCollectionPath ?? collection.path, collection,
                  restored?.selection ?? null,
                );
              }
              if (nextProfileId) {
                writeCollectionPlace(
                  window.localStorage,
                  nextProfileId,
                  collection.id,
                  {
                    datasetId: reopened.id,
                    wellPath: restored?.selection?.path ?? null,
                    fieldPath: restored?.selection?.fieldPath,
                    inspectedWell: restored?.inspectedWell,
                  },
                );
              }
            } catch {
              if (nextProfileId) {
                clearCollectionPlace(
                  window.localStorage,
                  nextProfileId,
                  collection.id,
                );
              }
              clearDatasetDetails();
              replaceDataUrl(collection.id);
            }
          } else if (
            rememberedPlace?.datasetId === datasetId &&
            nextProfileId
          ) {
            clearCollectionPlace(
              window.localStorage,
              nextProfileId,
              collection.id,
            );
          }
        } else if (linked.length > 0) {
          await selectDataset(linked[0], null, null, null, () => active);
        }
      } catch (reason) {
        if (active) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        if (active) {
          setBusyAction(null);
          setInitialized(true);
        }
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [loadDatasets, loadListing]);

  useEffect(() => {
    if (!initialized || !activeCollectionId) return;
    const entries = selectedWells.map(({ datasetId, path, fieldPath }) => ({ datasetId, path, fieldPath }));
    window.history.replaceState({ ...window.history.state, timedComparisonTray: entries }, "");
  }, [activeCollectionId, initialized, selectedWells]);

  async function run(
    action: (isCurrent: () => boolean) => Promise<void>,
    kind: BusyAction = "other",
  ) {
    const request = ++latestAction.current;
    const isCurrent = () => latestAction.current === request;
    setBusyAction(kind);
    setError("");
    try {
      await action(isCurrent);
    } catch (reason) {
      if (isCurrent()) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (isCurrent()) setBusyAction(null);
    }
  }

  function replaceDataUrl(
    collectionId: string | null,
    datasetId: string | null = null,
  ) {
    const url = new URL(dataSelectionHref(collectionId, datasetId), window.location.href);
    // Keep the served pathname so a Back navigation can reuse this entry's state.
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + url.search,
    );
  }

  function clearDatasetDetails() {
    setSelected(null);
    setSummary(null);
    setMetadata(null);
    setFocusedGridWell(null);
    setWellHighlightMode(null);
    clearMetadataFilters();
  }

  function rememberPlace(datasetId: string, well: WellSelection | null, inspectedWell?: string) {
    if (!profileId || !activeCollection) return;
    writeCollectionPlace(
      window.localStorage,
      profileId,
      activeCollection.id,
      { datasetId, wellPath: well?.path ?? null, fieldPath: well?.fieldPath, inspectedWell },
    );
  }

  function forgetPlace() {
    if (!profileId || !activeCollection) return;
    clearCollectionPlace(
      window.localStorage,
      profileId,
      activeCollection.id,
    );
  }

  function currentDatasetWell(): WellSelection | null {
    if (!selected) return null;
    const wells = selectedWells.filter((well) => well.datasetId === selected.id);
    const focused = focusedGridWell?.datasetId === selected.id
      ? wells.find((well) => canonicalWellAddress(well.path) === focusedGridWell.address)
      : null;
    return focused ?? wells[0] ?? null;
  }

  async function browse(entry: Entry) {
    await run(async () => {
      await loadListing(entry.path);
      setEntryFilter("");
      setBreadcrumbs((current) => [
        ...current,
        {
          label: activeCollection ? collectionEntryName(entry.name) : entry.name,
          path: entry.path,
        },
      ]);
    });
  }

  async function browseCrumb(index: number) {
    await run(async () => {
      const target = breadcrumbs[index];
      await loadListing(target.path);
      setEntryFilter("");
      setBreadcrumbs((current) => current.slice(0, index + 1));
    });
  }

  async function link(entry: Entry) {
    await run(async (isCurrent) => {
      const carrySource = collectionCarriesWellBetweenPlates(
        activeCollection?.id,
      )
        ? currentDatasetWell()
        : null;
      const result = await dataServerClient.POST("/api/datasets", {
        headers: webClientHeaders,
        body: { path: entry.path },
      });
      if (!result.data) {
        throw new Error(apiErrorMessage(result.error, "Could not link dataset"));
      }
      await loadDatasets();
      setBusyAction("plate");
      const restored = await selectDataset(
        result.data,
        activeCollection,
        null,
        carrySource,
        isCurrent,
      );
      if (activeCollection && isCurrent()) {
        replaceDataUrl(activeCollection.id, result.data.id);
        rememberPlace(result.data.id, restored?.selection ?? null, restored?.inspectedWell);
      }
    });
  }

  async function unlink(dataset: Dataset) {
    await run(async () => {
      const result = await dataServerClient.DELETE("/api/datasets/{dataset_id}", {
        headers: webClientHeaders,
        params: { path: { dataset_id: dataset.id } },
      });
      if (result.response.status !== 204) {
        throw new Error(apiErrorMessage(result.error, "Could not unlink dataset"));
      }
      const linked = await loadDatasets();
      setSelectedWells((current) =>
        current.filter((well) => well.datasetId !== dataset.id),
      );
      if (focusedGridWell?.datasetId === dataset.id) {
        setFocusedGridWell(null);
        setWellHighlightMode(null);
      }
      if (selected?.id === dataset.id) {
        clearDatasetDetails();
        const next = activeCollection
          ? linked.find((candidate) =>
              pathIsInCollection(
                candidate.path,
                collectionRootPath ?? activeCollection.path,
              ),
            )
          : linked[0];
        if (next) {
          await selectDataset(next);
          if (activeCollection) {
            replaceDataUrl(activeCollection.id, next.id);
            rememberPlace(next.id, null);
          }
        } else if (activeCollection) {
          replaceDataUrl(activeCollection.id);
          forgetPlace();
        }
      }
    });
  }

  async function chooseDataset(dataset: Dataset) {
    await run(async (isCurrent) => {
      const carrySource = collectionCarriesWellBetweenPlates(
        activeCollection?.id,
      )
        ? currentDatasetWell()
        : null;
      const restored = await selectDataset(
        dataset,
        activeCollection,
        null,
        carrySource,
        isCurrent,
      );
      if (activeCollection && isCurrent()) {
        replaceDataUrl(activeCollection.id, dataset.id);
        rememberPlace(dataset.id, restored?.selection ?? null, restored?.inspectedWell);
      }
    }, "plate");
  }

  async function selectDataset(
    dataset: Dataset,
    collection: DataCollection | null = activeCollection,
    restorePlace: CollectionPlace | null = null,
    carrySource: WellSelection | null = null,
    isCurrent = () => true,
  ): Promise<RestoredWell | null> {
    const [datasetSummary, metadataResult] = await Promise.all([
      loadDatasetSummary(dataset.id),
      dataServerClient.GET("/api/datasets/{dataset_id}/metadata", {
        params: { path: { dataset_id: dataset.id } },
      }),
    ]);
    if (!isCurrent()) return null;
    if (!metadataResult.data && metadataResult.response.status !== 404) {
      setError(apiErrorMessage(metadataResult.error, "Could not load plate metadata"));
    }
    setSelected(dataset);
    setSummary(datasetSummary);
    setMetadata(metadataResult.data ?? null);
    clearMetadataFilters();

    const inspectedCoordinate = restorePlace?.inspectedWell && datasetSummary.kind === "plate"
      ? plateWellUnion(datasetSummary, metadataResult.data?.wells ?? []).byAddress.get(restorePlace.inspectedWell)
      : undefined;
    const inspectedWell = inspectedCoordinate?.hasImages === false ? inspectedCoordinate.address : undefined;

    function restoreFocus(selection: WellSelection | null): RestoredWell {
      const path = inspectedWell ?? selection?.path;
      setFocusedGridWell(path ? wellFocus(dataset.id, path) : null);
      return { selection, inspectedWell };
    }

    const priorPath = restorePlace?.wellPath ?? carrySource?.path;
    const priorAddress = priorPath ? canonicalWellAddress(priorPath) : undefined;
    const restoreWell = priorPath && datasetSummary.kind === "plate"
      ? datasetSummary.wells.find((well) => well.path === priorPath || (
        priorAddress != null && canonicalWellAddress(well.row + well.column) === priorAddress
      ))
      : undefined;
    if (!restoreWell) {
      const inTray = datasetSummary.kind === "plate"
        ? selectedWells.find((well) => (
          well.datasetId === dataset.id && datasetSummary.wells.some((image) => image.path === well.path)
        ))
        : undefined;
      setWellHighlightMode(null);
      return restoreFocus(inTray ?? null);
    }
    const restoreWellPath = restoreWell.path;
    const existing = selectedWells.find(
      (well) =>
        well.datasetId === dataset.id && well.path === restoreWellPath,
    );
    if (existing) return restoreFocus(existing);
    if (
      selectedWells.length >= MAX_COMPARISON_SOURCES &&
      (!carrySource ||
        !selectedWells.some(
          (well) =>
            well.datasetId === carrySource.datasetId &&
            well.path === carrySource.path,
        ))
    ) {
      setWellHighlightMode(null);
      return restoreFocus(null);
    }
    try {
      const carriedField = carrySource?.fields.find((field) => field.path === carrySource.fieldPath);
      const restored = await loadWellSelection(
        dataset,
        datasetSummary,
        restoreWellPath,
        collection,
        restorePlace?.fieldPath,
        carriedField ? fieldSiteId(carriedField) : undefined,
      );
      if (!isCurrent()) return null;
      const nextSelections = restored && carrySelectionAcrossDatasets(
        selectedWells,
        restored,
        carrySource,
        MAX_COMPARISON_SOURCES,
      );
      if (!nextSelections) {
        setWellHighlightMode(null);
        return restoreFocus(null);
      }
      setSelectedWells(nextSelections);
      return restoreFocus(restored);
    } catch {
      if (!isCurrent()) return null;
      setWellHighlightMode(null);
      return restoreFocus(null);
    }
  }

  async function restoreComparisonTray(
    entries: RememberedTrayWell[],
    linked: Dataset[],
    rootPath: string,
    collection: DataCollection,
    restored: WellSelection | null,
  ) {
    const summaries = new Map<string, Promise<Summary>>();
    const results = await Promise.allSettled(entries.map(async (entry) => {
      if (restored?.datasetId === entry.datasetId && restored.path === entry.path) {
        const field = restored.fields.find((candidate) => candidate.path === entry.fieldPath);
        return field ? { ...restored, fieldPath: field.path } : restored;
      }
      const dataset = linked.find((candidate) => candidate.id === entry.datasetId);
      if (!dataset || !pathIsInCollection(dataset.path, rootPath)) return null;
      let summary = summaries.get(dataset.id);
      if (!summary) {
        summary = loadDatasetSummary(dataset.id);
        summaries.set(dataset.id, summary);
      }
      const plate = await summary;
      if (plate.kind !== "plate" || !plate.wells.some((well) => well.path === entry.path)) {
        return null;
      }
      return loadWellSelection(dataset, plate, entry.path, collection, entry.fieldPath);
    }));
    const wells = results.flatMap((result) =>
      result.status === "fulfilled" && result.value ? [result.value] : [],
    );
    if (wells.length) setSelectedWells(wells);
  }

  async function loadWellSelection(
    dataset: Dataset,
    datasetSummary: Summary,
    wellPath: string,
    collection: DataCollection | null,
    restoreFieldPath?: string,
    carriedSite?: string,
  ): Promise<WellSelection | null> {
    const selectedImage = imageFromSummary(datasetSummary);
    const channelLabels = selectedImage ? imageChannelLabels(selectedImage) : [];
    const timepointCount = selectedImage
      ? imageAxisSize(selectedImage, "t")
      : 1;
    const result = await dataServerClient.GET(
      "/api/datasets/{dataset_id}/wells/{well_path}",
      {
        params: {
          path: { dataset_id: dataset.id, well_path: wellPath },
        },
      },
    );
    if (!result.data) {
      throw new Error(apiErrorMessage(result.error, "Could not load well fields"));
    }
    const fields = result.data.fields;
    const field = fields.find((candidate) => candidate.path === restoreFieldPath)
      ?? (carriedSite == null ? undefined : fields.find((candidate) => fieldSiteId(candidate) === carriedSite))
      ?? fields.find((candidate) => candidate.x_um === 0 && candidate.y_um === 0)
      ?? fields[0];
    if (!field) return null;
    return {
      datasetId: dataset.id,
      datasetName: dataset.name,
      collectionId: collection?.id ?? null,
      path: wellPath,
      fields,
      fieldPath: field.path,
      channelLabels,
      opera: selectedImage?.auto_contrast === true,
      timepointCount,
    };
  }

  async function toggleWell(coordinate: PlateWellCoordinate) {
    if (!selected || !summary) return;
    const image = coordinate.image;
    if (!image) {
      setFocusedGridWell(wellFocus(selected.id, coordinate.address));
      rememberPlace(selected.id, currentDatasetWell(), coordinate.address);
      return;
    }
    const wellPath = image.path;
    if (
      selectedWells.some(
        (well) => well.datasetId === selected.id && well.path === wellPath,
      )
    ) {
      removeWell(selected.id, wellPath);
      return;
    }
    if (selectedWells.length >= MAX_COMPARISON_SOURCES) return;
    setFocusedGridWell({ datasetId: selected.id, address: coordinate.address });
    await run(async (isCurrent) => {
      const selection = await loadWellSelection(
        selected,
        summary,
        wellPath,
        activeCollection,
      );
      if (!selection || !isCurrent()) return;
      setSelectedWells((current) => {
        if (
          current.length >= MAX_COMPARISON_SOURCES ||
          current.some(
            (well) => well.datasetId === selected.id && well.path === wellPath,
          )
        ) {
          return current;
        }
        return [...current, selection];
      });
      rememberPlace(selected.id, selection);
    });
  }

  function selectField(datasetId: string, wellPath: string, fieldPath: string) {
    const focused = currentDatasetWell();
    if (focused?.datasetId === datasetId && focused.path === wellPath) {
      rememberPlace(datasetId, { ...focused, fieldPath }, inspectedMetadataWell);
    }
    setSelectedWells((current) =>
      current.map((well) =>
        well.datasetId === datasetId && well.path === wellPath
          ? { ...well, fieldPath }
          : well,
      ),
    );
  }

  function removeWell(datasetId: string, wellPath: string) {
    const remaining = selectedWells.filter(
      (well) => well.datasetId !== datasetId || well.path !== wellPath,
    );
    setSelectedWells(remaining);
    if (
      focusedGridWell?.datasetId === datasetId &&
      focusedGridWell.address === wellFocus(datasetId, wellPath).address
    ) {
      const fallback = [...remaining]
        .reverse()
        .find((well) => well.datasetId === datasetId);
      setFocusedGridWell(
        fallback ? wellFocus(fallback.datasetId, fallback.path) : null,
      );
      if (!fallback) setWellHighlightMode(null);
      if (selected?.id === datasetId) {
        rememberPlace(datasetId, fallback ?? null);
      }
    } else if (inspectedMetadataWell && selected?.id === datasetId) {
      const fallback = remaining.find((well) => well.datasetId === datasetId);
      rememberPlace(datasetId, fallback ?? null, inspectedMetadataWell);
    }
  }

  function clearSelectedWells() {
    setSelectedWells([]);
    if (!inspectedMetadataWell) setFocusedGridWell(null);
    setWellHighlightMode(null);
    if (selected && activeCollection) {
      rememberPlace(selected.id, null, inspectedMetadataWell);
    }
  }

  const plate = useMemo(
    () => plateWellUnion(summary?.kind === "plate" ? summary : null, metadata?.wells ?? []),
    [summary, metadata],
  );
  const metadataOnlyCount = Array.from(plate.byAddress.values()).filter((well) => !well.hasImages).length;
  const labels = metadataLabels(metadata);
  const focusedCoordinate = focusedGridWell && focusedGridWell.datasetId === selected?.id
    ? plate.byAddress.get(focusedGridWell.address)
    : undefined;
  const inspectedMetadataWell = focusedCoordinate?.hasImages === false ? focusedCoordinate.address : undefined;
  const focusedWellPath = focusedCoordinate?.address;
  const focusedWellMetadata = focusedCoordinate?.annotation;
  const opera = hasOperaAnnotations(metadata);
  const useTreatmentFinder = metadata?.available && Boolean(metadata.wells?.length) &&
    (opera || !metadata.labels);
  const hasUnreportedMoa = opera && (metadata?.wells ?? []).some(
    (well) => well.is_control === false && !well.moa?.trim(),
  );

  const compoundOptions = useMemo(
    () => metadata?.labels && !opera ? compoundDoseChoices(metadata.wells ?? []) : [],
    [metadata, opera],
  );

  const moaOptions = useMemo(
    () =>
      Array.from(
        new Set(
          (metadata?.wells ?? [])
            .map((well) => well.moa)
            .filter((moa): moa is string => Boolean(moa)),
        ),
      ).sort(),
    [metadata],
  );

  const moaColors = useMemo(
    () =>
      new Map(
        moaOptions.map((moa, index) => [
          moa,
          metadata?.category_colors?.[moa] ??
            metadataColors[index % metadataColors.length],
        ]),
      ),
    [metadata?.category_colors, moaOptions],
  );

  const filtersActive = useTreatmentFinder
    ? hasTreatmentFilters(treatmentFilters)
    : compoundFilter !== "" || moaFilter !== "" || wellKind !== "all";
  const matchesTreatment = useMemo(() => treatmentWellMatcher(metadata, treatmentFilters), [metadata, treatmentFilters]);
  const wellHighlightsActive = wellHighlightMode !== null;

  function clearMetadataFilters() {
    setCompoundFilter("");
    setMoaFilter("");
    setWellKind("all");
    setTreatmentFilters(EMPTY_TREATMENT_FILTERS);
  }

  const gridWells = useMemo(() => {
    const gridWells = new Map<string, PlateGridWell>();
    if (!selected) return gridWells;
    const trayPaths = new Set(
      selectedWells.filter((well) => well.datasetId === selected.id).map((well) => well.path),
    );
    for (const coordinate of plate.byAddress.values()) {
      const { address, row, column, image, hasImages, annotation: wellMetadata } = coordinate;
      const matchesMetadataFilters = !filtersActive || (useTreatmentFinder
        ? matchesTreatment(wellMetadata)
        : Boolean(
          wellMetadata &&
            (!compoundFilter || wellMetadata.compound === compoundFilter) &&
            (!moaFilter || wellMetadata.moa === moaFilter) &&
            (wellKind !== "control" || wellMetadata.is_control === true) &&
            (wellKind !== "treatment" || wellMetadata.is_control === false),
        ));
      const matchesWellHighlight =
        wellHighlightMode === "gene"
          ? Boolean(
              focusedWellMetadata?.compound &&
                wellMetadata?.compound === focusedWellMetadata.compound,
            )
          : wellHighlightMode === "control"
            ? Boolean(wellMetadata?.is_control)
            : true;
      const matches = matchesMetadataFilters && matchesWellHighlight;
      const inTray = image != null && trayPaths.has(image.path);
      const color = wellMetadata?.is_control
        ? "#7b8490"
        : wellMetadata?.moa
          ? moaColors.get(wellMetadata.moa)
          : undefined;
      const description = wellMetadata
        ? [
            wellMetadata.compound,
            wellMetadata.dose_um == null ? null : doseLabel(wellMetadata.dose_um, opera),
            wellMetadata.is_control
              ? labels.control
              : wellMetadata.moa || (opera && wellMetadata.is_control === false ? NO_MOA_CLASS_LABEL : null),
            hasImages ? null : METADATA_ONLY_LABEL,
          ]
            .filter(Boolean)
            .join(" \u00b7 ")
        : undefined;
      gridWells.set(plateGridKey(row, column), {
        id: address,
        address,
        row,
        column,
        color,
        selected: inTray,
        inspected: focusedCoordinate?.address === address,
        hasImages,
        matches,
        control: wellMetadata?.is_control ?? undefined,
        highlighted: (filtersActive || wellHighlightsActive) && matches,
        dimmed: (filtersActive || wellHighlightsActive) && !matches,
        disabled:
          busy ||
          (hasImages && selectedWells.length >= MAX_COMPARISON_SOURCES && !inTray),
        title: description,
      });
    }
    return gridWells;
  }, [
    busy,
    compoundFilter,
    filtersActive,
    focusedCoordinate?.address,
    focusedWellMetadata?.compound,
    labels.control,
    matchesTreatment,
    moaColors,
    moaFilter,
    opera,
    plate,
    selected,
    selectedWells,
    useTreatmentFinder,
    wellHighlightMode,
    wellHighlightsActive,
    wellKind,
  ]);

  const collectionEntries = activeCollection
    ? entries.filter((entry) => entry.kind !== "file" || Boolean(entry.ome_zarr))
    : entries;
  const showEntryFilter =
    activeCollection !== null && collectionEntries.length > 30;
  const normalizedEntryFilter = entryFilter.trim().toLowerCase();
  const visibleEntries =
    normalizedEntryFilter === ""
      ? collectionEntries
      : collectionEntries.filter((entry) => {
          const detail = entry.detail ?? "";
          return (
            collectionEntryName(entry.name)
              .toLowerCase()
              .includes(normalizedEntryFilter) ||
            detail.toLowerCase().includes(normalizedEntryFilter)
          );
        });
  const visibleDatasets = activeCollection
    ? datasets.filter((dataset) =>
        pathIsInCollection(
          dataset.path,
          collectionRootPath ?? activeCollection.path,
        ),
      )
    : datasets;

  if (!initialized) {
    return <p className="muted">Loading data browser...</p>;
  }

  return (
    <>
      {activeCollection ? (
        <header className="data-page-heading">
          <div>
            <h1>{activeCollection.title}</h1>
            {activeCollection.description && (
              <p className="lede">{activeCollection.description}</p>
            )}
          </div>
          <a className="change-dataset-link" href="/">
            Change dataset
          </a>
        </header>
      ) : (
        <>
          <h1>Browse datasets</h1>
          <p className="lede">
            Explore imaging datasets where they are stored, filter plate wells by
            experimental metadata, and open fields without copying the data.
          </p>
        </>
      )}
      <div className="page-grid">
      <section className="panel stack" aria-labelledby="browser-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">
              {activeCollection ? "Dataset" : "Filesystem"}
            </p>
            <h2 id="browser-heading">
              {activeCollection
                ? "Browse plates"
                : "Browse data roots"}
            </h2>
          </div>
          {busy && <span className="muted">Loading…</span>}
        </div>

        {error && (
          <div className="notice error" role="alert">
            <strong>{error}</strong>
            <p>
              If the connector is disconnected, return to <a href="/">Connect</a>.
            </p>
          </div>
        )}
        {unavailable && (
          <div className="notice warning" role="status">
            <strong>{unavailable}</strong>
            <p>
              Choose another dataset on <a href="/">Connect</a>, or ask the data owner
              for access.
            </p>
          </div>
        )}

        <nav className="breadcrumbs" aria-label="Data path">
          {breadcrumbs.map((crumb, index) => (
            <span key={(crumb.path ?? "roots") + String(index)}>
              {index > 0 && <span aria-hidden="true"> / </span>}
              <button
                type="button"
                className="text-button"
                disabled={busy || index === breadcrumbs.length - 1}
                onClick={() => browseCrumb(index)}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </nav>
        {currentPath && <code className="path">{currentPath}</code>}

        {showEntryFilter && (
          <label className="entry-filter">
            <span>Filter this dataset</span>
            <input
              type="search"
              value={entryFilter}
              placeholder="Filter plates and images"
              onChange={(event) => setEntryFilter(event.target.value)}
            />
          </label>
        )}

        <ul className="file-list" aria-label="Folder contents">
          {visibleEntries.map((entry) => (
            <li key={entry.path}>
              <div>
                <strong>
                  {activeCollection
                    ? collectionEntryName(entry.name)
                    : entry.name}
                </strong>
                {(!isTimedCollection || entry.ome_zarr?.kind !== "plate") && (
                  <span className="entry-kind">
                    {activeCollection && entry.detail
                      ? entry.detail
                      : entry.ome_zarr
                      ? "OME-Zarr " +
                        entry.ome_zarr.kind +
                        " · " +
                        entry.ome_zarr.version +
                        " · Zarr v" +
                        String(entry.ome_zarr.zarr_format)
                      : entry.kind}
                  </span>
                )}
              </div>
              {entry.ome_zarr &&
              (entry.ome_zarr.kind === "plate" ||
                entry.ome_zarr.kind === "image") ? (
                <button type="button" disabled={busy} onClick={() => link(entry)}>
                  {activeCollection ? "Open" : "Link"}
                </button>
              ) : entry.kind === "dir" ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => browse(entry)}
                >
                  Open folder
                </button>
              ) : null}
            </li>
          ))}
          {!busy && !unavailable && visibleEntries.length === 0 && (
            <li className="muted">
              {showEntryFilter && normalizedEntryFilter
                ? "No entries match this filter."
                : "Folder is empty."}
            </li>
          )}
        </ul>
      </section>

      <section className="panel stack" aria-labelledby="datasets-heading">
        <div>
          <p className="eyebrow">Registry</p>
          <h2 id="datasets-heading">
            {activeCollection ? "Opened plates" : "Linked datasets"}
          </h2>
        </div>
        {visibleDatasets.length === 0 ? (
          <p className="muted">
            {activeCollection
              ? "Open an OME-Zarr plate or image from the browser."
              : "Link an OME-Zarr plate or image from the browser."}
          </p>
        ) : (
          <ul className="dataset-list">
            {visibleDatasets.map((dataset) => (
              <li key={dataset.id} className={selected?.id === dataset.id ? "selected" : ""}>
                <button
                  type="button"
                  className="text-button dataset-name"
                  disabled={busyAction === "other"}
                  onClick={() => void chooseDataset(dataset)}
                >
                  {activeCollection
                    ? collectionEntryName(dataset.name)
                    : dataset.name}
                </button>
                {(!isTimedCollection || dataset.ome_zarr.kind !== "plate") && (
                  <span className="entry-kind">
                    {dataset.ome_zarr.kind} · OME-Zarr {dataset.ome_zarr.version}
                  </span>
                )}
                <button
                  type="button"
                  className="danger-link"
                  disabled={busy}
                  onClick={() => unlink(dataset)}
                >
                  {activeCollection ? "Remove" : "Unlink"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {selected && summary && (
        <section className="panel summary-panel stack" aria-labelledby="summary-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">{summary.kind}</p>
              <h2 id="summary-heading">
                {datasetHeadingName(selected, summary, activeCollection != null)}
              </h2>
            </div>
            {summary.kind === "image" && (
              <a
                className="button-link"
                href={viewerHref(
                  {
                    datasetId: selected.id,
                    imagePath: summary.path,
                  },
                  [],
                  activeCollection?.id ?? null,
                  selected.id,
                )}
              >
                Open image
              </a>
            )}
          </div>

          <dl className="status-grid">
            <div>
              <dt>Format</dt>
              <dd>
                OME-Zarr {summary.ome_zarr_version} · Zarr v{summary.zarr_format}
              </dd>
            </div>
            {summary.kind === "image" && summary.levels[0] && (
              <>
                <div>
                  <dt>Shape</dt>
                  <dd>{summary.levels[0].shape.join(" × ")}</dd>
                </div>
                <div>
                  <dt>Type</dt>
                  <dd>{summary.levels[0].dtype}</dd>
                </div>
              </>
            )}
            {summary.kind === "plate" && (
              <>
                {summary.physical_layout && metadataOnlyCount > 0 && (
                  <div>
                    <dt>Annotated wells</dt>
                    <dd>{metadata?.wells?.length ?? 0}</dd>
                  </div>
                )}
                <div>
                  <dt>{summary.physical_layout ? "Imaged wells" : "Wells"}</dt>
                  <dd>{summary.physical_layout ? plate.byAddress.size - metadataOnlyCount : plate.byAddress.size}</dd>
                </div>
                {summary.physical_layout && metadataOnlyCount > 0 && (
                  <div>
                    <dt>{METADATA_ONLY_LABEL}</dt>
                    <dd>{metadataOnlyCount}</dd>
                  </div>
                )}
                {(!summary.physical_layout || summary.acquisitions.length > 0) && (
                  <div>
                    <dt>Acquisitions</dt>
                    <dd>{summary.acquisitions.length || "Not specified"}</dd>
                  </div>
                )}
              </>
            )}
          </dl>

          {summary.kind === "plate" && (
            <>
              {useTreatmentFinder && metadata ? (
                <TreatmentFilters
                  key={selected.id}
                  metadata={metadata}
                  filters={treatmentFilters}
                  onChange={setTreatmentFilters}
                />
              ) : metadata?.available && metadata.labels && (
                <WellFilterPanel
                  title={"Find " + pluralizeFilterLabel(labels.compound)}
                  eyebrow="Well highlighting"
                  onClear={filtersActive ? clearMetadataFilters : undefined}
                >
                  <div className="metadata-filters">
                    <label>
                      <span>{labels.compound}</span>
                      <select
                        data-testid="compound-filter"
                        value={compoundFilter}
                        onChange={(event) => setCompoundFilter(event.target.value)}
                      >
                        <option value="">All {pluralizeFilterLabel(labels.compound)}</option>
                        {compoundOptions.map(({ compound, doses }) => (
                          <option key={compound} value={compound}>
                            {compoundDoseLabel(compound, doses)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{labels.moa}</span>
                      <select
                        data-testid="moa-filter"
                        value={moaFilter}
                        onChange={(event) => setMoaFilter(event.target.value)}
                      >
                        <option value="">All {pluralizeFilterLabel(labels.moa)}</option>
                        {moaOptions.map((moa) => (
                          <option key={moa} value={moa}>
                            {moa}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{labels.control}</span>
                      <select
                        data-testid="well-kind-filter"
                        value={wellKind}
                        onChange={(event) =>
                          setWellKind(
                            event.target.value as
                              | "all"
                              | "treatment"
                              | "control",
                          )
                        }
                      >
                        <option value="all">All wells</option>
                        <option value="treatment">Treatments</option>
                        <option value="control">{labels.control}</option>
                      </select>
                    </label>
                  </div>
                </WellFilterPanel>
              )}

              <PlateMetadataPanel
                metadata={metadata}
                presentation={metadata?.labels ? undefined : "data"}
                selectedWell={focusedWellPath}
                selectedAnnotation={focusedWellMetadata ?? null}
                hasImages={focusedCoordinate?.hasImages}
              />

              {metadata?.labels && focusedWellPath && focusedWellMetadata && (
                <section
                  className="subpanel stack"
                  aria-label={"Well highlights for " + focusedWellPath}
                  data-testid="well-highlight-controls"
                >
                  <div>
                    <p className="eyebrow">Selected well</p>
                    <h3>Highlight matching wells</h3>
                  </div>
                  <div
                    className="button-row"
                    role="group"
                    aria-label="Highlight wells"
                  >
                    <button
                      type="button"
                      className={wellHighlightMode === "gene" ? "" : "secondary"}
                      disabled={busy || !focusedWellMetadata.compound}
                      aria-pressed={wellHighlightMode === "gene"}
                      onClick={() =>
                        setWellHighlightMode((current) =>
                          current === "gene" ? null : "gene",
                        )
                      }
                    >
                      Same gene
                    </button>
                    <button
                      type="button"
                      className={
                        wellHighlightMode === "control" ? "" : "secondary"
                      }
                      disabled={busy}
                      aria-pressed={wellHighlightMode === "control"}
                      onClick={() =>
                        setWellHighlightMode((current) =>
                          current === "control" ? null : "control",
                        )
                      }
                    >
                      Controls
                    </button>
                  </div>
                </section>
              )}

              <div className="selection-hint">
                <strong>
                  {selectedWells.length === 0
                    ? "Select a well"
                    : selectedWells.length === 1
                      ? "One well selected"
                      : String(selectedWells.length) + " wells selected"}
                </strong>
                <span className="selection-help">
                  <button
                    type="button"
                    className="selection-info"
                    aria-label="Selection help"
                    aria-describedby="well-selection-help"
                  >
                    <svg viewBox="0 0 20 20" aria-hidden="true">
                      <circle cx="10" cy="10" r="8" />
                      <path d="M10 9v5M10 6.2v.1" />
                    </svg>
                  </button>
                  <span
                    id="well-selection-help"
                    className="selection-tooltip"
                    role="tooltip"
                  >
                    Choose one well to inspect it, or keep up to four wells in
                    the comparison tray while you move between linked
                    experiments.
                  </span>
                </span>
              </div>

              {metadata?.available && (
                <div
                  className="metadata-legend well-selector-legend"
                  aria-label="Well color legend"
                >
                  {moaOptions.map((moa) => (
                    <span key={moa}>
                      <i
                        aria-hidden="true"
                        style={
                          {
                            "--legend-color": moaColors.get(moa),
                          } as CSSProperties
                        }
                      />
                      {moa}
                    </span>
                  ))}
                  {hasUnreportedMoa && (
                    <span>
                      <i className="moa-unreported" aria-hidden="true" />
                      {NO_MOA_CLASS_LABEL}
                    </span>
                  )}
                  {(metadata.wells ?? []).some((well) => well.is_control) && (
                    <span>
                      <i className="control" aria-hidden="true" />
                      {labels.control}
                    </span>
                  )}
                  {metadataOnlyCount > 0 && (
                    <span><span aria-hidden="true">○</span> {METADATA_ONLY_LABEL}</span>
                  )}
                </div>
              )}

              <PlateGrid
                rows={plate.rows}
                columns={plate.columns}
                wells={gridWells}
                physicalLayout={plate.physicalLayout}
                onSelect={(well) => {
                  const coordinate = plate.byAddress.get(well.id);
                  if (coordinate) void toggleWell(coordinate);
                }}
              />

              <ComparisonTray
                wells={selectedWells}
                busy={busy}
                returnDatasetId={selected.id}
                onClear={clearSelectedWells}
                onSelectField={selectField}
                onRemoveWell={removeWell}
              />
            </>
          )}
        </section>
      )}
      {collections.length > 0 &&
        selectedWells.length > 0 &&
        (!selected || summary?.kind !== "plate") && (
          <section
            className="panel summary-panel stack"
            aria-label="Comparison tray"
          >
            <ComparisonTray
              wells={selectedWells}
              busy={busy}
              returnDatasetId={selected?.id ?? null}
              onClear={clearSelectedWells}
              onSelectField={selectField}
              onRemoveWell={removeWell}
            />
          </section>
        )}
      </div>
    </>
  );
}
