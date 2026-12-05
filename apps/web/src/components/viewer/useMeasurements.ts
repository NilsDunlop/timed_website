import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { dataServerClient } from "../../lib/api/client";
import type { paths } from "../../lib/api/dataserver-schema";
import { parseFieldPath } from "../../lib/fieldPath";
import type { ViewerSourceState } from "../../lib/viewerSources";

type WellOperation = paths["/api/datasets/{dataset_id}/measurements/well"]["get"];
type PickOperation = paths["/api/datasets/{dataset_id}/measurements/pick"]["get"];
export type MeasurementFeature = WellOperation["parameters"]["query"]["feature"];
export type WellMeasurement = WellOperation["responses"][200]["content"]["application/json"];
export type ObjectMeasurement = PickOperation["responses"][200]["content"]["application/json"];
type ObjectPayload = Omit<ObjectMeasurement, "outline"> & {
  outline: { data_url: string; bounds: number[] } | null;
};
export type ImagePoint = { x: number; y: number };

type Reading<T> =
  | { status: "loading" | "error" }
  | { status: "ready"; value: T };

type ScopedReading<T> = { scope: symbol; reading: Reading<T> };
type WellState = ScopedReading<WellMeasurement> & { available: boolean };
type Selection = ScopedReading<ObjectMeasurement> & {
  sourceKey: string;
};

export type SourceMeasurements = {
  well: Reading<WellMeasurement>;
  pick?: Reading<ObjectMeasurement>;
};

function objectReading(data: ObjectPayload | undefined): Reading<ObjectMeasurement> {
  if (!data || (data.outline && data.outline.bounds.length !== 4)) return { status: "error" };
  const outline = data.outline;
  return {
    status: "ready",
    value: {
      ...data,
      outline: outline == null ? null : {
        data_url: outline.data_url,
        bounds: [outline.bounds[0], outline.bounds[1], outline.bounds[2], outline.bounds[3]],
      },
    },
  };
}

export function useMeasurements(
  sources: readonly ViewerSourceState[],
  feature: MeasurementFeature,
  displayedTime: number | null,
  model: string | null,
  inspecting: boolean,
) {
  const requests = useMemo(() => {
    if (displayedTime == null) return [];
    return sources.flatMap((source) => {
      const field = parseFieldPath(source.path);
      if (!field || !source.loader[0]?.labels.includes("t")) return [];
      return [{
        key: source.readyKey,
        path: { dataset_id: source.datasetId },
        query: { ...field, t: displayedTime, feature, model: model ?? undefined },
      }];
    });
  }, [sources, feature, displayedTime, model]);
  // Each visit to a frame has a distinct scope, even when returning to the same time.
  const frame = useMemo(() => Symbol(), [requests]);
  const pickScope = useMemo(() => Symbol(), [frame, inspecting]);

  const [wells, setWells] = useState(() => new Map<string, WellState>());
  const [selection, setSelection] = useState<Selection | null>(null);
  const pendingPick = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    for (const { key, path, query } of requests) {
      const finish = (reading: Reading<WellMeasurement>) => {
        if (controller.signal.aborted) return;
        setWells((current) => new Map(current).set(key, {
          scope: frame,
          reading,
          available: reading.status === "ready" ? reading.value.available : current.get(key)?.available === true,
        }));
      };
      void dataServerClient.GET("/api/datasets/{dataset_id}/measurements/well", {
        params: { path, query },
        signal: controller.signal,
      }).then(({ data }) => finish(
        data ? { status: "ready", value: data } : { status: "error" },
      ), () => finish({ status: "error" }));
    }
    return () => controller.abort();
  }, [frame, requests]);

  useLayoutEffect(() => () => {
    pendingPick.current?.abort();
    pendingPick.current = null;
  }, [pickScope]);

  const bySource = useMemo(() => {
    const current = inspecting && selection?.scope === pickScope ? selection : null;
    const readings = new Map<string, SourceMeasurements>();
    for (const { key } of requests) {
      const well = wells.get(key);
      readings.set(key, {
        well: well?.scope === frame ? well.reading : { status: "loading" },
        pick: current?.sourceKey === key ? current.reading : undefined,
      });
    }
    return readings;
  }, [frame, inspecting, pickScope, requests, selection, wells]);

  const pick = useCallback((key: string, point: ImagePoint) => {
    const request = requests.find((candidate) => candidate.key === key);
    const well = bySource.get(key)?.well;
    if (!inspecting || !request || well?.status !== "ready" || !well.value.can_pick || !well.value.pick_model) {
      return;
    }
    const { path, query } = request;
    const pickModel = well.value.pick_model;
    pendingPick.current?.abort();
    const controller = new AbortController();
    pendingPick.current = controller;
    const loading: Selection = {
      sourceKey: key, scope: pickScope, reading: { status: "loading" },
    };
    setSelection(loading);
    const finish = (reading: Reading<ObjectMeasurement>) => {
      if (pendingPick.current !== controller) return;
      pendingPick.current = null;
      setSelection((selected) => selected === loading ? { ...loading, reading } : selected);
    };
    void dataServerClient.GET("/api/datasets/{dataset_id}/measurements/pick", {
      params: { path, query: { ...query, ...point, model: pickModel } },
      signal: controller.signal,
    }).then(({ data }) => finish(objectReading(data)), () => finish({ status: "error" }));
  }, [requests, bySource, inspecting, pickScope]);

  const available = requests.some(({ key }) => wells.get(key)?.available);

  return { available, bySource, pick };
}
