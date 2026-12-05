"""Projected reads from TIMED's private, read-only CellProfiler v1 exports."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from .file_memo import FileMemo, identity
from .measurement_models import (
    DmsoBlockValue,
    MeasurementFeature,
    MeasurementTarget,
    ObjectBlockStatus,
    ObjectBlockValue,
    ObjectMeasurementStatus,
    ProductCoverage,
    WellBlockValue,
    WellMeasurementStatus,
)
from .timed_measurement_dictionary import DECLARATION_DIGEST, FEATURES_BY_ID, declaration_digest

DNA: MeasurementFeature = "Nuc_Intensity_Mean_DNA"
ACTIN: MeasurementFeature = "Cell_Intensity_Mean_Actin"
_BRANCH = "cellprofiler"
_POPULATION = "all"
_DMSO_WINDOW = "hour"
_DMSO_STATISTICS = ("center", "n_values", "n_wells")
_MANIFESTS = FileMemo[dict[str, object]](32)
_DECLARATIONS = FileMemo[bool](32)
_LABEL_COLUMNS = {DNA: "primary_nucleus_label", ACTIN: "feature_cell_label"}
_TARGET_LABELS: dict[MeasurementTarget, str] = {
    "cell": "feature_cell_label",
    "nucleus": "primary_nucleus_label",
}
_IDENTITY = {"name": _BRANCH, "version": "1", "declaration_digest": DECLARATION_DIGEST}


@dataclass(frozen=True, slots=True)
class _ObjectFooter:
    features: frozenset[str]
    identity: dict[str, object]
    label_targets: frozenset[MeasurementTarget] = frozenset()


@dataclass(frozen=True, slots=True)
class _ProfileFooter:
    features: frozenset[str]
    identity: dict[str, object]
    wells: frozenset[tuple[str, str]]


@dataclass(frozen=True, slots=True)
class _DmsoFooter:
    features: frozenset[str]
    identity: dict[str, object]
    hourly_plates: frozenset[str]


_OBJECT_FOOTERS = FileMemo[_ObjectFooter](256)
_PROFILE_FOOTERS = FileMemo[_ProfileFooter](64)
_DMSO_FOOTERS = FileMemo[_DmsoFooter | None](32)


@dataclass(frozen=True, slots=True)
class MeasurementField:
    plate: str
    well: str
    site: int
    t: int


@dataclass(frozen=True, slots=True)
class ObjectPartition:
    file: Path
    manifest: Path
    features: frozenset[str]
    label_targets: frozenset[MeasurementTarget]
    cell_plan_digest: str | None
    nucleus_plan_digest: str | None
    verified: bool
    revision: str
    source_identity: object

    def target_digest(self, target: MeasurementTarget) -> str | None:
        return self.cell_plan_digest if target == "cell" else self.nucleus_plan_digest

    def require_current(self) -> None:
        if _revision(self.file, self.manifest) != self.revision:
            raise OSError("The object export changed while it was being read")


@dataclass(frozen=True, slots=True)
class ProfilePartition:
    median: Path
    counts: Path
    manifest: Path
    features: frozenset[str]
    well_scope: str
    source_identity: object

    def require_current(self, field: MeasurementField) -> None:
        scope = (field.plate, field.well, _POPULATION)
        if _revision(self.median, self.counts, self.manifest, scope=scope) != self.well_scope:
            raise OSError("The well profile changed while it was being read")


@dataclass(frozen=True, slots=True)
class DmsoPartition:
    file: Path
    manifest: Path
    # None means discovery could confirm the product but could not read its footer.
    features: frozenset[str] | None
    revision: str
    scope: str
    excluded_well: str
    maximum_support: int
    minimum_support: int

    def require_current(self) -> None:
        if _revision(self.file, self.manifest) != self.revision:
            raise OSError("The reference export changed while it was being read")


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
    if isinstance(value, str) and len(value) == 64 and set(value) <= set("0123456789abcdef"):
        return value
    return None


def _lookup(value: object, *keys: str) -> object:
    for key in keys:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def _footer_identity(source: pq.ParquetFile) -> dict[str, object]:
    try:
        value = json.loads((source.metadata.metadata or {}).get(b"timed.identity", b"{}"))
    except (UnicodeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _dtype(schema: pa.Schema, name: str) -> pa.DataType:
    index = schema.get_field_index(name)
    return schema.field(index).type if index >= 0 else pa.null()


def _string(dtype: pa.DataType) -> bool:
    return pa.types.is_string(dtype) or pa.types.is_large_string(dtype)


def _numeric(dtype: pa.DataType) -> bool:
    return pa.types.is_floating(dtype) or pa.types.is_integer(dtype)


def _read_object_footer(path: Path) -> _ObjectFooter:
    """Check the footer's projection without decoding any object rows."""
    with pq.ParquetFile(path) as source:
        schema = source.schema_arrow
        provenance = _footer_identity(source)
    if not all(_string(_dtype(schema, name)) for name in ("plate", "well")) or not all(
        pa.types.is_integer(_dtype(schema, name)) for name in ("site", "t")
    ):
        return _ObjectFooter(frozenset(), provenance)
    targets = {
        target
        for target, label in _TARGET_LABELS.items()
        if pa.types.is_integer(_dtype(schema, label))
    }
    return _ObjectFooter(
        frozenset(
            name
            for name in schema.names
            if (descriptor := FEATURES_BY_ID.get(name)) is not None
            and descriptor.join_target in targets
            and _numeric(_dtype(schema, name))
        ),
        provenance,
        frozenset(targets),
    )


def _revision(*paths: Path, scope: tuple[object, ...] = ()) -> str:
    revision = [(str(path), identity(path)) for path in paths]
    return sha256(repr((revision, scope)).encode()).hexdigest()


def _verified_object_identity(
    manifest: Path,
    record: dict[str, object],
    footer: dict[str, object],
    site: dict,
) -> bool:
    expected = record.get("identity")
    if not isinstance(expected, dict) or expected.get("featurizer") != _IDENTITY:
        return False
    if footer.get("site") != site or {k: v for k, v in footer.items() if k != "site"} != expected:
        return False
    declaration = record.get("declaration")
    return declaration is None or _DECLARATIONS.get(
        manifest, manifest, lambda: declaration_digest(declaration) == DECLARATION_DIGEST
    )


def object_partition(
    roots: Mapping[Path, Path],
    plate_path: Path,
    field: MeasurementField,
    *,
    strict_io: bool = False,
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
    revision = _revision(path, manifest)
    try:
        record = _MANIFESTS.get(manifest, manifest, lambda: _manifest(manifest))
    except OSError:
        if strict_io:
            raise
        return None
    except ValueError:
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
            footer = _OBJECT_FOOTERS.get(path, path, lambda: _read_object_footer(path))
    except OSError:
        if strict_io:
            raise
        return None
    except (ValueError, pa.ArrowException):
        return None
    partition = ObjectPartition(
        path,
        manifest,
        footer.features,
        footer.label_targets,
        _digest(site, "cell_label_plan_sha256"),
        _digest(site, "nucleus_label_plan_sha256"),
        _verified_object_identity(manifest, record, footer.identity, site),
        revision,
        record.get("identity"),
    )
    if strict_io:
        partition.require_current()
    return partition


def object_export_present(
    roots: Mapping[Path, Path], plate_path: Path, field: MeasurementField
) -> bool:
    location = _export_root(roots, plate_path)
    if location is None:
        return False
    root, directory = location
    return _confined_file(directory / f"{field.well}_s{field.site}.parquet", root) is not None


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


def _read_profile_footer(path: Path, *, counts: bool) -> _ProfileFooter:
    with pq.ParquetFile(path) as source:
        schema = source.schema_arrow
        provenance = _footer_identity(source)
        if not all(
            _string(_dtype(schema, name)) for name in ("plate", "well", "population")
        ) or not (pa.types.is_integer(_dtype(schema, "t"))):
            return _ProfileFooter(frozenset(), provenance, frozenset())
        product_dtype = pa.types.is_integer if counts else _numeric
        features = frozenset(
            name
            for name in schema.names
            if name in FEATURES_BY_ID and product_dtype(_dtype(schema, name))
        )
        keys = source.read(columns=["plate", "well", "population"])
    published = keys.filter(pc.equal(keys["population"], _POPULATION))
    return _ProfileFooter(
        features,
        provenance,
        frozenset(zip(published["plate"].to_pylist(), published["well"].to_pylist(), strict=True)),
    )


def _checked_profile_manifest(manifest: Path, plate: str) -> dict[str, object] | None:
    try:
        record = _MANIFESTS.get(manifest, manifest, lambda: _manifest(manifest))
    except (ValueError, UnicodeError):
        return None
    if (
        record.get("plate") != plate
        or record.get("complete") is not True
        or record.get("featurizer") != _BRANCH
        or _lookup(record, "identity", "sources", "table", "identity", "featurizer") != _IDENTITY
    ):
        return None
    return record


def profile_partition(
    roots: Mapping[Path, Path], plate_path: Path, field: MeasurementField
) -> tuple[ProductCoverage, ProfilePartition | None]:
    location = _export_root(roots, plate_path)
    if location is None:
        return "absent", None
    root, directory = location
    median = _confined_file(directory / "median.parquet", root)
    counts = _confined_file(directory / "n.parquet", root)
    if median is None or counts is None:
        return "absent", None
    manifest = _confined_file(directory / "manifest.json", root)
    if manifest is None:
        return "unsupported", None
    key = (field.plate, field.well)
    well_scope = _revision(median, counts, manifest, scope=(*key, _POPULATION))
    record = _checked_profile_manifest(manifest, field.plate)
    if record is None:
        return "unsupported", None
    expected = record.get("identity")
    published = _PROFILE_FOOTERS.get(
        median, median, lambda: _read_profile_footer(median, counts=False)
    )
    contributors = _PROFILE_FOOTERS.get(
        counts, counts, lambda: _read_profile_footer(counts, counts=True)
    )
    if published.identity != expected or contributors.identity != expected:
        return "unsupported", None
    if key not in published.wells or key not in contributors.wells:
        return "absent", None
    partition = ProfilePartition(
        median,
        counts,
        manifest,
        published.features & contributors.features,
        well_scope,
        _lookup(expected, "sources", "table", "identity"),
    )
    partition.require_current(field)
    return "available", partition


def _read_dmso_footer(path: Path) -> _DmsoFooter | None:
    with pq.ParquetFile(path) as source:
        schema = source.schema_arrow
        provenance = _footer_identity(source)
        if not all(
            _string(_dtype(schema, name))
            for name in ("plate", "population", "window", "left_out_well", "statistic")
        ) or not pa.types.is_integer(_dtype(schema, "t")):
            return None
        keys = source.read(columns=["plate", "population", "window", "t", "statistic"])
    hourly = keys.filter(
        pc.and_kleene(
            pc.and_kleene(
                pc.equal(keys["population"], _POPULATION), pc.equal(keys["window"], _DMSO_WINDOW)
            ),
            pc.and_kleene(pc.is_valid(keys["t"]), pc.equal(keys["statistic"], "center")),
        )
    )
    return _DmsoFooter(
        frozenset(
            name
            for name in schema.names
            if name in FEATURES_BY_ID and _numeric(_dtype(schema, name))
        ),
        provenance,
        frozenset(plate for plate in hourly["plate"].to_pylist() if isinstance(plate, str)),
    )


def dmso_partition(
    roots: Mapping[Path, Path],
    plate_path: Path,
    field: MeasurementField,
    *,
    strict_io: bool = False,
) -> DmsoPartition | None:
    location = _export_root(roots, plate_path)
    if location is None:
        return None
    root, directory = location
    reference = _confined_file(directory / "reference.parquet", root)
    manifest = _confined_file(directory / "manifest.json", root)
    if reference is None or manifest is None:
        return None
    revision = _revision(reference, manifest)
    record = _checked_profile_manifest(manifest, field.plate)
    expected = _lookup(record, "identity")
    controls = _lookup(expected, "controls")
    minimum = _lookup(expected, "parameters", "robust", "minimum_reference_wells")
    if (
        not isinstance(controls, list)
        or not controls
        or any(
            not isinstance(well, str) or not re.fullmatch(r"[A-Z]+[0-9]+", well)
            for well in controls
        )
        or len(set(controls)) != len(controls)
        or type(minimum) is not int
        or minimum <= 0
    ):
        return None
    try:
        # An inaccessible published reference should be retryable without a failed well lookup.
        with reference.open("rb"):
            footer = _DMSO_FOOTERS.get(reference, reference, lambda: _read_dmso_footer(reference))
        if (
            footer is None
            or footer.identity != expected
            or field.plate not in footer.hourly_plates
            or not footer.features
        ):
            return None
        features = footer.features
    except (OSError, pa.ArrowException):
        if strict_io:
            raise
        features = None
    excluded = field.well if field.well in controls else ""
    scope = (revision, field.plate, _POPULATION, _DMSO_WINDOW, excluded, _DMSO_STATISTICS)
    partition = DmsoPartition(
        reference,
        manifest,
        features,
        revision,
        sha256(repr(scope).encode()).hexdigest(),
        excluded,
        len(controls) - bool(excluded),
        minimum,
    )
    if strict_io:
        partition.require_current()
    return partition


def _block_rows(path: Path, keys: Mapping[str, str | int], ids: Sequence[str]) -> pa.Table:
    with pq.ParquetFile(path) as source:
        rows = source.read(columns=[*keys, *ids])
    predicates = iter(keys.items())
    key, expected = next(predicates)
    matching = pc.equal(rows[key], expected)
    for key, expected in predicates:
        matching = pc.and_kleene(matching, pc.equal(rows[key], expected))
    return rows.filter(matching)


def read_well_block(
    partition: ProfilePartition,
    field: MeasurementField,
    ids: Sequence[str],
) -> dict[str, WellBlockValue]:
    keys = {"plate": field.plate, "well": field.well, "t": field.t, "population": _POPULATION}
    present = [feature for feature in ids if feature in partition.features]
    medians = _block_rows(partition.median, keys, present)
    counts = _block_rows(partition.counts, keys, present)
    partition.require_current(field)
    return {feature: _block_well_value(medians, counts, feature) for feature in ids}


def _block_well_value(medians: pa.Table, counts: pa.Table, feature: str) -> WellBlockValue:
    if feature not in medians.column_names or feature not in counts.column_names:
        return WellBlockValue(status="missing_column")
    if medians.num_rows > 1 or counts.num_rows > 1:
        return WellBlockValue(status="ambiguous")
    if not medians.num_rows or not counts.num_rows:
        return WellBlockValue(status="unavailable")
    value, count = medians[feature][0].as_py(), counts[feature][0].as_py()
    if type(count) is not int or count < 0:
        return WellBlockValue(status="null")
    if count == 0:
        return WellBlockValue(status="no_contributors", n=0)
    if not FEATURES_BY_ID[feature].accepts(value):
        return WellBlockValue(status="null", n=count)
    return WellBlockValue(status="measured", value=value, n=count)


def _control_count(value: object) -> int | None:
    # The mixed-statistic reference columns store both centers and integral counts as floats.
    if type(value) is int or (type(value) is float and value.is_integer()):
        return int(value) if value >= 0 else None
    return None


def read_dmso_block(
    partition: DmsoPartition, field: MeasurementField, ids: Sequence[str]
) -> dict[str, DmsoBlockValue]:
    keys = {
        "plate": field.plate,
        "population": _POPULATION,
        "window": _DMSO_WINDOW,
        "t": field.t,
        "left_out_well": partition.excluded_well,
    }
    present = [feature for feature in ids if feature in (partition.features or ())]
    rows = _block_rows(partition.file, keys, ("statistic", *present))
    partition.require_current()
    indexes = {}
    for index, statistic in enumerate(rows["statistic"].to_pylist()):
        if statistic not in _DMSO_STATISTICS:
            continue
        if statistic in indexes:
            return dict.fromkeys(ids, DmsoBlockValue(status="ambiguous"))
        indexes[statistic] = index
    if len(indexes) != len(_DMSO_STATISTICS):
        return dict.fromkeys(ids, DmsoBlockValue(status="unavailable"))
    return {feature: _dmso_value(rows, indexes, partition, feature) for feature in ids}


def _dmso_value(
    rows: pa.Table, indexes: Mapping[str, int], partition: DmsoPartition, feature: str
) -> DmsoBlockValue:
    if feature not in rows.column_names:
        return DmsoBlockValue(status="missing_column")
    values = rows[feature]
    count = _control_count(values[indexes["n_values"]].as_py())
    wells = _control_count(values[indexes["n_wells"]].as_py())
    center = values[indexes["center"]].as_py()
    if count is None or wells is None or not count <= wells <= partition.maximum_support:
        return DmsoBlockValue(status="unavailable")
    if not FEATURES_BY_ID[feature].accepts(center):
        return DmsoBlockValue(status="unavailable", n_values=count, n_wells=wells)
    if count < partition.minimum_support:
        return DmsoBlockValue(status="insufficient_controls", n_values=count, n_wells=wells)
    return DmsoBlockValue(status="measured", value=center, n_values=count, n_wells=wells)


def _object_selection(
    partition: ObjectPartition,
    field: MeasurementField,
    target: MeasurementTarget,
    label: int,
    ids: Sequence[str],
    *,
    associate_nucleus: bool,
) -> tuple[pa.Table, int | None, ObjectBlockStatus | None]:
    """Resolve the picked row and, if requested, its unique nucleus ownership."""
    keys = {
        "plate": field.plate,
        "well": field.well,
        "site": field.site,
        "t": field.t,
    }
    columns = [_TARGET_LABELS[target], *ids]
    nucleus_column = _TARGET_LABELS["nucleus"]
    has_support = "nucleus" in partition.label_targets
    if associate_nucleus and has_support:
        columns.append(nucleus_column)
    frame = _block_rows(partition.file, keys, columns)
    rows = frame.filter(pc.equal(frame[_TARGET_LABELS[target]], label))
    partition.require_current()
    if not associate_nucleus or rows.num_rows != 1:
        return rows, None, None
    if not has_support:
        return rows, None, "missing_column"
    if not partition.nucleus_plan_digest:
        return rows, None, "unsupported"
    primary = rows[nucleus_column][0].as_py()
    if primary is None or primary <= 0:
        return rows, None, "no_primary_nucleus"
    if frame.filter(pc.equal(frame[nucleus_column], primary)).num_rows != 1:
        return rows, None, "ambiguous"
    return rows, primary, None


def inspect_object_row(
    partition: ObjectPartition,
    field: MeasurementField,
    target: MeasurementTarget,
    label: int,
) -> tuple[int, int | None]:
    rows, primary, _ = _object_selection(
        partition, field, target, label, (), associate_nucleus=target == "cell"
    )
    return rows.num_rows, primary


def read_object_block(
    partition: ObjectPartition,
    field: MeasurementField,
    target: MeasurementTarget,
    label: int,
    ids: Sequence[str],
) -> dict[str, ObjectBlockValue]:
    allowed = ("cell", "nucleus") if target == "cell" else ("nucleus",)
    feature_targets = {feature: FEATURES_BY_ID[feature].join_target for feature in ids}
    present = [
        feature
        for feature, join_target in feature_targets.items()
        if feature in partition.features and join_target in allowed
    ]
    associate_nucleus = target == "cell" and "nucleus" in feature_targets.values()
    rows, _, primary_status = _object_selection(
        partition, field, target, label, present, associate_nucleus=associate_nucleus
    )
    result = {}
    for feature, join_target in feature_targets.items():
        if join_target not in allowed:
            value = ObjectBlockValue(status="incompatible_target")
        elif primary_status is not None and join_target == "nucleus":
            value = ObjectBlockValue(status=primary_status)
        elif feature not in rows.column_names:
            value = ObjectBlockValue(status="missing_column")
        elif not rows.num_rows:
            value = ObjectBlockValue(status="unmatched")
        elif rows.num_rows > 1:
            value = ObjectBlockValue(status="ambiguous")
        else:
            raw = rows[feature][0].as_py()
            value = (
                ObjectBlockValue(status="measured", value=raw)
                if FEATURES_BY_ID[feature].accepts(raw)
                else ObjectBlockValue(status="null")
            )
        result[feature] = value
    return result
