import { useEffect, useLayoutEffect, useMemo, useState } from "react";

export const INTENSITY_BLOCK_SIZE = 25;
const CONCURRENT_BLOCKS = 2;

type Reading<Value> = { status: "ready"; value: Value | undefined } | { status: "error" };
type Readings<Value> = Map<string, Map<string, Reading<Value>>>;
type Batch = { group: string; ids: readonly string[]; controller: AbortController };

export type ValueRequest<Request> = {
  ids: ReadonlySet<string>;
  request: (features: string) => Request;
};

const EMPTY_READINGS = new Map<never, never>();

/** Cache individual columns so changed filters can reuse any overlapping reads. */
export function useMeasurementValues<Request, Value>(
  scope: symbol,
  requests: ReadonlyMap<string, ValueRequest<Request>>,
  load: (request: Request, signal: AbortSignal) => Promise<{ values: Record<string, Value> } | undefined>,
) {
  const [state, setState] = useState<{ scope: symbol; readings: Readings<Value> }>();
  const readings: Readings<Value> = state?.scope === scope ? state.readings : EMPTY_READINGS;
  const pending = useMemo(() => new Set<Batch>(), [scope]);

  useLayoutEffect(() => () => {
    for (const { controller } of pending) controller.abort();
    pending.clear();
  }, [pending]);

  useEffect(() => {
    const inflight = new Map<string, Set<string>>();
    for (const batch of pending) {
      const wanted = requests.get(batch.group)?.ids;
      const values = readings.get(batch.group);
      if (batch.ids.every((id) => values?.has(id))) {
        pending.delete(batch);
      } else if (!batch.ids.some((id) => wanted?.has(id))) {
        batch.controller.abort();
        pending.delete(batch);
      } else {
        const ids = inflight.get(batch.group) ?? new Set<string>();
        batch.ids.forEach((id) => ids.add(id));
        inflight.set(batch.group, ids);
      }
    }

    for (const [group, request] of requests) {
      const existing = readings.get(group);
      const loading = inflight.get(group);
      const missing = [...request.ids].filter((id) => !existing?.has(id) && !loading?.has(id));
      for (let offset = 0; offset < missing.length; offset += INTENSITY_BLOCK_SIZE) {
        if (pending.size >= CONCURRENT_BLOCKS) return;
        const ids = missing.slice(offset, offset + INTENSITY_BLOCK_SIZE);
        const controller = new AbortController();
        pending.add({ group, ids, controller });
        const settle = (result?: { values: Record<string, Value> }) => {
          if (controller.signal.aborted) return;
          setState((previous) => {
            if (controller.signal.aborted) return previous;
            const next = new Map(previous?.scope === scope ? previous.readings : undefined);
            const values = new Map(next.get(group));
            for (const id of ids) {
              values.set(id, result ? { status: "ready", value: result.values[id] } : { status: "error" });
            }
            next.set(group, values);
            return { scope, readings: next };
          });
        };
        void load(request.request(ids.join(",")), controller.signal).then(settle, () => settle());
      }
    }
  }, [load, pending, readings, requests, scope]);

  const failed = [...requests].some(([group, request]) =>
    [...request.ids].some((id) => readings.get(group)?.get(id)?.status === "error"));

  function retry() {
    setState((previous) => {
      if (previous?.scope !== scope) return previous;
      const next: Readings<Value> = new Map();
      for (const [group, values] of previous.readings) {
        next.set(group, new Map([...values].filter(([, entry]) => entry.status !== "error")));
      }
      return { scope, readings: next };
    });
  }

  return { readings, failed, retry };
}
