"""Well profiles and frame-local object measurements for verified TIMED exports."""

from __future__ import annotations

import base64
import hmac
import secrets
from collections.abc import Callable
from dataclasses import asdict, dataclass
from typing import Annotated, Literal

import anyio
import numpy as np
import pyarrow as pa
from fastapi import APIRouter, Depends, HTTPException, Query

from ..context import ServerContext, get_context
from ..errors import unprocessable
from ..mask_outlines import outline_mask, outline_png
from ..mask_reader import MaskNotFoundError, MaskRequestError
from ..mask_store import MaskStoreError
from ..measurement_models import (
    CatalogueFeature,
    DmsoBlockValue,
    InspectionResponse,
    MeasurementCatalogueResponse,
    MeasurementFeature,
    MeasurementOutline,
    MeasurementTarget,
    ObjectBlockResponse,
    ObjectBlockValue,
    ObjectMeasurementResponse,
    ProductCoverage,
    WellBlockResponse,
    WellBlockValue,
    WellMeasurementResponse,
)
from ..omezarr import OmeZarrError, timed_field_geometry
from ..readers import open_reader
from ..readers.base import MaskField
from ..readers.timed import TIMED_PRODUCTION_MODEL, TimedCollectionReader, TimedMaskPlane
from ..timed_measurement_dictionary import FEATURE_FAMILIES, FEATURES_BY_ID
from ..timed_measurements import (
    ACTIN,
    DNA,
    DmsoPartition,
    MeasurementField,
    ObjectPartition,
    ProfilePartition,
    WellMeasurement,
    dmso_partition,
    inspect_object_row,
    object_export_present,
    object_partition,
    profile_partition,
    read_dmso_block,
    read_object_block,
    read_object_measurement,
    read_well_block,
    read_well_measurement,
)

router = APIRouter()

Context = Annotated[ServerContext, Depends(get_context)]
Well = Annotated[str, Query(pattern=r"^[A-Za-z]+[0-9]+$", max_length=16)]
Site = Annotated[int, Query(ge=0)]
Timepoint = Annotated[int, Query(ge=0, description="Displayed image's zero-based frame index")]
Coordinate = Annotated[int, Query(ge=0)]
MAX_BLOCK_FEATURES = 25
FeatureBlock = Annotated[
    str,
    Query(max_length=2500, description="Comma-separated exact IDs, 1 to 25 features per block"),
]
ProfileProduct = Annotated[
    Literal["well", "dmso"],
    Query(description="Read well values or the published hourly DMSO reference"),
]
CatalogueFamily = Annotated[
    Literal[
        "Intensity",
        "AreaShape",
        "RadialDistribution",
        "Texture",
        "Colocalization",
        "Granularity",
        "Neighbors",
        "Organization",
        "Count",
        "all",
    ],
    Query(description="Measurement families to describe"),
]
WellScope = Annotated[
    str | None,
    Query(pattern=r"^[a-f0-9]{64}$", description="Expected well profile scope from the catalogue"),
]
DmsoScope = Annotated[
    str | None,
    Query(pattern=r"^[a-f0-9]{64}$", description="Expected DMSO scope from the catalogue"),
]
Selection = Annotated[str, Query(pattern=r"^[1-9][0-9]{0,19}\.[a-f0-9]{64}$")]
_SELECTION_KEY = secrets.token_bytes(32)


@dataclass(frozen=True, slots=True)
class _Target:
    reader: TimedCollectionReader
    field: MeasurementField
    frame: int
    width: int
    height: int
    times: tuple[int, ...]

    def partition(self, *, strict_io: bool = False) -> ObjectPartition | None:
        return object_partition(
            self.reader.ctx.timed_features,
            self.reader.dataset.path,
            self.field,
            strict_io=strict_io,
        )

    def plane(
        self, partition: ObjectPartition, feature: MeasurementFeature
    ) -> TimedMaskPlane | None:
        if feature not in partition.features:
            return None
        return self.target_plane(partition, "nucleus" if feature == DNA else "cell")

    def target_plane(
        self, partition: ObjectPartition, target: MeasurementTarget
    ) -> TimedMaskPlane | None:
        source = self.reader.mask_source()
        digest = partition.target_digest(target)
        if source is None or digest is None:
            return None
        try:
            return source.production_plane(
                MaskField(self.field.well, self.field.site),
                "nuclei" if target == "nucleus" else "cells",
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
    return _Target(reader, field, frame, shape[3], shape[2], times)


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


def _features(raw: str) -> tuple[str, ...]:
    ids = tuple(raw.split(","))
    if not 1 <= len(ids) <= MAX_BLOCK_FEATURES or len(set(ids)) != len(ids):
        raise unprocessable(ValueError("A measurement block needs 1 to 25 distinct feature IDs"))
    if any(feature not in FEATURES_BY_ID for feature in ids):
        raise unprocessable(ValueError("Unknown measurement feature ID"))
    return ids


async def _run_block[T](func: Callable[[], T]) -> T:
    try:
        return await anyio.to_thread.run_sync(func)
    except (OSError, pa.ArrowException, KeyError, ValueError) as exc:
        raise HTTPException(503, "The measurement export could not be read") from exc


def _profile_product(target: _Target) -> tuple[ProductCoverage, ProfilePartition | None]:
    return profile_partition(
        target.reader.ctx.timed_profiles, target.reader.dataset.path, target.field
    )


def _dmso_product(target: _Target, *, strict_io: bool = False) -> DmsoPartition | None:
    return dmso_partition(
        target.reader.ctx.timed_profiles,
        target.reader.dataset.path,
        target.field,
        strict_io=strict_io,
    )


def _object_product(
    target: _Target,
    profile: ProfilePartition | None,
) -> tuple[ProductCoverage, ObjectPartition | None]:
    partition = target.partition(strict_io=True)
    if partition is not None:
        compatible = profile is None or profile.source_identity == partition.source_identity
        return (
            ("available", partition) if partition.verified and compatible else ("unsupported", None)
        )
    if object_export_present(
        target.reader.ctx.timed_features, target.reader.dataset.path, target.field
    ):
        return "unsupported", None
    return "absent", None


def _target_coverage(
    partition: ObjectPartition, target: MeasurementTarget, features: frozenset[str]
) -> bool:
    if target not in partition.label_targets:
        return False
    join_targets = {FEATURES_BY_ID[feature].join_target for feature in features}
    return target in join_targets or (
        target == "cell" and "nucleus" in join_targets and partition.nucleus_plan_digest is not None
    )


def _catalogue(target: _Target | None, family: CatalogueFamily) -> MeasurementCatalogueResponse:
    if target is None:
        return MeasurementCatalogueResponse(
            features=[],
            profile_status="absent",
            object_status="absent",
            well_scope=None,
            producer_times=[],
            pick_model=None,
            targets=[],
        )
    profile_status, profile = _profile_product(target)
    dmso = _dmso_product(target)
    object_status, product = _object_product(target, profile)
    wells = profile.features if profile else frozenset()
    objects = product.features if product else frozenset()
    references = dmso.features if dmso and dmso.features is not None else frozenset()
    covered = wells | objects | references
    requested = FEATURE_FAMILIES if family == "all" else (family,)
    descriptors = []
    for name in requested:
        group = FEATURE_FAMILIES[name]
        available = [descriptor for descriptor in group if descriptor.id in covered]
        if available:
            descriptors.extend(group if name in ("Intensity", "AreaShape") else available)
    reference_coverage_known = dmso is None or dmso.features is not None
    if reference_coverage_known and not any(item.id in references for item in descriptors):
        dmso = None
    combined_reference = family == "all" and dmso is not None
    features = [
        CatalogueFeature(
            **asdict(descriptor),
            well=descriptor.id in wells,
            object=descriptor.id in objects,
            dmso=descriptor.id in references
            if reference_coverage_known and (descriptor.family != "Intensity" or combined_reference)
            else None,
        )
        for descriptor in descriptors
    ]
    targets: list[MeasurementTarget] = []
    if product is not None:
        inspection_ids = frozenset(feature.id for feature in features if feature.object)
        for kind in ("cell", "nucleus"):
            if (
                _target_coverage(product, kind, inspection_ids)
                and target.target_plane(product, kind) is not None
            ):
                targets.append(kind)
    return MeasurementCatalogueResponse(
        features=features,
        profile_status=profile_status,
        object_status=object_status,
        well_scope=profile.well_scope if profile else None,
        producer_times=list(target.times),
        pick_model=TIMED_PRODUCTION_MODEL if targets else None,
        targets=targets,
        cell_primary_nucleus="cell" in targets,
        dmso_scope=dmso.scope if dmso and features else None,
        dmso_excluded_well=(dmso.excluded_well or None) if dmso and features else None,
    )


def _well_block(
    target: _Target | None, ids: tuple[str, ...], scope: str | None
) -> WellBlockResponse:
    status, partition = _profile_product(target) if target is not None else ("absent", None)
    if scope is not None and (partition is None or partition.well_scope != scope):
        value = WellBlockValue(status="revision_changed")
    elif target is not None and partition is not None:
        return WellBlockResponse(values=read_well_block(partition, target.field, ids))
    else:
        value = WellBlockValue(status="unsupported" if status == "unsupported" else "unavailable")
    return WellBlockResponse(values=dict.fromkeys(ids, value))


def _dmso_block(
    target: _Target | None, ids: tuple[str, ...], scope: str | None
) -> WellBlockResponse:
    partition = _dmso_product(target, strict_io=True) if target is not None else None
    if scope is not None and (partition is None or partition.scope != scope):
        return WellBlockResponse(
            values={}, dmso=dict.fromkeys(ids, DmsoBlockValue(status="revision_changed"))
        )
    if target is not None and partition is not None:
        return WellBlockResponse(values={}, dmso=read_dmso_block(partition, target.field, ids))
    return WellBlockResponse(
        values={}, dmso=dict.fromkeys(ids, DmsoBlockValue(status="unavailable"))
    )


def _selection_token(
    target: _Target,
    partition: ObjectPartition,
    plane: TimedMaskPlane,
    kind: MeasurementTarget,
    label: int,
) -> str:
    # The production label is read once from the clicked pixel. A block request
    # can use it only for the same linked field/frame, run and export revision.
    scope = (
        target.reader.dataset.record.id,
        target.field,
        target.frame,
        TIMED_PRODUCTION_MODEL,
        kind,
        partition.target_digest(kind),
        partition.revision,
        plane.key,
        label,
    )
    signature = hmac.digest(_SELECTION_KEY, repr(scope).encode(), "sha256").hex()
    return f"{label}.{signature}"


def _inspect(
    target: _Target | None,
    kind: MeasurementTarget,
    model: str,
    x: int,
    y: int,
) -> InspectionResponse:
    if target is None:
        return InspectionResponse(status="unavailable")
    if x >= target.width or y >= target.height:
        raise unprocessable(ValueError("Measurement point is outside this field"))
    _, profile = _profile_product(target)
    status, partition = _object_product(target, profile)
    if partition is None:
        return InspectionResponse(
            status="unsupported" if status == "unsupported" else "unavailable"
        )
    if not _target_coverage(partition, kind, partition.features):
        return InspectionResponse(status="unavailable")
    plane = target.target_plane(partition, kind) if model == TIMED_PRODUCTION_MODEL else None
    if plane is None:
        return InspectionResponse(status="incompatible_run")
    try:
        labels = plane.labels().labels
    except MaskStoreError as exc:
        raise HTTPException(503, "The production mask could not be read") from exc
    label = int(labels[y, x])
    if label <= 0:
        return InspectionResponse(status="background")
    outline = _outline(labels, label)
    matches, primary_nucleus = inspect_object_row(partition, target.field, kind, label)
    if matches != 1:
        return InspectionResponse(
            status="ambiguous" if matches else "unmatched", label=label, outline=outline
        )
    return InspectionResponse(
        status="selected",
        label=label,
        outline=outline,
        selection=_selection_token(target, partition, plane, kind, label),
        primary_nucleus_label=primary_nucleus,
    )


def _object_block(
    target: _Target | None,
    kind: MeasurementTarget,
    model: str,
    selection: str,
    ids: tuple[str, ...],
) -> ObjectBlockResponse:
    if target is None:
        value = ObjectBlockValue(status="unavailable")
        return ObjectBlockResponse(values=dict.fromkeys(ids, value))
    _, profile = _profile_product(target)
    status, partition = _object_product(target, profile)
    if partition is None:
        value = ObjectBlockValue(status="unsupported" if status == "unsupported" else "unavailable")
        return ObjectBlockResponse(values=dict.fromkeys(ids, value))
    label = int(selection.partition(".")[0])
    plane = target.target_plane(partition, kind) if model == TIMED_PRODUCTION_MODEL else None
    if plane is None or not hmac.compare_digest(
        selection, _selection_token(target, partition, plane, kind, label)
    ):
        raise unprocessable(
            ValueError("The selection does not match this frame and inspection target")
        )
    return ObjectBlockResponse(values=read_object_block(partition, target.field, kind, label, ids))


async def _timed_target(
    ctx: ServerContext,
    dataset_id: str,
    well: str,
    site: int,
    t: int = 0,
) -> _Target | None:
    reader = await open_reader(ctx, dataset_id)
    if not isinstance(reader, TimedCollectionReader):
        return None
    return await _run_block(lambda: _target(reader, well.upper(), site, t))


@router.get(
    "/api/datasets/{dataset_id}/measurements/catalogue",
    response_model=MeasurementCatalogueResponse,
)
async def measurement_catalogue(
    ctx: Context, dataset_id: str, well: Well, site: Site, family: CatalogueFamily = "Intensity"
) -> MeasurementCatalogueResponse:
    target = await _timed_target(ctx, dataset_id, well, site)
    return await _run_block(lambda: _catalogue(target, family))


@router.get(
    "/api/datasets/{dataset_id}/measurements/well-block",
    response_model=WellBlockResponse,
)
async def measurement_well_block(
    ctx: Context,
    dataset_id: str,
    well: Well,
    site: Site,
    t: Timepoint,
    features: FeatureBlock,
    product: ProfileProduct = "well",
    well_scope: WellScope = None,
    dmso_scope: DmsoScope = None,
) -> WellBlockResponse:
    ids = _features(features)
    target = await _timed_target(ctx, dataset_id, well, site, t)
    return await _run_block(
        lambda: (
            _dmso_block(target, ids, dmso_scope)
            if product == "dmso"
            else _well_block(target, ids, well_scope)
        )
    )


@router.get(
    "/api/datasets/{dataset_id}/measurements/inspect",
    response_model=InspectionResponse,
)
async def measurement_inspect(
    ctx: Context,
    dataset_id: str,
    well: Well,
    site: Site,
    t: Timepoint,
    model: str,
    target: MeasurementTarget,
    x: Coordinate,
    y: Coordinate,
) -> InspectionResponse:
    field = await _timed_target(ctx, dataset_id, well, site, t)
    return await _run_block(lambda: _inspect(field, target, model, x, y))


@router.get(
    "/api/datasets/{dataset_id}/measurements/object-block",
    response_model=ObjectBlockResponse,
)
async def measurement_object_block(
    ctx: Context,
    dataset_id: str,
    well: Well,
    site: Site,
    t: Timepoint,
    model: str,
    target: MeasurementTarget,
    selection: Selection,
    features: FeatureBlock,
) -> ObjectBlockResponse:
    ids = _features(features)
    field = await _timed_target(ctx, dataset_id, well, site, t)
    return await _run_block(lambda: _object_block(field, target, model, selection, ids))
