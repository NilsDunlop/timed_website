"""Write small CellProfiler measurement exports for the synthetic TIMED fixture."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from statistics import median

import pyarrow as pa
import pyarrow.parquet as pq
from timed_dataserver.timed_measurement_dictionary import DECLARATION_DIGEST, INTENSITY_FEATURES

if __package__:
    from . import timed_mask_stores as masks
else:
    import timed_mask_stores as masks

TIMED_FEATURES_DIRECTORY = "timed-features"
TIMED_PROFILES_DIRECTORY = "timed-profiles"
DNA = "Nuc_Intensity_Mean_DNA"
ACTIN = "Cell_Intensity_Mean_Actin"
CYTO_ACTIN = "Cyto_Intensity_Mean_Actin"
GOLGI_MEAN = "Golgi_Intensity_Mean_Golgi"
ACTIN_SUM = "Cell_Intensity_Integrated_Actin"
ACTIN_OFFSET = "Cell_Intensity_MassDisplacement_Actin"
EULER_NUMBER = "Cell_AreaShape_EulerNumber_None"
CELL_AREA = "Cell_AreaShape_Area_None"
CELL_SOLIDITY = "Cell_AreaShape_Solidity_None"
NUCLEUS_ECCENTRICITY = "Nuc_AreaShape_Eccentricity_None"
GOLGI_AREA = "Golgi_AreaShape_Area_Golgi"
RADIAL_RING = "Cell_RadialDistribution_FracAtD_DNA_1"
RADIAL_MOMENT = "Nuc_RadialDistribution_ZernikeMagnitude11_DNA"
TEXTURE_OFFSET3 = "Cyto_Texture_AngularSecondMoment_Actin_3"
TEXTURE_OFFSET5 = "Cyto_Texture_AngularSecondMoment_Actin_5"
PEARSON = "Cell_Colocalization_Pearson_ActinGolgi"
MANDERS = "Cell_Colocalization_Manders1_ActinGolgi"
GRANULARITY = "Cell_Granularity_Spectrum_Actin_1"
NEIGHBOR_COUNT = "Cell_Neighbors_WithinRadiusCount_None_100"
PERINUCLEAR_GOLGI = "Golgi_Organization_PerinuclearFraction_Golgi"
GOLGI_FRAGMENTS = "Golgi_Count_Fragments_Golgi"
_SHAPE_VALUES = {
    1: {CELL_AREA: 1234.0, CELL_SOLIDITY: 0.8125, NUCLEUS_ECCENTRICITY: 0.625, GOLGI_AREA: 321.0},
    2: {CELL_AREA: 2469.0, CELL_SOLIDITY: 0.9375, NUCLEUS_ECCENTRICITY: 0.75, GOLGI_AREA: 432.0},
}
_REMAINING_VALUES = {
    1: {
        RADIAL_RING: 0.0625, RADIAL_MOMENT: 0.03125, TEXTURE_OFFSET3: 0.125, TEXTURE_OFFSET5: None,
        PEARSON: -0.5, MANDERS: 0.25, GRANULARITY: 45.0, NEIGHBOR_COUNT: 3.0,
        PERINUCLEAR_GOLGI: 0.625, GOLGI_FRAGMENTS: 0.0,
    },
    2: {
        RADIAL_RING: 0.125, RADIAL_MOMENT: 0.0625, TEXTURE_OFFSET3: 0.25, TEXTURE_OFFSET5: 0.0625,
        PEARSON: 0.25, MANDERS: 0.75, GRANULARITY: 55.0, NEIGHBOR_COUNT: 7.0,
        PERINUCLEAR_GOLGI: 0.875, GOLGI_FRAGMENTS: 3.0,
    },
}
_PLATE = "test_plate"
_WELL = "B01"
_IDENTITY = {
    "featurizer": {"name": "cellprofiler", "version": "1", "declaration_digest": DECLARATION_DIGEST}
}
_PROFILE_IDENTITY = {"sources": {"table": {"identity": _IDENTITY}}}
_FEATURES = tuple(feature.id for feature in INTENSITY_FEATURES) + (
    EULER_NUMBER, *_SHAPE_VALUES[1], *_REMAINING_VALUES[1]
)
_OBJECT_SCHEMA = pa.schema(
    [
        ("plate", pa.string()),
        ("well", pa.string()),
        ("site", pa.int64()),
        ("t", pa.int64()),
        ("feature_cell_label", pa.int64()),
        ("primary_nucleus_label", pa.int64()),
        *((feature, pa.float64()) for feature in _FEATURES),
    ]
)


def _object_row(
    site: int, t: int, dna: float | None, actin: float | None, *, label: int = 1
) -> dict:
    values = {}
    for descriptor in INTENSITY_FEATURES:
        value = actin if descriptor.join_target == "cell" else dna
        if value is not None and descriptor.format == "integrated":
            value *= 200
        if value is not None and descriptor.format == "distance":
            value *= 2
        values[descriptor.id] = value
    values[EULER_NUMBER] = -1.0
    shapes = _SHAPE_VALUES[site]
    values.update(shapes if t == 0 and label == 1 else dict.fromkeys(shapes))
    remaining = _REMAINING_VALUES[site]
    values.update(remaining if t == 0 and label == 1 else dict.fromkeys(remaining))
    if site == 1 and t == 0 and label == 1:
        values.update(
            {CYTO_ACTIN: 0.4, GOLGI_MEAN: 0.2, ACTIN_SUM: 123.45678, ACTIN_OFFSET: 1.23456}
        )
    return {
        "plate": _PLATE,
        "well": _WELL,
        "site": site,
        "t": t,
        "feature_cell_label": label,
        "primary_nucleus_label": label,
        **values,
    }


def _write_object_parts(output: Path, root: Path, rows: list[dict]) -> None:
    segmentation = output / masks.TIMED_SEGMENTATION_DIRECTORY
    parts = []
    for site in (1, 2):
        identity = {"well": _WELL, "site": site}
        for kind, run in (("cell", masks.CELL_RUN), ("nucleus", masks.NUCLEUS_RUN)):
            array = masks.run_array_dir(segmentation, _PLATE, _WELL, site, run)
            plan = json.dumps(
                {"plate": _PLATE, "well": _WELL, "site": site, "run_id": run}, sort_keys=True
            ).encode()
            (array.parents[2] / "plan.json").write_bytes(plan)
            identity[f"{kind}_label_plan_sha256"] = hashlib.sha256(plan).hexdigest()
        file = f"{_WELL}_s{site}.parquet"
        table = pa.Table.from_pylist([row for row in rows if row["site"] == site], _OBJECT_SCHEMA)
        pq.write_table(_with_identity(table, _IDENTITY | {"site": identity}), root / file)
        parts.append({"file": file, "rows": table.num_rows, "site": identity})
    manifest = {
        "complete": True,
        "plate": _PLATE,
        "featurizer": "cellprofiler",
        "identity": _IDENTITY,
        "parts": parts,
    }
    (root / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")


def _write_well_profiles(root: Path, rows: list[dict]) -> None:
    medians = []
    counts = []
    for t in range(3):
        key = {"plate": _PLATE, "well": _WELL, "t": t, "population": "all"}
        values = {
            feature: [row[feature] for row in rows if row["t"] == t and row[feature] is not None]
            for feature in _FEATURES
        }
        medians.append(
            key | {feature: median(items) if items else None for feature, items in values.items()}
        )
        counts.append(key | {feature: len(items) for feature, items in values.items()})
    keys = [
        ("plate", pa.string()),
        ("well", pa.string()),
        ("t", pa.int64()),
        ("population", pa.string()),
    ]
    for name, rows, dtype in (("median", medians, pa.float64()), ("n", counts, pa.int64())):
        schema = pa.schema([*keys, *((feature, dtype) for feature in _FEATURES)])
        pq.write_table(
            _with_identity(pa.Table.from_pylist(rows, schema), _PROFILE_IDENTITY),
            root / f"{name}.parquet",
        )
    manifest = {
        "complete": True,
        "plate": _PLATE,
        "featurizer": "cellprofiler",
        "identity": _PROFILE_IDENTITY,
    }
    (root / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")


def _with_identity(table: pa.Table, identity: dict) -> pa.Table:
    return table.replace_schema_metadata(
        {b"timed.identity": json.dumps(identity, sort_keys=True).encode()}
    )


def write_fixture_timed_measurements(output: Path) -> None:
    """Write the two v1 export roots after creating the synthetic production masks."""
    objects = output / TIMED_FEATURES_DIRECTORY / "cellprofiler" / _PLATE
    profiles = output / TIMED_PROFILES_DIRECTORY / "cellprofiler" / _PLATE
    objects.mkdir(parents=True)
    profiles.mkdir(parents=True)
    rows = [
        _object_row(1, 0, 0.25, 0.5),
        _object_row(2, 0, 0.5, 1.0),
        _object_row(1, 1, 0.0, 0.75),
        _object_row(2, 1, 0.5, 0.25),
        # Label 1 refers to a different cell in the frame-2 mask.
        _object_row(1, 2, None, 0.25),
        _object_row(1, 2, None, None, label=2),
        # Two rows claim the same nucleus key, while their cell keys are distinct.
        _object_row(1, 2, None, None, label=3) | {"primary_nucleus_label": 1},
        _object_row(1, 2, None, 0.25, label=5) | {"primary_nucleus_label": 0},
    ]
    _write_object_parts(output, objects, rows)
    _write_well_profiles(profiles, rows)
