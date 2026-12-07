"""Metadata-only OME-Zarr inspection and TIMED collection adaptation.

Parsed metadata files and TIMED plate listings are memoised while the files
and the plate folder keep their identity (``file_memo``), so a request no
longer rescans a plate or re-reads a field's metadata; validation still runs on
every request. Memoised metadata is shared: treat it as read-only.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from pathlib import Path, PurePosixPath
from sys import float_info
from threading import Lock
from typing import Any, Literal

from .file_memo import FileMemo
from .models import (
    AcquisitionSummary,
    AxisSummary,
    ChannelSummary,
    FieldSummary,
    ImageSummary,
    OmeZarrInfo,
    PlateSummary,
    ResolutionLevel,
    SitePositionFixSummary,
    WellFieldsResponse,
    WellSummary,
    WindowSummary,
)
from .paths import PathForbiddenError, error_reason
from .plate_axes import MAX_GENERIC_PLATE_AXIS, MAX_GENERIC_PLATE_CELLS, plate_row_name

FIELD_NAME = re.compile(r"^(?P<row>[A-Za-z]+)(?P<column>\d+)_s(?P<site>\d+)\.zarr$")
METADATA_LIMIT = 8 * 1024 * 1024
PIXEL_SIZE_MICROMETERS = 0.3
_OPERA_STAGE_FRAME = (
    "well_relative: field centre minus well centre, mm; "
    "x toward higher column numbers, y toward higher row letters"
)
_TIMED_384_WELL_MODELS = frozenset(
    {"384 PerkinElmer CellCarrier Ultra", "ViewPlate 384-well", "PhenoPlate 384-well"}
)
_OPERA_CHANNEL_PRESET = {
    channel["name"]: (order, channel["color"], channel["active"])
    for order, channel in enumerate(
        json.loads(Path(__file__).with_name("opera_live_dyes.json").read_text(encoding="utf-8"))
    )
}

type CollectionField = tuple[str, str, int, Path]


def _has_collection_header(path: Path) -> bool:
    return (path / "zarr.json").is_file() or (path / ".zarray").is_file()


@dataclass(slots=True)
class _CollectionInventory:
    entries: tuple[CollectionField, ...]
    pending: set[Path]
    lock: Lock = dataclass_field(default_factory=Lock)

    def fields(self) -> tuple[CollectionField, ...]:
        pending = self.pending
        if pending:
            with self.lock:
                # Completing a nested header does not touch the plate folder's mtime.
                self.pending = {path for path in self.pending if not _has_collection_header(path)}
                pending = self.pending
        if not pending:
            return self.entries
        return tuple(entry for entry in self.entries if entry[3] not in pending)


_METADATA_FILES: FileMemo[dict[str, Any]] = FileMemo(max_entries=4096)
_COLLECTION_FIELDS: FileMemo[_CollectionInventory] = FileMemo(max_entries=256)


class OmeZarrError(ValueError):
    """Raised for malformed or unsupported OME-Zarr metadata."""


@dataclass(frozen=True)
class StoreDescriptor:
    """The small amount of metadata needed to classify a store."""

    info: OmeZarrInfo
    layout: Literal["native", "timed-collection"]
    metadata_prefix: str = ""


@dataclass(frozen=True)
class VirtualResource:
    """In-memory metadata or a mapped path for the TIMED collection facade."""

    content: bytes | None = None
    content_type: str = "application/json"
    mapped_path: str | None = None


def _file_label(path: Path) -> str:
    """A metadata file as errors name it: with its folder, never absolutely."""
    return f"{path.parent.name}/{path.name}"


def _read_json(path: Path) -> dict[str, Any]:
    """A metadata file's JSON object, memoised while the file keeps its identity."""
    return _METADATA_FILES.get(path, path, lambda: _load_json(path))


def _load_json(path: Path) -> dict[str, Any]:
    try:
        if path.stat().st_size > METADATA_LIMIT:
            raise OmeZarrError(f"Metadata file is too large: {_file_label(path)}")
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise OmeZarrError(
            f"Could not read metadata {_file_label(path)}: {error_reason(exc)}"
        ) from exc
    if not isinstance(value, dict):
        raise OmeZarrError(f"Metadata must be a JSON object: {_file_label(path)}")
    return value


def _metadata_child(root: Path, relative: str) -> Path:
    if not relative or "\\" in relative:
        raise OmeZarrError(f"Invalid metadata path: {relative!r}")
    logical = PurePosixPath(relative)
    if logical.is_absolute() or ".." in logical.parts:
        raise OmeZarrError(f"Metadata path escapes its store: {relative}")
    candidate = root.joinpath(*[part for part in logical.parts if part not in ("", ".")])
    resolved_root = root.resolve(strict=True)
    resolved = candidate.resolve(strict=False)
    if not resolved.is_relative_to(resolved_root):
        raise OmeZarrError(f"Metadata path escapes its store: {relative}")
    return candidate


def _optional_store_json(store: Path, filename: str) -> dict[str, Any]:
    try:
        path = _metadata_child(store, filename)
        return _read_json(path) if path.is_file() else {}
    except (OSError, OmeZarrError):
        return {}


def _normal_attributes(attributes: Any) -> dict[str, Any]:
    if not isinstance(attributes, dict):
        return {}
    ome = attributes.get("ome")
    if not isinstance(ome, dict):
        return attributes
    merged = {key: value for key, value in attributes.items() if key != "ome"}
    merged.update(ome)
    merged["_ome_namespace"] = True
    return merged


def _group_metadata(path: Path) -> tuple[int, dict[str, Any]]:
    v3 = path / "zarr.json"
    if v3.is_file():
        metadata = _read_json(v3)
        if metadata.get("node_type") != "group":
            raise OmeZarrError(f"Not a Zarr group: {path.name}")
        return 3, _normal_attributes(metadata.get("attributes"))
    v2_group = path / ".zgroup"
    v2_attrs = path / ".zattrs"
    if v2_group.is_file() or v2_attrs.is_file():
        group = _read_json(v2_group) if v2_group.is_file() else {}
        attributes = _read_json(v2_attrs) if v2_attrs.is_file() else {}
        return int(group.get("zarr_format", 2)), _normal_attributes(attributes)
    raise OmeZarrError(f"No Zarr group metadata at {path.name}")


def _array_metadata(path: Path) -> tuple[int, dict[str, Any]]:
    v3 = path / "zarr.json"
    if v3.is_file():
        metadata = _read_json(v3)
        if metadata.get("node_type") != "array":
            raise OmeZarrError(f"Not a Zarr array: {path.name}")
        return 3, metadata
    v2 = path / ".zarray"
    if v2.is_file():
        return 2, _read_json(v2)
    raise OmeZarrError(f"No Zarr array metadata at {path.name}")


def _kind(attributes: dict[str, Any]) -> Literal["plate", "well", "image"] | None:
    if isinstance(attributes.get("plate"), dict):
        return "plate"
    if isinstance(attributes.get("well"), dict):
        return "well"
    if isinstance(attributes.get("multiscales"), list):
        return "image"
    return None


def _version(attributes: dict[str, Any], zarr_format: int) -> str:
    value = attributes.get("version")
    if value is not None and attributes.get("_ome_namespace"):
        return str(value)
    for key in ("plate", "well"):
        section = attributes.get(key)
        if isinstance(section, dict) and section.get("version") is not None:
            return str(section["version"])
    multiscales = attributes.get("multiscales")
    if isinstance(multiscales, list):
        for multiscale in multiscales:
            if isinstance(multiscale, dict) and multiscale.get("version") is not None:
                return str(multiscale["version"])
    return "0.5" if zarr_format == 3 else "0.4"


def _positive_shape(value: Any, *, name: str, path: Path) -> list[int]:
    if (
        not isinstance(value, list)
        or len(value) != 4
        or any(isinstance(item, bool) or not isinstance(item, int) or item <= 0 for item in value)
    ):
        raise OmeZarrError(f"TIMED field has an invalid {name}: {path.name}")
    return value


def _codec_configuration(codec: Any, *, name: str, path: Path) -> dict[str, Any]:
    if not isinstance(codec, dict) or codec.get("name") != name:
        raise OmeZarrError(f"TIMED field requires the {name} codec: {path.name}")
    configuration = codec.get("configuration", {})
    if not isinstance(configuration, dict):
        raise OmeZarrError(f"TIMED field has invalid {name} codec settings: {path.name}")
    return configuration


def _validate_timed_codecs(metadata: dict[str, Any], shape: list[int], path: Path) -> None:
    grid = metadata.get("chunk_grid")
    grid_configuration = (
        grid.get("configuration")
        if isinstance(grid, dict) and grid.get("name") == "regular"
        else None
    )
    if not isinstance(grid_configuration, dict):
        raise OmeZarrError(f"TIMED field requires a regular chunk grid: {path.name}")
    shard_shape = _positive_shape(
        grid_configuration.get("chunk_shape"), name="shard shape", path=path
    )
    if shard_shape != shape:
        raise OmeZarrError(f"TIMED field must use one whole-array shard: {path.name}")

    codecs = metadata.get("codecs")
    if not isinstance(codecs, list) or len(codecs) != 1:
        raise OmeZarrError(f"TIMED field requires one sharding codec: {path.name}")
    sharding = _codec_configuration(codecs[0], name="sharding_indexed", path=path)
    inner_shape = _positive_shape(sharding.get("chunk_shape"), name="inner chunk shape", path=path)
    if any(inner > outer for inner, outer in zip(inner_shape, shape, strict=True)):
        raise OmeZarrError(f"TIMED field inner chunks exceed its shape: {path.name}")

    inner_codecs = sharding.get("codecs")
    if not isinstance(inner_codecs, list) or len(inner_codecs) != 2:
        raise OmeZarrError(f"TIMED field requires bytes plus Blosc codecs: {path.name}")
    bytes_configuration = _codec_configuration(inner_codecs[0], name="bytes", path=path)
    blosc_configuration = _codec_configuration(inner_codecs[1], name="blosc", path=path)
    if bytes_configuration.get("endian") != "little":
        raise OmeZarrError(f"TIMED field bytes must be little-endian: {path.name}")
    if (
        blosc_configuration.get("cname") != "zstd"
        or blosc_configuration.get("typesize") != 2
    ):
        raise OmeZarrError(f"TIMED field requires uint16 Blosc Zstd compression: {path.name}")

    index_codecs = sharding.get("index_codecs")
    if not isinstance(index_codecs, list) or len(index_codecs) != 2:
        raise OmeZarrError(f"TIMED field requires bytes plus CRC32C index codecs: {path.name}")
    index_bytes = _codec_configuration(index_codecs[0], name="bytes", path=path)
    _codec_configuration(index_codecs[1], name="crc32c", path=path)
    if index_bytes.get("endian") != "little" or sharding.get("index_location") != "end":
        raise OmeZarrError(f"TIMED field has an unsupported shard index layout: {path.name}")


def _timed_field_metadata(path: Path) -> dict[str, Any]:
    zarr_format, metadata = _array_metadata(path)
    if zarr_format != 3 or metadata.get("zarr_format") != 3:
        raise OmeZarrError(f"TIMED field must be a Zarr v3 array: {path.name}")
    shape = _positive_shape(metadata.get("shape"), name="shape", path=path)
    if metadata.get("data_type") != "uint16":
        raise OmeZarrError(f"TIMED field must use uint16 pixels: {path.name}")

    raw_attributes = metadata.get("attributes")
    timed = raw_attributes.get("timed") if isinstance(raw_attributes, dict) else None
    if not isinstance(timed, dict):
        raise OmeZarrError(f"TIMED field has no timed attributes: {path.name}")
    if timed.get("axes") != ["t", "c", "y", "x"]:
        raise OmeZarrError(f"TIMED field axes must be t, c, y, x: {path.name}")

    match = FIELD_NAME.fullmatch(path.name)
    expected_well = f"{match.group('row').upper()}{match.group('column')}" if match else None
    expected_site = int(match.group("site")) if match else None
    if timed.get("well") != expected_well or timed.get("site") != expected_site:
        raise OmeZarrError(f"TIMED field identity does not match its directory name: {path.name}")

    wavelengths = timed.get("channels_nm")
    if (
        not isinstance(wavelengths, list)
        or len(wavelengths) != shape[1]
        or any(
            isinstance(value, bool) or not isinstance(value, (int, float))
            for value in wavelengths
        )
    ):
        raise OmeZarrError(f"TIMED field channels do not match its channel axis: {path.name}")
    timepoints = timed.get("t_indices")
    if (
        not isinstance(timepoints, list)
        or len(timepoints) != shape[0]
        or any(isinstance(value, bool) or not isinstance(value, int) for value in timepoints)
    ):
        raise OmeZarrError(f"TIMED field indices do not match its time axis: {path.name}")

    _validate_timed_codecs(metadata, shape, path)
    _site_position_fix(metadata, path)
    return metadata


def _site_position_fix(
    metadata: dict[str, Any], path: Path
) -> SitePositionFixSummary | None:
    raw_attributes = metadata.get("attributes")
    timed = raw_attributes.get("timed") if isinstance(raw_attributes, dict) else None
    raw_fix = timed.get("site_position_fix") if isinstance(timed, dict) else None
    if raw_fix is None:
        return None
    if not isinstance(raw_fix, dict):
        raise OmeZarrError(f"TIMED field has invalid site-position repair metadata: {path.name}")
    grid_x = raw_fix.get("grid_x")
    repaired = raw_fix.get("repaired_timepoints")
    shape = metadata.get("shape")
    timepoint_count = shape[0] if isinstance(shape, list) and shape else 0
    if (
        isinstance(grid_x, bool)
        or not isinstance(grid_x, int)
        or grid_x < 0
        or not isinstance(repaired, list)
        or not repaired
        or any(
            isinstance(value, bool)
            or not isinstance(value, int)
            or value < 0
            or value >= timepoint_count
            for value in repaired
        )
        or repaired != sorted(set(repaired))
    ):
        raise OmeZarrError(f"TIMED field has invalid site-position repair metadata: {path.name}")
    return SitePositionFixSummary(grid_x=grid_x, repaired_timepoints=repaired)


def _is_timed_array(path: Path) -> bool:
    try:
        _timed_field_metadata(path)
    except OmeZarrError:
        return False
    return True


def timed_field_geometry(path: Path) -> tuple[tuple[int, ...], tuple[int, ...]]:
    """A validated TIMED field array's (t, c, y, x) shape and time indices."""
    metadata = _timed_field_metadata(path)
    return tuple(metadata["shape"]), tuple(metadata["attributes"]["timed"]["t_indices"])


def _collection_fields(path: Path) -> tuple[CollectionField, ...]:
    """A TIMED plate's fields, memoised while the plate folder keeps its identity.

    Adding, removing or replacing a field changes the folder's modification
    time, so the folder is listed again on the next request.
    """
    return _COLLECTION_FIELDS.get(path, path, lambda: _scan_collection(path)).fields()


def collection_well_inventory(store: Path) -> tuple[set[str], tuple[int, int] | None]:
    """Canonical imaged well addresses and the plate's declared physical dimensions."""
    wells = {(row, int(column)) for row, column, _site, _field in _collection_fields(store)}
    return {f"{row}{column:02d}" for row, column in wells}, _timed_plate_dimensions(store)


def _scan_collection(path: Path) -> _CollectionInventory:
    fields: list[CollectionField] = []
    pending: set[Path] = set()
    try:
        resolved_path = path.resolve(strict=True)
        children = sorted(path.iterdir(), key=lambda child: child.name.casefold())
    except OSError:
        return _CollectionInventory((), pending)
    for child in children:
        match = FIELD_NAME.fullmatch(child.name)
        if match is None or not child.is_dir():
            continue
        try:
            if not child.resolve(strict=True).is_relative_to(resolved_path):
                continue
        except OSError:
            continue
        fields.append(
            (
                match.group("row").upper(),
                match.group("column"),
                int(match.group("site")),
                child,
            )
        )
        if not _has_collection_header(child):
            pending.add(child)
    return _CollectionInventory(tuple(fields), pending)


def inspect_store(path: Path) -> StoreDescriptor | None:
    """Classify native OME-Zarr groups and TIMED bare-array collections."""
    if not path.is_dir():
        return None
    try:
        zarr_format, attributes = _group_metadata(path)
    except OmeZarrError:
        pass
    else:
        kind = _kind(attributes)
        if kind is not None:
            return StoreDescriptor(
                OmeZarrInfo(
                    kind=kind,
                    version=_version(attributes, zarr_format),
                    zarr_format=zarr_format,
                ),
                "native",
            )

        # bioformats2raw roots may keep the image group below OME/.
        if "bioformats2raw.layout" in attributes and (path / "OME").is_dir():
            nested = inspect_store(path / "OME")
            if nested is not None and nested.layout == "native":
                return StoreDescriptor(nested.info, "native", metadata_prefix="OME")

    fields = _collection_fields(path)
    if fields and _is_timed_array(fields[0][3]):
        return StoreDescriptor(
            OmeZarrInfo(kind="plate", version="0.5", zarr_format=3),
            "timed-collection",
        )
    return None


def _axes(values: Any) -> list[AxisSummary]:
    if not isinstance(values, list):
        return []
    result: list[AxisSummary] = []
    for value in values:
        if isinstance(value, str):
            result.append(AxisSummary(name=value))
        elif isinstance(value, dict) and value.get("name") is not None:
            result.append(
                AxisSummary(
                    name=str(value["name"]),
                    type=str(value["type"]) if value.get("type") is not None else None,
                    unit=str(value["unit"]) if value.get("unit") is not None else None,
                )
            )
    return result


def _channels(omero: Any) -> list[ChannelSummary]:
    if not isinstance(omero, dict) or not isinstance(omero.get("channels"), list):
        return []
    result: list[ChannelSummary] = []
    for index, value in enumerate(omero["channels"]):
        if not isinstance(value, dict):
            continue
        raw_window = value.get("window")
        window = None
        if isinstance(raw_window, dict):
            window = WindowSummary(
                min=raw_window.get("min"),
                max=raw_window.get("max"),
                start=raw_window.get("start"),
                end=raw_window.get("end"),
            )
        result.append(
            ChannelSummary(
                name=str(value.get("label", f"Channel {index + 1}")),
                color=str(value["color"]) if value.get("color") is not None else None,
                window=window,
                active=value.get("active") if isinstance(value.get("active"), bool) else None,
            )
        )
    return result


def _sharding_shape(metadata: dict[str, Any]) -> tuple[list[int], list[int] | None]:
    grid = metadata.get("chunk_grid")
    configuration = grid.get("configuration", {}) if isinstance(grid, dict) else {}
    outer = configuration.get("chunk_shape") if isinstance(configuration, dict) else None
    chunks = list(outer) if isinstance(outer, list) else []
    codecs = metadata.get("codecs")
    if isinstance(codecs, list):
        for codec in codecs:
            if not isinstance(codec, dict) or codec.get("name") != "sharding_indexed":
                continue
            shard = list(chunks)
            codec_configuration = codec.get("configuration")
            if isinstance(codec_configuration, dict):
                inner = codec_configuration.get("chunk_shape")
                if isinstance(inner, list):
                    chunks = list(inner)
            return chunks, shard
    return chunks, None


def _level(path: Path, relative: str, transformations: Any) -> ResolutionLevel:
    zarr_format, metadata = _array_metadata(path)
    if zarr_format == 3:
        chunks, shard_shape = _sharding_shape(metadata)
        dtype = metadata.get("data_type", metadata.get("dtype"))
    else:
        chunks = list(metadata.get("chunks", []))
        shard_shape = None
        dtype = metadata.get("dtype")
    return ResolutionLevel(
        path=relative,
        shape=[int(value) for value in metadata.get("shape", [])],
        chunks=[int(value) for value in chunks],
        shard_shape=[int(value) for value in shard_shape] if shard_shape else None,
        dtype=str(dtype),
        coordinate_transformations=transformations if isinstance(transformations, list) else [],
    )


def native_image_summary(store: Path, image_path: str = "") -> ImageSummary:
    image_root = _metadata_child(store, image_path) if image_path else store
    image_label = image_path or store.name
    zarr_format, attributes = _group_metadata(image_root)
    multiscales = attributes.get("multiscales")
    if not isinstance(multiscales, list) or not multiscales or not isinstance(multiscales[0], dict):
        raise OmeZarrError(f"Image has no multiscales metadata: {image_label}")
    multiscale = multiscales[0]
    datasets = multiscale.get("datasets")
    if not isinstance(datasets, list) or not datasets:
        raise OmeZarrError(f"Image has no resolution levels: {image_label}")
    levels: list[ResolutionLevel] = []
    for dataset in datasets:
        if not isinstance(dataset, dict) or not isinstance(dataset.get("path"), str):
            raise OmeZarrError(f"Invalid multiscale dataset in {image_label}")
        level_path = dataset["path"]
        levels.append(
            _level(
                _metadata_child(image_root, level_path),
                level_path,
                dataset.get("coordinateTransformations"),
            )
        )
    return ImageSummary(
        name=str(multiscale.get("name") or image_root.name),
        path=image_path,
        axes=_axes(multiscale.get("axes")),
        levels=levels,
        channels=_channels(attributes.get("omero")),
        ome_zarr_version=_version(attributes, zarr_format),
        zarr_format=zarr_format,
    )


def _opera_calibration(
    timed: dict[str, Any], channel_count: int, field: Path
) -> tuple[list[str], float]:
    names = timed.get("channel_names")
    if (
        not isinstance(names, list)
        or len(names) != channel_count
        or any(not isinstance(name, str) or not name.strip() for name in names)
        or len({name.strip() for name in names}) != channel_count
    ):
        raise OmeZarrError(
            f"Opera field channel_names must give each stored channel a unique name: {field.name}"
        )
    pixel_size = timed.get("px_size_um")
    if (
        isinstance(pixel_size, bool)
        or not isinstance(pixel_size, (int, float))
        or not 0 < pixel_size <= float_info.max
    ):
        raise OmeZarrError(f"Opera field px_size_um must be finite and positive: {field.name}")
    return names, float(pixel_size)


def _opera_window(source_channel: dict[str, Any]) -> WindowSummary | None:
    """Use a source OMERO window only when it describes the matching uint16 plane."""
    window = source_channel.get("window")
    if not isinstance(window, dict):
        return None
    minimum, maximum = window.get("min", 0), window.get("max", 65535)
    start, end = window.get("start"), window.get("end")
    if (
        not all(
            type(value) in (int, float) and 0 <= value <= 65535
            for value in (minimum, maximum, start, end)
        )
        or not minimum <= start < end <= maximum
    ):
        return None
    return WindowSummary(min=minimum, max=maximum, start=start, end=end)


def _opera_channels(attributes: dict[str, Any], names: list[str]) -> list[ChannelSummary]:
    omero = _normal_attributes(attributes).get("omero")
    recorded = omero.get("channels") if isinstance(omero, dict) else None
    if not isinstance(recorded, list) or len(recorded) != len(names):
        recorded = [None] * len(names)

    channels = []
    for name, source_channel in zip(names, recorded, strict=True):
        order, color, active = _OPERA_CHANNEL_PRESET.get(name.strip(), (None, None, None))
        if not isinstance(source_channel, dict) or source_channel.get("label", name) != name:
            source_channel = {}
        saved_active = source_channel.get("active")
        # Brightfield's explicitly inactive preset wins on first open.
        if active is not False and isinstance(saved_active, bool):
            active = saved_active
        channels.append(
            ChannelSummary(
                name=name,
                color=color,
                active=active,
                display_order=order,
                window=_opera_window(source_channel),
            )
        )
    return channels


def _bare_image_summary(field: Path, metadata: dict[str, Any]) -> ImageSummary:
    attributes = metadata["attributes"]
    timed = attributes["timed"]
    shape = metadata["shape"]
    opera = timed.get("source") == "opera"
    if opera:
        channel_names, pixel_size = _opera_calibration(timed, shape[1], field)
        channels = _opera_channels(attributes, channel_names)
    else:
        pixel_size = PIXEL_SIZE_MICROMETERS
        colors = ("0000FF", "00FF00", "FF0000")
        channels = [
            ChannelSummary(
                name=f"{wavelength} nm",
                color=colors[index % len(colors)],
                window=WindowSummary(min=0, max=65535, start=100, end=65535),
            )
            for index, wavelength in enumerate(timed["channels_nm"])
        ]

    chunks, shard_shape = _sharding_shape(metadata)
    transformations = [
        {
            "type": "scale",
            "scale": [1.0, 1.0, pixel_size, pixel_size],
        }
    ]
    axis_types = {
        "t": ("time", "hour"),
        "c": ("channel", None),
        "y": ("space", "micrometer"),
        "x": ("space", "micrometer"),
    }
    image_axes = []
    for axis in timed["axes"]:
        axis_type, unit = axis_types[axis]
        image_axes.append(AxisSummary(name=axis, type=axis_type, unit=unit))
    return ImageSummary(
        name=field.stem,
        path=field.name,
        axes=image_axes,
        levels=[
            ResolutionLevel(
                path="s0",
                shape=shape,
                chunks=[int(value) for value in chunks],
                shard_shape=[int(value) for value in shard_shape] if shard_shape else None,
                dtype=str(metadata.get("data_type")),
                coordinate_transformations=transformations,
            )
        ],
        channels=channels,
        auto_contrast=True if opera else None,
        ome_zarr_version="0.5",
        zarr_format=3,
    )


def _native_well_fields(store: Path, well_path: str) -> WellFieldsResponse:
    well_root = _metadata_child(store, well_path)
    _, attributes = _group_metadata(well_root)
    well = attributes.get("well")
    if not isinstance(well, dict) or not isinstance(well.get("images"), list):
        raise OmeZarrError(f"Not an OME-Zarr well: {well_path}")
    fields: list[FieldSummary] = []
    for image in well["images"]:
        if not isinstance(image, dict) or not isinstance(image.get("path"), str):
            continue
        relative = str(PurePosixPath(well_path) / PurePosixPath(image["path"]))
        _metadata_child(store, relative)
        fields.append(FieldSummary(path=relative, acquisition=image.get("acquisition")))
    return WellFieldsResponse(well_path=well_path, fields=fields)


def opera_store_config(store: Path) -> dict[str, Any]:
    """Read the compact configuration for this physical Opera store."""
    config = _optional_store_json(store, "acquisition_config.json")
    if config.get("source") == "opera" and config.get("plate_name") == store.stem:
        return config
    return {}


def opera_stage_positions_mm(config: dict[str, Any]) -> dict[int, tuple[float, float]]:
    """Validate the well-relative Opera site coordinates in millimetres."""
    frame = config.get("stage_xy_frame")
    if not isinstance(frame, str) or not frame.startswith(_OPERA_STAGE_FRAME):
        return {}
    grid = config.get("grid")
    fields = grid.get("fields") if isinstance(grid, dict) else None
    count = grid.get("num_fields") if isinstance(grid, dict) else None
    if not isinstance(fields, list) or type(count) is not int or count != len(fields):
        return {}

    positions: dict[int, tuple[float, float]] = {}
    coordinate_limit = float_info.max / 1000
    for field in fields:
        if not isinstance(field, dict):
            return {}
        site, x, y = field.get("site"), field.get("x_mm"), field.get("y_mm")
        if type(site) is not int or site < 1 or site in positions:
            return {}
        if not all(
            type(axis) in (int, float) and -coordinate_limit <= axis <= coordinate_limit
            for axis in (x, y)
        ):
            return {}
        positions[site] = (x, y)
    return positions if len(set(positions.values())) == len(positions) else {}


def _opera_site_positions(store: Path) -> dict[int, tuple[float, float]]:
    """Convert the verified stage coordinates to the upward-positive site map."""
    positions = {
        site: (x * 1000.0, -y * 1000.0)
        for site, (x, y) in opera_stage_positions_mm(opera_store_config(store)).items()
    }
    return positions if len(set(positions.values())) == len(positions) else {}


def well_fields(store: Path, descriptor: StoreDescriptor, well_path: str) -> WellFieldsResponse:
    if descriptor.layout == "native":
        prefix = descriptor.metadata_prefix
        native_path = str(PurePosixPath(prefix) / well_path) if prefix else well_path
        response = _native_well_fields(store, native_path)
        return WellFieldsResponse(well_path=well_path, fields=response.fields)

    if "/" in well_path or "\\" in well_path or ".." in PurePosixPath(well_path).parts:
        raise PathForbiddenError("Invalid TIMED well path")
    matches = []
    opera_positions = None
    for row, column, site, field in _collection_fields(store):
        token = f"{row}{column}"
        if token.casefold() != well_path.casefold():
            continue
        metadata = _timed_field_metadata(field)
        x_um = y_um = None
        if metadata["attributes"]["timed"].get("source") == "opera":
            if opera_positions is None:
                opera_positions = _opera_site_positions(store)
            x_um, y_um = opera_positions.get(site, (None, None))
        matches.append(
            FieldSummary(
                path=field.name,
                site_number=site,
                x_um=x_um,
                y_um=y_um,
                site_position_fix=_site_position_fix(metadata, field),
            )
        )
    if not matches:
        raise OmeZarrError(f"Unknown well: {well_path}")
    return WellFieldsResponse(well_path=well_path, fields=matches)


def _native_plate_summary(store: Path, descriptor: StoreDescriptor) -> PlateSummary:
    plate_root = (
        _metadata_child(store, descriptor.metadata_prefix) if descriptor.metadata_prefix else store
    )
    zarr_format, attributes = _group_metadata(plate_root)
    plate = attributes.get("plate")
    if not isinstance(plate, dict):
        raise OmeZarrError(f"Not an OME-Zarr plate: {store.name}")
    rows = [
        str(row.get("name", index))
        for index, row in enumerate(plate.get("rows", []))
        if isinstance(row, dict)
    ]
    columns = [
        str(column.get("name", index))
        for index, column in enumerate(plate.get("columns", []))
        if isinstance(column, dict)
    ]
    acquisitions = [
        AcquisitionSummary(id=value.get("id"), name=value.get("name"))
        for value in plate.get("acquisitions", [])
        if isinstance(value, dict)
    ]
    wells: list[WellSummary] = []
    for value in plate.get("wells", []):
        if not isinstance(value, dict) or not isinstance(value.get("path"), str):
            continue
        row_index = value.get("rowIndex")
        column_index = value.get("columnIndex")
        row = (
            rows[row_index]
            if isinstance(row_index, int) and row_index < len(rows)
            else str(row_index)
        )
        column = (
            columns[column_index]
            if isinstance(column_index, int) and column_index < len(columns)
            else str(column_index)
        )
        wells.append(WellSummary(row=row, column=column, path=value["path"]))
    first_image = None
    if wells:
        prefixed_well = (
            str(PurePosixPath(descriptor.metadata_prefix) / wells[0].path)
            if descriptor.metadata_prefix
            else wells[0].path
        )
        fields = _native_well_fields(store, prefixed_well)
        if fields.fields:
            first_image = native_image_summary(store, fields.fields[0].path)
    return PlateSummary(
        name=str(plate.get("name") or store.name),
        path="",
        rows=rows,
        columns=columns,
        acquisitions=acquisitions,
        wells=wells,
        first_image=first_image,
        ome_zarr_version=_version(attributes, zarr_format),
        zarr_format=zarr_format,
    )


def _timed_plate_dimensions(store: Path) -> tuple[int, int] | None:
    """Read the physical row and column counts from TIMED acquisition records."""
    plate_name = store.name.removesuffix(".zarr")
    model_dimensions = None
    for filename in ("acquisition_config.json", "acquisition_settings.json"):
        config = _optional_store_json(store, filename)
        if config.get("plate_name", plate_name) != plate_name:
            continue
        plate_type = config.get("wellplate_type")
        plate_type = plate_type if isinstance(plate_type, dict) else {}
        rows = plate_type.get("Num_wells_y")
        columns = plate_type.get("Num_wells_x")
        if (
            type(rows) is int
            and type(columns) is int
            and 0 < rows <= MAX_GENERIC_PLATE_AXIS
            and 0 < columns <= MAX_GENERIC_PLATE_AXIS
            and rows * columns <= MAX_GENERIC_PLATE_CELLS
        ):
            return rows, columns
        # Older acquisitions can record just the model in the store.
        model = plate_type.get("Model_name", config.get("wellplate_model"))
        if isinstance(model, str) and model in _TIMED_384_WELL_MODELS:
            model_dimensions = (16, 24)
    return model_dimensions


def _collection_dimensions(
    store: Path, wells: Iterable[tuple[str, int]]
) -> tuple[int, int] | None:
    dimensions = _timed_plate_dimensions(store)
    if dimensions is None:
        return None
    rows, columns = dimensions
    row_names = {plate_row_name(row) for row in range(1, rows + 1)}
    fits = all(row in row_names and 1 <= column <= columns for row, column in wells)
    return dimensions if fits else None


def _collection_plate_summary(store: Path) -> PlateSummary:
    fields = _collection_fields(store)
    if not fields:
        raise OmeZarrError(f"TIMED collection has no fields: {store.name}")
    seen: set[tuple[str, str]] = set()
    wells: list[WellSummary] = []
    for row, column, _site, _field in fields:
        key = (row, column)
        if key in seen:
            continue
        seen.add(key)
        wells.append(WellSummary(row=row, column=str(int(column)), path=f"{row}{column}"))
    rows = list(dict.fromkeys(well.row for well in wells))
    columns = sorted({well.column for well in wells}, key=lambda value: int(value))
    physical_layout = None
    dimensions = _collection_dimensions(store, ((well.row, int(well.column)) for well in wells))
    if dimensions is not None:
        row_count, column_count = dimensions
        rows = [plate_row_name(number) for number in range(1, row_count + 1)]
        columns = [str(number) for number in range(1, column_count + 1)]
        physical_layout = True
    first_field = fields[0][3]
    return PlateSummary(
        name=store.name,
        path="",
        rows=rows,
        columns=columns,
        physical_layout=physical_layout,
        acquisitions=[],
        wells=wells,
        first_image=_bare_image_summary(first_field, _timed_field_metadata(first_field)),
        ome_zarr_version="0.5",
        zarr_format=3,
    )


def dataset_summary(store: Path, descriptor: StoreDescriptor) -> ImageSummary | PlateSummary:
    if descriptor.layout == "timed-collection":
        return _collection_plate_summary(store)
    if descriptor.info.kind == "plate":
        return _native_plate_summary(store, descriptor)
    if descriptor.info.kind == "image":
        return native_image_summary(store, descriptor.metadata_prefix)
    raise OmeZarrError("Well groups cannot be linked as datasets")


def _json_bytes(value: dict[str, Any]) -> bytes:
    return (json.dumps(value, separators=(",", ":")) + "\n").encode()


def collection_resource(store: Path, relative: str) -> VirtualResource | None:
    """Map a facade request to virtual OME metadata or unchanged shard bytes."""
    parts = PurePosixPath(relative).parts
    if not parts:
        return None
    match = FIELD_NAME.fullmatch(parts[0])
    if match is None or not (store / parts[0]).is_dir():
        return None
    field = store / parts[0]
    metadata = _timed_field_metadata(field)
    if len(parts) == 2 and parts[1] == "zarr.json":
        image = _bare_image_summary(field, metadata)
        metadata = {
            "attributes": {
                "ome": {
                    "version": "0.5",
                    "multiscales": [
                        {
                            "name": image.name,
                            "axes": [axis.model_dump(exclude_none=True) for axis in image.axes],
                            "datasets": [
                                {
                                    "path": "s0",
                                    "coordinateTransformations": (
                                        image.levels[0].coordinate_transformations
                                    ),
                                }
                            ],
                        }
                    ],
                    "omero": {
                        "channels": [
                            {
                                "label": channel.name,
                                **channel.model_dump(exclude={"name"}, exclude_none=True),
                            }
                            for channel in image.channels
                        ]
                    },
                }
            },
            "zarr_format": 3,
            "node_type": "group",
        }
        return VirtualResource(content=_json_bytes(metadata))
    if len(parts) == 3 and parts[1:] == ("s0", "zarr.json"):
        raw_attributes = metadata.get("attributes")
        timed = raw_attributes.get("timed", {}) if isinstance(raw_attributes, dict) else {}
        if isinstance(timed, dict) and isinstance(timed.get("axes"), list):
            # A copy: the parsed metadata is memoised and shared.
            metadata = {**metadata, "dimension_names": timed["axes"]}
        return VirtualResource(content=_json_bytes(metadata))
    if len(parts) >= 3 and parts[1] == "s0":
        mapped = str(PurePosixPath(parts[0]).joinpath(*parts[2:]))
        return VirtualResource(mapped_path=mapped, content_type="application/octet-stream")
    return None
