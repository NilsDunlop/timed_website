"""Well profiles and picks for TIMED's two verified CellProfiler features."""

from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Annotated

import anyio
import numpy as np
from fastapi import APIRouter, Depends, Query

from ..context import ServerContext, get_context
from ..errors import unprocessable
from ..mask_outlines import outline_mask, outline_png
from ..mask_reader import MaskNotFoundError, MaskRequestError
from ..mask_store import MaskStoreError
from ..measurement_models import (
    MeasurementFeature,
    MeasurementOutline,
    ObjectMeasurementResponse,
    WellMeasurementResponse,
)
from ..omezarr import OmeZarrError, timed_field_geometry
from ..readers import open_reader
from ..readers.base import MaskField
from ..readers.timed import TIMED_PRODUCTION_MODEL, TimedCollectionReader, TimedMaskPlane
from ..timed_measurements import (
    ACTIN,
    DNA,
    MeasurementField,
    ObjectPartition,
    WellMeasurement,
    object_partition,
    read_object_measurement,
    read_well_measurement,
)

router = APIRouter()

Context = Annotated[ServerContext, Depends(get_context)]
Well = Annotated[str, Query(pattern=r"^[A-Za-z]+[0-9]+$", max_length=16)]
Site = Annotated[int, Query(ge=0)]
Timepoint = Annotated[int, Query(ge=0, description="Displayed image's zero-based frame index")]
Coordinate = Annotated[int, Query(ge=0)]


@dataclass(frozen=True, slots=True)
class _Target:
    reader: TimedCollectionReader
    field: MeasurementField
    frame: int
    width: int
    height: int

    def partition(self) -> ObjectPartition | None:
        return object_partition(
            self.reader.ctx.timed_features, self.reader.dataset.path, self.field
        )

    def plane(
        self, partition: ObjectPartition, feature: MeasurementFeature
    ) -> TimedMaskPlane | None:
        source = self.reader.mask_source()
        digest = partition.digest(feature)
        if source is None or digest is None:
            return None
        try:
            return source.production_plane(
                MaskField(self.field.well, self.field.site),
                "nuclei" if feature == DNA else "cells",
                self.frame,
                digest,
            )
        except (OSError, RuntimeError, MaskNotFoundError, MaskRequestError, MaskStoreError):
            return None


def _target(reader: TimedCollectionReader, well: str, site: int, frame: int) -> _Target | None:
    image = reader.image_field(MaskField(well, site))
    if image is None:
        return None
    try:
        shape, times = timed_field_geometry(image)
    except OmeZarrError:
        return None
    if frame >= len(times):
        raise unprocessable(ValueError("Measurement timepoint is outside this field"))
    field = MeasurementField(
        reader.dataset.path.name.removesuffix(".zarr"), well, site, times[frame]
    )
    return _Target(reader, field, frame, shape[3], shape[2])


def _well(
    reader: TimedCollectionReader | None,
    well: str,
    site: int,
    frame: int,
    feature: MeasurementFeature,
    model: str | None,
) -> WellMeasurementResponse:
    target = _target(reader, well, site, frame) if reader is not None else None
    reading = WellMeasurement()
    available = can_pick = False
    if target is not None:
        reading = read_well_measurement(
            target.reader.ctx.timed_profiles, target.reader.dataset.path, target.field, feature
        )
        available = reading.well_covered
        partition = target.partition()
        if partition is not None:
            compatible = target.plane(partition, feature) is not None
            can_pick = compatible and model in (None, TIMED_PRODUCTION_MODEL)
            available = (
                available
                or compatible
                or (target.plane(partition, ACTIN if feature == DNA else DNA) is not None)
            )
    return WellMeasurementResponse(
        feature=feature,
        well=well,
        value=reading.value,
        n=reading.count,
        status=reading.status,
        aggregation="median",
        population="all",
        scope="well",
        scale="raw_0_1",
        available=available,
        can_pick=can_pick,
        pick_model=TIMED_PRODUCTION_MODEL if can_pick else None,
    )


def _outline(labels: np.ndarray, label: int) -> MeasurementOutline | None:
    selected = labels == label
    rows = np.flatnonzero(selected.any(axis=1))
    if not rows.size:
        return None
    columns = np.flatnonzero(selected.any(axis=0))
    y0, y1 = int(rows[0]), int(rows[-1]) + 1
    x0, x1 = int(columns[0]), int(columns[-1]) + 1
    # Pad so pixels on the bounding box and on the image edge still have a boundary.
    cropped = np.pad(selected[y0:y1, x0:x1], 1)
    boundary = outline_mask(cropped, width=2)[1:-1, 1:-1]
    encoded = base64.b64encode(outline_png(boundary, (255, 224, 109))).decode("ascii")
    return MeasurementOutline(data_url=f"data:image/png;base64,{encoded}", bounds=(x0, y0, x1, y1))


def _pick(
    reader: TimedCollectionReader | None,
    well: str,
    site: int,
    frame: int,
    feature: MeasurementFeature,
    model: str,
    x: int,
    y: int,
) -> ObjectMeasurementResponse:
    target = _target(reader, well, site, frame) if reader is not None else None
    unavailable = ObjectMeasurementResponse(
        feature=feature, status="unavailable", value=None, label=None, outline=None
    )
    if target is None:
        return unavailable
    if x >= target.width or y >= target.height:
        raise unprocessable(ValueError("Measurement point is outside this field"))
    partition = target.partition()
    if partition is None or feature not in partition.features:
        return unavailable
    plane = target.plane(partition, feature) if model == TIMED_PRODUCTION_MODEL else None
    if plane is None:
        return unavailable.model_copy(update={"status": "incompatible_run"})
    try:
        labels = plane.labels().labels
    except MaskStoreError:
        return unavailable
    label = int(labels[y, x])
    if label == 0:
        return unavailable.model_copy(update={"status": "background"})
    status, value = read_object_measurement(partition, target.field, feature, label)
    outline = _outline(labels, label) if status != "unavailable" else None
    return ObjectMeasurementResponse(
        feature=feature, status=status, value=value, label=label, outline=outline
    )


@router.get(
    "/api/datasets/{dataset_id}/measurements/well",
    response_model=WellMeasurementResponse,
)
async def measurement_well(
    ctx: Context,
    dataset_id: str,
    well: Well,
    site: Site,
    t: Timepoint,
    feature: MeasurementFeature,
    model: str | None = None,
) -> WellMeasurementResponse:
    reader = await open_reader(ctx, dataset_id)
    timed = reader if isinstance(reader, TimedCollectionReader) else None
    return await anyio.to_thread.run_sync(_well, timed, well.upper(), site, t, feature, model)


@router.get(
    "/api/datasets/{dataset_id}/measurements/pick",
    response_model=ObjectMeasurementResponse,
)
async def measurement_pick(
    ctx: Context,
    dataset_id: str,
    well: Well,
    site: Site,
    t: Timepoint,
    feature: MeasurementFeature,
    model: str,
    x: Coordinate,
    y: Coordinate,
) -> ObjectMeasurementResponse:
    reader = await open_reader(ctx, dataset_id)
    timed = reader if isinstance(reader, TimedCollectionReader) else None
    return await anyio.to_thread.run_sync(_pick, timed, well.upper(), site, t, feature, model, x, y)
