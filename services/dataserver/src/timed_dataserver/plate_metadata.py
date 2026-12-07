"""Read optional TIMED plate and acquisition metadata from a configured root."""

from __future__ import annotations

import csv
import json
import math
import re
from pathlib import Path
from sys import float_info
from typing import Any

import pyarrow as pa
import pyarrow.dataset as ds

from .file_memo import FileMemo
from .models import (
    AcquisitionChannelSummary,
    MetadataDetailSummary,
    PlateAcquisitionSummary,
    PlateExperimentSummary,
    PlateMetadataResponse,
    SiteCornerOffsetsSummary,
    WellAnnotationValue,
    WellMetadataSummary,
)
from .omezarr import opera_stage_positions_mm, opera_store_config
from .opera_annotation_fields import OPERA_ANNOTATION_FIELDS, opera_annotation_values
from .paths import PathForbiddenError, PathNotFoundError, RootGuard, error_reason
from .plate_axes import plate_row_name

DATASET_NAME = re.compile(
    r"^(?P<barcode>[A-Za-z]+\d+)_(?P<plate>P(?P<series>\d+)\.(?P<replicate>\d+))$"
)
OPERA_PLATE_IDS = {
    "KURA_OVCAR_48h_JUMP_CPDs": "OVCAR_48h_JUMP_CPDs",
    "KURA_U2OS_48h_JUMP_CPDs": "U2OS_48h_JUMP_CPDs",
}
_OPERA_WELL = re.compile(r"([A-Za-z]+)([0-9]+)")
_OPERA_PARQUET = "timed_moac_plate_metadata.parquet"
_OPERA_SUMMARY_COLUMNS = (
    "well",
    "well_type",
    "cmpdname",
    "dose_uM",
    "target_compound_concentration_uM",
    "is_control",
    "moa",
    "target",
    "pathway",
    "mechanism_of_action",
    "plate_series",
    "plate_replicate",
    "plate_barcode",
    "project",
    "experiment_date",
    "cell_line",
    "cell_modification",
    "passage",
    "seeding_density_cells_per_well",
    "dye_program",
)
_OPERA_COLUMNS = tuple(
    dict.fromkeys((*_OPERA_SUMMARY_COLUMNS, *(field.key for field in OPERA_ANNOTATION_FIELDS)))
)


class PlateMetadataError(RuntimeError):
    """Raised when configured metadata is malformed or ambiguous."""


def _text(value: object) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _float(value: object) -> float | None:
    text = _text(value)
    if text is None:
        return None
    try:
        return float(text)
    except ValueError as exc:
        raise PlateMetadataError(f"Expected a number, got {text!r}") from exc


def _int(value: object) -> int | None:
    number = _float(value)
    if number is None:
        return None
    if not number.is_integer():
        raise PlateMetadataError(f"Expected an integer, got {number}")
    return int(number)


def _mapping(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _interval_minutes(grid: dict[str, Any]) -> float | None:
    hours = _float(grid.get("delta_t_hours"))
    if hours is not None:
        return hours * 60
    value = _mapping(grid.get("delta_t"))
    if not value:
        return None
    return (
        (_float(value.get("h")) or 0) * 60
        + (_float(value.get("m")) or 0)
        + (_float(value.get("s")) or 0) / 60
    )


def _acquisition(path: Path, label: str) -> PlateAcquisitionSummary:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise PlateMetadataError(
            f"Could not read acquisition metadata {label}: {error_reason(exc)}"
        ) from exc
    if not isinstance(value, dict):
        raise PlateMetadataError(f"Acquisition metadata is not a JSON object: {label}")
    return _acquisition_summary(value)


def _compact_number(value: object) -> float | None:
    if type(value) in (int, float) and -float_info.max <= value <= float_info.max:
        return float(value)
    return None


def _compact_count(value: object) -> int | None:
    return value if type(value) is int and value > 0 else None


def _compact_text(value: object) -> str | None:
    return _text(value) if isinstance(value, str) else None


def _center_to_corner_mm(config: dict[str, Any]) -> SiteCornerOffsetsSummary | None:
    positions = set(opera_stage_positions_mm(config).values())
    if len(positions) != 5 or (0, 0) not in positions:
        return None
    x = max(position[0] for position in positions)
    y = max(position[1] for position in positions)
    if positions == {(0, 0), (x, y), (x, -y), (-x, y), (-x, -y)}:
        return SiteCornerOffsetsSummary(x_mm=x, y_mm=y)
    return None


def _acquisition_summary(value: dict[str, Any], *, opera: bool = False) -> PlateAcquisitionSummary:
    grid = _mapping(value.get("grid"))
    plate_type = _mapping(value.get("wellplate_type"))
    number = _compact_number if opera else _float
    text = _compact_text if opera else _text
    channels = []
    raw_channels = value.get("channels")
    if isinstance(raw_channels, list):
        for raw_channel in raw_channels:
            channel = _mapping(raw_channel)
            if not channel or (not opera and channel.get("enabled") is False):
                continue
            name = text(channel.get("name"))
            if name is None:
                continue
            channels.append(
                AcquisitionChannelSummary(
                    name=name,
                )
            )

    if opera:
        sites_per_well = _compact_count(grid.get("num_fields"))
        timepoint_count = _compact_count(grid.get("num_t"))
        interval_seconds = _compact_number(grid.get("interval_s_median"))
        interval_minutes = (
            interval_seconds / 60 if interval_seconds is not None and interval_seconds >= 0
            else None
        )
    else:
        num_x = _int(grid.get("num_x"))
        num_y = _int(grid.get("num_y"))
        sites_per_well = num_x * num_y if num_x is not None and num_y is not None else None
        timepoint_count = _int(grid.get("num_t"))
        interval_minutes = _interval_minutes(grid)

    return PlateAcquisitionSummary(
        project_name=text(value.get("project_name")),
        configuration_timestamp=text(value.get("timestamp")),
        autofocus_enabled=(
            value.get("autofocus_enabled")
            if isinstance(value.get("autofocus_enabled"), bool)
            else None
        ),
        plate_manufacturer=text(plate_type.get("Manufacturer")),
        plate_model=text(plate_type.get("Model_name")),
        plate_bottom_offset_mm=number(plate_type.get("Offset_bottom_mm")),
        sites_per_well=sites_per_well,
        site_spacing_x_mm=number(grid.get("delta_x_mm")),
        site_spacing_y_mm=number(grid.get("delta_y_mm")),
        site_center_to_corner_mm=_center_to_corner_mm(value) if opera else None,
        timepoint_count=timepoint_count,
        interval_minutes=interval_minutes,
        channels=channels,
    )


def opera_acquisition(store: Path) -> PlateAcquisitionSummary | None:
    config = opera_store_config(store)
    if not config:
        return None
    summary = _acquisition_summary(config, opera=True)
    return summary if summary.model_dump(exclude_defaults=True) else None


def _well_metadata(row: dict[str, str]) -> WellMetadataSummary:
    well_type = _text(row.get("well_type"))
    compound = _text(row.get("cmpdname"))
    is_control = (well_type or "").casefold() != "compound" or (compound or "").casefold() in {
        "dmso",
        "vehicle",
    }
    return WellMetadataSummary(
        well=_text(row.get("well")) or "",
        well_type=well_type,
        compound=compound,
        dose_um=_float(row.get("target_compound_concentration_uM")),
        is_control=is_control,
        moa=_text(row.get("moa")),
        target=_text(row.get("target")),
        pathway=_text(row.get("pathway")),
        mechanism_of_action=_text(row.get("mechanism_of_action")),
    )


def _opera_well(
    row: dict[str, Any], well: str, annotations: dict[str, WellAnnotationValue]
) -> WellMetadataSummary:
    dose = _float(row.get("dose_uM"))
    source_dose = _float(row.get("target_compound_concentration_uM"))
    if any(value is not None and not math.isfinite(value) for value in (dose, source_dose)):
        raise PlateMetadataError(f"Well {well!r} has a non-finite concentration")
    is_control = row.get("is_control")
    if is_control is not None and not isinstance(is_control, bool):
        raise PlateMetadataError(f"Well {well!r} has an invalid is_control value")
    details = None
    if source_dose is not None and source_dose != dose:
        details = [MetadataDetailSummary(label="Source concentration (µM)", value=str(source_dose))]
    return WellMetadataSummary(
        well=well,
        well_type=_text(row.get("well_type")),
        compound=_text(row.get("cmpdname")),
        dose_um=dose,
        is_control=is_control,
        moa=_text(row.get("moa")),
        target=_text(row.get("target")),
        pathway=_text(row.get("pathway")),
        mechanism_of_action=_text(row.get("mechanism_of_action")),
        cell_line=_text(row.get("cell_line")),
        seeding_density_cells_per_well=_int(row.get("seeding_density_cells_per_well")),
        details=details,
        annotations=annotations or None,
    )


def _common_value(rows: list[dict[str, Any]], column: str) -> Any:
    value = rows[0].get(column)
    return value if all(row.get(column) == value for row in rows) else None


def _opera_annotations(
    path: Path, stem: str, dimensions: tuple[int, int] | None
) -> PlateMetadataResponse:
    context = f"{_OPERA_PARQUET} for plate {stem!r}"
    try:
        parquet = ds.dataset(path, format="parquet")
        columns = set(parquet.schema.names)
        missing = {"plate", "well"} - columns
        if missing:
            missing_columns = ", ".join(sorted(missing))
            raise PlateMetadataError(f"Well metadata {context} is missing {missing_columns}")
        rows = parquet.to_table(
            columns=[column for column in _OPERA_COLUMNS if column in columns],
            filter=ds.field("plate") == stem,
        ).to_pylist()
    except FileNotFoundError:
        raise
    except (OSError, ValueError, pa.ArrowException) as exc:
        raise PlateMetadataError(
            f"Could not read well metadata {context}: {error_reason(exc, path)}"
        ) from exc
    if not rows:
        return PlateMetadataResponse(available=False)

    row_labels, column_labels = set(), set()
    if dimensions is not None:
        row_count, column_count = dimensions
        row_labels = {plate_row_name(number) for number in range(1, row_count + 1)}
        column_labels = {str(number) for number in range(1, column_count + 1)}
    well_rows = {}
    for row in rows:
        raw_well = row["well"]
        match = _OPERA_WELL.fullmatch(raw_well.strip()) if isinstance(raw_well, str) else None
        column = match[2].lstrip("0") if match else ""
        if not match or not column:
            raise PlateMetadataError(f"Well metadata {context} contains an empty or invalid well")
        row_label = match[1].upper()
        well = row_label + column.zfill(2)
        if well in well_rows:
            raise PlateMetadataError(f"Well metadata {context} contains duplicate well {well!r}")
        if dimensions is not None and (row_label not in row_labels or column not in column_labels):
            raise PlateMetadataError(
                f"Well metadata {context} contains well {well!r} outside the declared "
                f"{row_count} × {column_count} plate layout"
            )
        well_rows[well] = row

    try:
        fields, annotations = opera_annotation_values(rows)
    except ValueError as exc:
        raise PlateMetadataError(f"Invalid annotation in {context}: {exc}") from exc

    return PlateMetadataResponse(
        available=True,
        plate=PlateExperimentSummary(
            plate_id=OPERA_PLATE_IDS[stem],
            plate_series=_text(_common_value(rows, "plate_series")),
            plate_replicate=_int(_common_value(rows, "plate_replicate")),
            plate_barcode=_text(_common_value(rows, "plate_barcode")),
            project=_text(_common_value(rows, "project")),
            experiment_date=_text(_common_value(rows, "experiment_date")),
            cell_line=_text(_common_value(rows, "cell_line")),
            cell_modification=_text(_common_value(rows, "cell_modification")),
            passage=_text(_common_value(rows, "passage")),
            seeding_density_cells_per_well=_int(
                _common_value(rows, "seeding_density_cells_per_well")
            ),
            dye_program=_text(_common_value(rows, "dye_program")),
        ),
        wells=[
            _opera_well(row, well, values)
            for (well, row), values in zip(well_rows.items(), annotations, strict=True)
        ],
        annotation_fields=fields,
    )


class PlateMetadataCatalog:
    """Resolve linked plate annotations within the configured metadata root."""

    def __init__(self, root: Path) -> None:
        self.root = root.expanduser().resolve()
        if not self.root.is_dir():
            raise PlateMetadataError(f"Metadata root does not exist: {self.root}")
        self._cache: dict[str, PlateMetadataResponse] = {}
        self._opera_cache = FileMemo[PlateMetadataResponse](max_entries=len(OPERA_PLATE_IDS))
        self._guard = RootGuard((self.root,))

    def for_opera_plate(
        self, stem: str, dimensions: tuple[int, int] | None
    ) -> PlateMetadataResponse:
        """Read the selected plate's annotation rows from the shared Parquet."""
        try:
            path = self._guard.resolve(_OPERA_PARQUET, must_exist=False)
            if path.is_file():
                return self._opera_cache.get(
                    (stem, dimensions), path, lambda: _opera_annotations(path, stem, dimensions)
                )
        except PathForbiddenError as exc:
            raise PlateMetadataError(f"Well metadata {_OPERA_PARQUET} escapes its root") from exc
        except (FileNotFoundError, PathNotFoundError):
            pass
        except OSError as exc:
            raise PlateMetadataError(
                f"Could not access well metadata {_OPERA_PARQUET}: {error_reason(exc)}"
            ) from exc
        return PlateMetadataResponse(available=False)

    def _label(self, path: Path) -> str:
        """A metadata file as errors name it: relative to the metadata root."""
        return path.relative_to(self.root).as_posix()

    def _csv_path(self, stem: str, plate_id: str | None) -> Path | None:
        csv_root = self.root / "csv"
        if not csv_root.is_dir():
            return None
        exact = csv_root / f"{stem}.csv"
        if exact.is_file():
            return exact
        if plate_id is None:
            return None
        matches = sorted(
            path
            for path in csv_root.iterdir()
            if path.is_file() and path.suffix.casefold() == ".csv" and f"_{plate_id}_" in path.name
        )
        if len(matches) > 1:
            raise PlateMetadataError(
                f"Multiple CSV metadata files match plate {plate_id}: "
                + ", ".join(path.name for path in matches)
            )
        return matches[0] if matches else None

    def for_dataset(self, dataset_name: str) -> PlateMetadataResponse:
        if dataset_name in self._cache:
            return self._cache[dataset_name]
        stem = dataset_name.removesuffix(".zarr")
        identity = DATASET_NAME.fullmatch(stem)
        plate_id = identity.group("plate") if identity else None
        barcode = identity.group("barcode") if identity else None
        csv_path = self._csv_path(stem, plate_id)
        acquisition_path = self.root / "acquisition" / f"{stem}.json"
        if csv_path is None and not acquisition_path.is_file():
            response = PlateMetadataResponse(available=False)
            self._cache[dataset_name] = response
            return response
        if csv_path is None:
            raise PlateMetadataError(f"No well metadata CSV found for {stem}")

        csv_label = self._label(csv_path)
        try:
            with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
                rows = list(csv.DictReader(handle))
        except (OSError, UnicodeError, csv.Error) as exc:
            raise PlateMetadataError(
                f"Could not read well metadata {csv_label}: {error_reason(exc)}"
            ) from exc
        if not rows:
            raise PlateMetadataError(f"Well metadata CSV is empty: {csv_label}")

        first = rows[0]
        csv_barcode = _text(first.get("plate_barcode"))
        if barcode is not None and csv_barcode != barcode:
            raise PlateMetadataError(
                f"Metadata barcode {csv_barcode!r} does not match dataset {barcode!r}"
            )
        wells = [_well_metadata(row) for row in rows]
        if any(not well.well for well in wells):
            raise PlateMetadataError(f"Well metadata contains an empty well: {csv_label}")
        well_names = [well.well for well in wells]
        if len(well_names) != len(set(well_names)):
            raise PlateMetadataError(f"Well metadata contains duplicate wells: {csv_label}")

        explicit_plate_id = _text(first.get("plate_id"))
        resolved_plate_id = explicit_plate_id or plate_id or stem
        plate_match = re.fullmatch(
            r"P(?P<series>\d+)\.(?P<replicate>\d+)",
            resolved_plate_id,
        )
        acquisition = (
            _acquisition(acquisition_path, self._label(acquisition_path))
            if acquisition_path.is_file()
            else None
        )
        response = PlateMetadataResponse(
            available=True,
            plate=PlateExperimentSummary(
                plate_id=resolved_plate_id,
                plate_series=(
                    _text(first.get("plate_series"))
                    or (f"P{plate_match.group('series')}" if plate_match else None)
                ),
                plate_replicate=(
                    _int(first.get("plate_replicate"))
                    or (int(plate_match.group("replicate")) if plate_match else None)
                ),
                plate_barcode=csv_barcode,
                project=_text(first.get("project")),
                experiment_date=_text(first.get("experiment_date")),
                cell_line=_text(first.get("cell_line")),
                cell_modification=_text(first.get("cell_modification")),
                passage=_text(first.get("passage")),
                seeding_density_cells_per_well=_int(first.get("seeding_density_cells_per_well")),
                dye_program=_text(first.get("dye_program")),
                acquisition=acquisition,
            ),
            wells=wells,
        )
        if len(self._cache) >= 32:
            self._cache.pop(next(iter(self._cache)))
        self._cache[dataset_name] = response
        return response
