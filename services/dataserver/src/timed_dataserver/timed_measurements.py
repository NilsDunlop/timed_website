"""Projected reads from TIMED's private, read-only CellProfiler v1 exports."""

from __future__ import annotations

import json
import math
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from .file_memo import FileMemo
from .measurement_models import MeasurementFeature, ObjectMeasurementStatus, WellMeasurementStatus

DNA: MeasurementFeature = "Nuc_Intensity_Mean_DNA"
ACTIN: MeasurementFeature = "Cell_Intensity_Mean_Actin"
_BRANCH = "cellprofiler"
_POPULATION = "all"
_MANIFESTS = FileMemo[dict[str, object]](32)
_OBJECT_FEATURES = FileMemo[frozenset[MeasurementFeature]](256)
_LABEL_COLUMNS = {DNA: "primary_nucleus_label", ACTIN: "feature_cell_label"}


@dataclass(frozen=True, slots=True)
class MeasurementField:
    plate: str
    well: str
    site: int
    t: int


@dataclass(frozen=True, slots=True)
class ObjectPartition:
    file: Path
    features: frozenset[MeasurementFeature]
    cell_plan_digest: str | None
    nucleus_plan_digest: str | None

    def digest(self, feature: MeasurementFeature) -> str | None:
        if feature not in self.features:
            return None
        return self.nucleus_plan_digest if feature == DNA else self.cell_plan_digest


@dataclass(frozen=True, slots=True)
class WellMeasurement:
    status: WellMeasurementStatus = "unavailable"
    value: float | None = None
    count: int | None = None
    well_covered: bool = False


def _export_root(roots: Mapping[Path, Path], plate: Path) -> tuple[Path, Path] | None:
    """Select the innermost collection and the plate's place in its export."""
    collections = [root for root in roots if plate != root and plate.is_relative_to(root)]
    if not collections:
        return None
    collection = max(collections, key=lambda path: len(path.parts))
    root = roots[collection]
    relative = plate.relative_to(collection)
    return root, root / _BRANCH / relative.parent / relative.name.removesuffix(".zarr")


def _confined_file(path: Path, root: Path) -> Path | None:
    try:
        resolved = path.resolve(strict=True)
        if resolved.is_relative_to(root) and resolved.is_file():
            return resolved
    except (OSError, RuntimeError):
        pass
    return None


def _manifest(path: Path) -> dict[str, object]:
    value = json.loads(path.read_text(encoding="utf-8"))
    return value if isinstance(value, dict) else {}


def _digest(site: dict, name: str) -> str | None:
    value = site.get(name)
    return value if isinstance(value, str) else None


def _read_object_features(path: Path) -> frozenset[MeasurementFeature]:
    """Check the footer's projection without decoding any object rows."""
    with pq.ParquetFile(path) as source:
        schema = source.schema_arrow

    def dtype(name: str) -> pa.DataType:
        index = schema.get_field_index(name)
        return schema.field(index).type if index >= 0 else pa.null()

    for name in ("plate", "well"):
        kind = dtype(name)
        if not pa.types.is_string(kind) and not pa.types.is_large_string(kind):
            return frozenset()
    if not all(pa.types.is_integer(dtype(name)) for name in ("site", "t")):
        return frozenset()
    return frozenset(
        feature
        for feature, label in _LABEL_COLUMNS.items()
        if pa.types.is_integer(dtype(label)) and pa.types.is_floating(dtype(feature))
    )


def object_partition(
    roots: Mapping[Path, Path], plate_path: Path, field: MeasurementField
) -> ObjectPartition | None:
    location = _export_root(roots, plate_path)
    if location is None:
        return None
    root, directory = location
    filename = f"{field.well}_s{field.site}.parquet"
    path = _confined_file(directory / filename, root)
    manifest = _confined_file(directory / "manifest.json", root)
    if path is None or manifest is None:
        return None
    try:
        record = _MANIFESTS.get(manifest, manifest, lambda: _manifest(manifest))
    except (OSError, ValueError):
        return None
    if (
        record.get("plate") != field.plate
        or record.get("complete") is not True
        or record.get("featurizer") != _BRANCH
    ):
        return None
    parts = record.get("parts")
    if not isinstance(parts, list):
        return None
    matches = [part for part in parts if isinstance(part, dict) and part.get("file") == filename]
    if len(matches) != 1:
        return None
    site = matches[0].get("site")
    if (
        not isinstance(site, dict)
        or site.get("well") != field.well
        or type(site.get("site")) is not int
        or site["site"] != field.site
    ):
        return None
    try:
        # Opening also rechecks access when a cached footer's identity is unchanged.
        with path.open("rb"):
            features = _OBJECT_FEATURES.get(path, path, lambda: _read_object_features(path))
    except (OSError, ValueError, pa.ArrowException):
        return None
    if not features:
        return None
    return ObjectPartition(
        path,
        features,
        _digest(site, "cell_label_plan_sha256"),
        _digest(site, "nucleus_label_plan_sha256"),
    )


def _project(
    source: pq.ParquetFile, keys: dict[str, str | int], feature: MeasurementFeature
) -> pa.Table:
    table = source.read(columns=[*keys, "t", feature])
    for key, value in keys.items():
        table = table.filter(pc.equal(table[key], value))
    return table


def _values(table: pa.Table, t: int, feature: MeasurementFeature) -> list:
    return table.filter(pc.equal(table["t"], t))[feature].to_pylist()


def _intensity(value: object) -> float | None:
    if type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 1:
        return float(value)
    return None


def read_well_measurement(
    roots: Mapping[Path, Path],
    plate_path: Path,
    field: MeasurementField,
    feature: MeasurementFeature,
) -> WellMeasurement:
    location = _export_root(roots, plate_path)
    if location is None:
        return WellMeasurement()
    root, directory = location
    median = _confined_file(directory / "median.parquet", root)
    counts = _confined_file(directory / "n.parquet", root)
    if median is None or counts is None:
        return WellMeasurement()
    keys = {"plate": field.plate, "well": field.well, "population": _POPULATION}
    try:
        with pq.ParquetFile(median) as published, pq.ParquetFile(counts) as contributors:
            median_rows = _project(published, keys, feature)
            count_rows = _project(contributors, keys, feature)
            covered = bool(median_rows.num_rows and count_rows.num_rows)
            if feature not in median_rows.column_names or feature not in count_rows.column_names:
                # Keep the selector visible if this well exports the other intensity.
                other = ACTIN if feature == DNA else DNA
                other_exported = covered and all(
                    source.schema_arrow.get_field_index(other) >= 0
                    for source in (published, contributors)
                )
                return WellMeasurement(well_covered=other_exported)
        values = _values(median_rows, field.t, feature)
        n_values = _values(count_rows, field.t, feature)
    except (OSError, ValueError, KeyError, pa.ArrowException):
        return WellMeasurement()
    if len(values) > 1 or len(n_values) > 1:
        return WellMeasurement("ambiguous", well_covered=covered)
    if not values or not n_values or type(n_values[0]) is not int or n_values[0] < 0:
        return WellMeasurement(well_covered=covered)
    value, count = _intensity(values[0]), n_values[0]
    if count == 0:
        return WellMeasurement("no_contributors", count=0, well_covered=covered)
    if value is None:
        return WellMeasurement(count=count, well_covered=covered)
    return WellMeasurement("measured", value, count, covered)


def read_object_measurement(
    partition: ObjectPartition,
    field: MeasurementField,
    feature: MeasurementFeature,
    label: int,
) -> tuple[ObjectMeasurementStatus, float | None]:
    label_column = _LABEL_COLUMNS[feature]
    keys = {"plate": field.plate, "well": field.well, "site": field.site, label_column: label}
    try:
        with pq.ParquetFile(partition.file) as source:
            values = _values(_project(source, keys, feature), field.t, feature)
    except (OSError, ValueError, KeyError, pa.ArrowException):
        return "unavailable", None
    if len(values) > 1:
        return "ambiguous", None
    if not values:
        return "unmatched", None
    value = _intensity(values[0])
    return ("unmatched", None) if value is None else ("measured", value)
