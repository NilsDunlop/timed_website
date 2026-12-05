"""The verified CellProfiler well and object lookups over HTTP."""

from __future__ import annotations

import base64
import json
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from statistics import median
from typing import TYPE_CHECKING

import httpx
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient
from png_reader import read_png
from timed_dataserver import timed_measurements
from timed_dataserver.app import ServerSettings, create_app
from timed_dataserver.mask_outlines import outline_mask
from timed_dataserver.readers.timed import TimedMaskPlane
from timed_dataserver.timed_mask_config import TimedMaskMapping
from timed_dataserver.timed_measurement_dictionary import AREA_SHAPE_FEATURES, INTENSITY_FEATURES

from scripts import timed_mask_stores
from scripts.make_test_data import HEIGHT, WIDTH, generate_test_data
from scripts.timed_measurement_stores import (
    ACTIN_OFFSET,
    ACTIN_SUM,
    CELL_AREA,
    CELL_SOLIDITY,
    CYTO_ACTIN,
    EULER_NUMBER,
    GOLGI_AREA,
    GOLGI_FRAGMENTS,
    GOLGI_MEAN,
    GRANULARITY,
    MANDERS,
    NEIGHBOR_COUNT,
    NUCLEUS_ECCENTRICITY,
    PEARSON,
    PERINUCLEAR_GOLGI,
    RADIAL_MOMENT,
    RADIAL_RING,
    TEXTURE_OFFSET3,
    TEXTURE_OFFSET5,
)

if TYPE_CHECKING:
    from conftest import WriteAudit

TOKEN = "timed-measurement-test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
DNA = "Nuc_Intensity_Mean_DNA"
ACTIN = "Cell_Intensity_Mean_Actin"
PLATE = "test_plate"
FEATURES = "timed-features"
PROFILES = "timed-profiles"
SEGMENTATION = timed_mask_stores.TIMED_SEGMENTATION_DIRECTORY
MODEL = timed_mask_stores.CELL_RUN


@pytest.fixture(scope="module")
def data_root(tmp_path_factory: pytest.TempPathFactory, write_audit: WriteAudit) -> Path:
    root = tmp_path_factory.mktemp("timed-measurement-routes")
    generate_test_data(root)
    write_audit.watch(root)
    return root


@contextmanager
def _server(
    root: Path,
    state: Path,
    *,
    features: bool = True,
    profiles: bool = True,
    segmentation: bool = True,
) -> Iterator[tuple[TestClient, str]]:
    settings = ServerSettings(
        data_roots=(root,),
        state_dir=state,
        environment="local",
        timed_features={root: root / FEATURES} if features else {},
        timed_profiles={root: root / PROFILES} if profiles else {},
        timed_masks=(TimedMaskMapping(root, root / SEGMENTATION, layout="production"),)
        if segmentation
        else (),
    )
    with TestClient(create_app(settings, TOKEN)) as client:
        linked = client.post(
            "/api/datasets", headers=AUTH, json={"path": str(root / f"{PLATE}.zarr")}
        )
        assert linked.status_code == 201, linked.text
        yield client, linked.json()["id"]


@pytest.fixture
def server(data_root: Path, tmp_path: Path) -> Iterator[tuple[TestClient, str]]:
    with _server(data_root, tmp_path / "state") as value:
        yield value


def _get(server: tuple[TestClient, str], endpoint: str, **params: str | int) -> httpx.Response:
    client, dataset = server
    return client.get(
        f"/api/datasets/{dataset}/measurements/{endpoint}",
        headers=AUTH,
        params={"well": "B01", "site": 1, "t": 0, "feature": DNA, **params},
    )


def _well(server: tuple[TestClient, str], **params: str | int) -> dict:
    response = _get(server, "well", **params)
    assert response.status_code == 200, response.text
    return response.json()


def _pick(server: tuple[TestClient, str], **params: str | int) -> dict:
    response = _get(server, "pick", **{"model": MODEL, "x": 64, "y": 130, **params})
    assert response.status_code == 200, response.text
    return response.json()


def test_well_value_scope_count_and_partial_coverage(server: tuple[TestClient, str]) -> None:
    assert _well(server) == {
        "feature": DNA,
        "well": "B01",
        "value": 0.375,
        "n": 2,
        "status": "measured",
        "aggregation": "median",
        "population": "all",
        "scope": "well",
        "scale": "raw_0_1",
        "available": True,
        "can_pick": True,
        "pick_model": MODEL,
    }
    assert _well(server, well="b01", site=2, feature=ACTIN)["value"] == 0.75
    assert _well(server, t=1)["value"] == 0.25
    assert _well(server, t=1, feature=ACTIN)["value"] == 0.5
    unavailable = _well(server, well="A01")
    assert unavailable["available"] is False and unavailable["status"] == "unavailable"
    no_contributors = _well(server, t=2)
    assert (no_contributors["status"], no_contributors["n"], no_contributors["value"]) == (
        "no_contributors",
        0,
        None,
    )


def test_roots_are_independent(data_root: Path, tmp_path: Path) -> None:
    with _server(data_root, tmp_path / "well-state", features=False, segmentation=False) as server:
        profile = _well(server)
        assert profile["value"] == 0.375 and profile["can_pick"] is False
        assert _pick(server)["status"] == "unavailable"
    with _server(data_root, tmp_path / "object-state", profiles=False) as server:
        profile = _well(server)
        assert profile["status"] == "unavailable" and profile["can_pick"] is True
        assert profile["available"] is True
        assert _pick(server)["value"] == 0.25
    with _server(data_root, tmp_path / "neither-state", features=False, profiles=False) as server:
        assert _well(server)["available"] is False


def test_each_feature_reads_its_own_mask_and_returns_full_geometry(
    server: tuple[TestClient, str],
) -> None:
    dna = _pick(server)
    covering_cell = _pick(server, feature=ACTIN)
    actin = _pick(server, feature=ACTIN, x=84, y=56)
    assert (dna["status"], dna["label"], dna["value"]) == ("measured", 1, 0.25)
    assert (covering_cell["label"], covering_cell["value"]) == (2, None)
    assert (actin["status"], actin["label"], actin["value"]) == ("measured", 1, 0.5)
    for picked, plane in (
        (dna, timed_mask_stores.production_frame_nuclei),
        (actin, timed_mask_stores.production_frame_labels),
    ):
        outline = picked["outline"]
        x0, y0, x1, y1 = outline["bounds"]
        prefix, payload = outline["data_url"].split(",", 1)
        assert prefix == "data:image/png;base64"
        pixels = read_png(base64.b64decode(payload)).pixels
        selected = plane(timed_mask_stores.MEASUREMENT_FIELD_INDEX, 0, HEIGHT, WIDTH) == 1
        assert (y0, y1) == (np.nonzero(selected)[0].min(), np.nonzero(selected)[0].max() + 1)
        assert (x0, x1) == (np.nonzero(selected)[1].min(), np.nonzero(selected)[1].max() + 1)
        expected = outline_mask(np.pad(selected[y0:y1, x0:x1], 1), 2)[1:-1, 1:-1]
        assert np.array_equal(pixels, expected)


def test_distinct_pick_statuses_and_frame_scope(server: tuple[TestClient, str]) -> None:
    assert _pick(server, t=1, x=104)["value"] == 0
    assert _pick(server, site=2, x=88, y=56)["value"] == 0.5
    assert _pick(server, t=1, feature=ACTIN, x=124, y=56)["value"] == 0.75
    background = _pick(server, x=0, y=0)
    assert (background["status"], background["label"], background["outline"]) == (
        "background",
        None,
        None,
    )
    unmatched = _pick(server, y=152)
    assert (unmatched["status"], unmatched["label"], unmatched["value"]) == ("unmatched", 2, None)
    assert unmatched["outline"] is not None
    duplicate = _pick(server, t=2, x=144, y=152)
    assert (duplicate["status"], duplicate["value"]) == ("ambiguous", None)
    wrong_model = _pick(server, model="masks_raw")
    assert (wrong_model["status"], wrong_model["value"], wrong_model["outline"]) == (
        "incompatible_run",
        None,
        None,
    )
    assert _well(server, model="masks_raw")["value"] == 0.375
    assert _well(server, model="masks_raw")["can_pick"] is False


def test_reused_labels_select_the_current_frame_row(server: tuple[TestClient, str]) -> None:
    picked = _pick(server, feature=ACTIN, t=1, x=124, y=56)
    assert (picked["label"], picked["value"]) == (1, 0.75)
    reused = _pick(server, feature=ACTIN, t=2, x=144, y=152)
    assert (reused["label"], reused["value"]) == (1, 0.25)
    assert reused["outline"]["bounds"] != picked["outline"]["bounds"]
    blank = _pick(server, feature=ACTIN, t=2, x=144, y=56)
    assert (blank["label"], blank["status"], blank["value"]) == (2, "unmatched", None)
    assert blank["outline"] is not None
    well = _well(server, feature=ACTIN, t=2)
    assert (well["value"], well["n"]) == (0.25, 2)


def _table(server: tuple[TestClient, str], route: str, **params: str | int) -> dict:
    response = _get(server, route, **params)
    assert response.status_code == 200, response.text
    return response.json()


def test_catalogue_is_verified_and_well_scope_is_shared_across_sites(
    server: tuple[TestClient, str],
) -> None:
    first = _table(server, "catalogue")
    second = _table(server, "catalogue", site=2)
    assert first["profile_status"] == first["object_status"] == "available"
    assert first["well_scope"] and first["well_scope"] == second["well_scope"]
    assert first["producer_times"] == list(range(6))
    assert first["pick_model"] == MODEL and first["targets"] == ["cell", "nucleus"]
    assert first["cell_primary_nucleus"] is True
    assert [descriptor["id"] for descriptor in first["features"]] == [
        item.id for item in INTENSITY_FEATURES
    ]
    assert all(descriptor["well"] and descriptor["object"] for descriptor in first["features"])
    features = {descriptor["id"]: descriptor for descriptor in first["features"]}
    assert features[CYTO_ACTIN]["join_target"] == features[GOLGI_MEAN]["outline"] == "cell"
    assert features[DNA]["join_target"] == features[DNA]["outline"] == "nucleus"
    assert features[ACTIN_OFFSET]["unit"] == "px"
    assert features[ACTIN_SUM]["format"] == "integrated"


def test_area_shape_uses_family_catalogue_and_existing_pooled_and_object_blocks(
    server: tuple[TestClient, str],
) -> None:
    intensity = _table(server, "catalogue")
    shapes = _table(server, "catalogue", family="AreaShape")
    assert [row["id"] for row in shapes["features"]] == [
        descriptor.id for descriptor in AREA_SHAPE_FEATURES
    ]
    assert all(row["family"] == "Intensity" and "dmso" not in row for row in intensity["features"])
    existing = len(intensity["features"]) + len(shapes["features"])
    assert _table(server, "catalogue", family="all")["features"][:existing] == (
        intensity["features"] + shapes["features"]
    )
    assert _get(server, "catalogue", family="Unknown").status_code == 422
    shape = {row["id"]: row for row in shapes["features"]}
    assert {key for key, row in shape.items() if row["well"] or row["object"]} == {
        CELL_AREA, CELL_SOLIDITY, NUCLEUS_ECCENTRICITY, GOLGI_AREA, EULER_NUMBER
    }
    assert all(not row["dmso"] for row in shape.values())

    selected = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
    assert selected["status"] == "selected"
    assert (selected["label"], selected["primary_nucleus_label"]) == (1, 1)
    assert selected["outline"]
    features = ",".join((CELL_AREA, CELL_SOLIDITY, NUCLEUS_ECCENTRICITY, GOLGI_AREA, EULER_NUMBER))
    wells = _table(
        server, "well-block", well_scope=shapes["well_scope"], features=features
    )["values"]
    assert {key: reading["value"] for key, reading in wells.items()} == {
        CELL_AREA: 1851.5,
        CELL_SOLIDITY: 0.875,
        NUCLEUS_ECCENTRICITY: 0.6875,
        GOLGI_AREA: 376.5,
        EULER_NUMBER: -1.0,
    }
    assert {reading["n"] for reading in wells.values()} == {2}
    objects = _table(
        server, "object-block", model=MODEL, target="cell", selection=selected["selection"],
        features=features,
    )["values"]
    assert {key: reading["value"] for key, reading in objects.items()} == {
        CELL_AREA: 1234.0,
        CELL_SOLIDITY: 0.8125,
        NUCLEUS_ECCENTRICITY: 0.625,
        GOLGI_AREA: 321.0,
        EULER_NUMBER: -1.0,
    }


def test_remaining_families_describe_covered_columns_and_reuse_one_cell_pick(
    server: tuple[TestClient, str],
) -> None:
    expected = {
        "RadialDistribution": {RADIAL_RING, RADIAL_MOMENT},
        "Texture": {TEXTURE_OFFSET3, TEXTURE_OFFSET5},
        "Colocalization": {PEARSON, MANDERS},
        "Granularity": {GRANULARITY},
        "Neighbors": {NEIGHBOR_COUNT},
        "Organization": {PERINUCLEAR_GOLGI},
        "Count": {GOLGI_FRAGMENTS},
    }
    combined = _table(server, "catalogue", family="all")["features"]
    assert len(combined) == len({row["id"] for row in combined}) == 489
    for family, ids in expected.items():
        selected = _table(server, "catalogue", family=family)["features"]
        assert selected == [feature for feature in combined if feature["family"] == family]
        assert {row["id"] for row in selected} == ids
        assert all(row["well"] and row["object"] and not row["dmso"] for row in selected)
    assert not _table(server, "catalogue", well="A01", family="Count")["features"]
    texture = next(row for row in combined if row["id"] == TEXTURE_OFFSET5)
    assert texture["label"] == "Angular second moment (5 px offset)"
    assert texture["aliases"] == ["Angular second moment · 5 px"]
    assert "cytoplasm" in texture["description"]
    assert "cell mask after all segmented nuclei have been removed" in texture["method"]
    assert "no cytoplasmic pixels remain" in texture["availability"]
    assert "5 px" in texture["definition"]

    picked = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
    assert picked["status"] == "selected" and picked["outline"]
    assert (picked["label"], picked["primary_nucleus_label"]) == (1, 1)
    features = ",".join(sorted(set.union(*expected.values())))
    values = _table(
        server,
        "object-block",
        model=MODEL,
        target="cell",
        selection=picked["selection"],
        features=features,
    )["values"]
    assert values[RADIAL_RING] == {"status": "measured", "value": 0.0625}
    assert values[RADIAL_MOMENT] == {"status": "measured", "value": 0.03125}
    assert values[TEXTURE_OFFSET3] == {"status": "measured", "value": 0.125}
    assert values[TEXTURE_OFFSET5] == {"status": "null", "value": None}
    assert values[PEARSON] == {"status": "measured", "value": -0.5}
    assert values[MANDERS] == {"status": "measured", "value": 0.25}
    assert values[GRANULARITY] == {"status": "measured", "value": 45.0}
    assert values[NEIGHBOR_COUNT] == {"status": "measured", "value": 3.0}
    assert values[PERINUCLEAR_GOLGI] == {"status": "measured", "value": 0.625}
    assert values[GOLGI_FRAGMENTS] == {"status": "measured", "value": 0.0}

    well = _table(server, "well-block", features=f"{GOLGI_FRAGMENTS},{TEXTURE_OFFSET5}")["values"]
    assert well[GOLGI_FRAGMENTS] == {"status": "measured", "value": 1.5, "n": 2}
    assert well[TEXTURE_OFFSET5] == {"status": "measured", "value": 0.0625, "n": 1}
    empty = _table(server, "well-block", t=1, features=GOLGI_FRAGMENTS)["values"][GOLGI_FRAGMENTS]
    assert empty == {"status": "no_contributors", "value": None, "n": 0}


def test_well_blocks_preserve_scale_counts_and_distinct_statuses(
    server: tuple[TestClient, str],
) -> None:
    requested = ",".join((DNA, ACTIN, ACTIN_SUM, ACTIN_OFFSET, EULER_NUMBER))
    first = _table(server, "well-block", features=requested)["values"]
    assert first[DNA] == {"status": "measured", "value": 0.375, "n": 2}
    assert first[ACTIN] == {"status": "measured", "value": 0.75, "n": 2}
    assert first[ACTIN_SUM] == {"status": "measured", "value": (123.45678 + 200) / 2, "n": 2}
    assert first[ACTIN_OFFSET] == {"status": "measured", "value": (1.23456 + 2) / 2, "n": 2}
    assert first[EULER_NUMBER] == {"status": "measured", "value": -1, "n": 2}
    assert _table(server, "well-block", t=2, features=requested)["values"][DNA] == {
        "status": "no_contributors",
        "value": None,
        "n": 0,
    }
    block = [item.id for item in INTENSITY_FEATURES[:26]]
    assert len(_table(server, "well-block", features=",".join(block[:25]))["values"]) == 25
    for invalid in (",".join(block), f"{DNA},{DNA}", "primary_nucleus_label", f"{ACTIN},"):
        assert _get(server, "well-block", features=invalid).status_code == 422


def test_well_block_keeps_median_counts_and_completed_blocks_in_the_same_revision(
    data_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    profile = root / PROFILES / "cellprofiler" / PLATE
    counts = profile / "n.parquet"
    table = pq.read_table(counts)
    index = table.schema.get_field_index(ACTIN)
    replacement = counts.with_suffix(".replace")
    pq.write_table(
        table.set_column(index, ACTIN, pa.array([99] * len(table), type=pa.int64())), replacement
    )
    project = timed_measurements._block_rows

    def replace_after_median(path, keys, features):
        rows = project(path, keys, features)
        if path == profile / "median.parquet":
            replacement.replace(counts)
        return rows

    with _server(root, tmp_path / "state") as server:
        scope = _table(server, "catalogue")["well_scope"]
        first = _table(server, "well-block", well_scope=scope, features=ACTIN)["values"][ACTIN]
        assert first == {"status": "measured", "value": 0.75, "n": 2}
        with monkeypatch.context() as patch:
            patch.setattr(timed_measurements, "_block_rows", replace_after_median)
            assert _get(server, "well-block", well_scope=scope, features=ACTIN).status_code == 503

        stale = _table(server, "well-block", well_scope=scope, features=ACTIN)["values"][ACTIN]
        assert stale == {"status": "revision_changed", "value": None, "n": None}
        new_scope = _table(server, "catalogue")["well_scope"]
        assert new_scope != scope
        current = {"status": "measured", "value": 0.75, "n": 99}
        assert (
            _table(server, "well-block", well_scope=new_scope, features=ACTIN)["values"][ACTIN]
            == current
        )
        assert _table(server, "well-block", features=ACTIN)["values"][ACTIN] == current


@pytest.fixture
def reference_root(data_root: Path, tmp_path: Path) -> Path:
    root = tmp_path / "reference-copy"
    _copy_measurements(data_root, root)
    profile = root / PROFILES / "cellprofiler" / PLATE
    manifest = profile / "manifest.json"
    record = json.loads(manifest.read_text())
    record["identity"]["controls"] = ["A02", "C01", "C02", "C03", "C04", "C05"]
    record["identity"]["parameters"] = {"robust": {"minimum_reference_wells": 4}}
    provenance = {b"timed.identity": json.dumps(record["identity"]).encode()}
    manifest.write_text(json.dumps(record), encoding="utf-8")
    for name in ("median.parquet", "n.parquet"):
        path = profile / name
        table = pq.read_table(path)
        # Give the control a different well profile while keeping the tested original intact.
        control = table.set_column(
            table.schema.get_field_index("well"), "well", pa.array(["A02"] * len(table))
        )
        if name == "median.parquet":
            control = control.set_column(
                control.schema.get_field_index(ACTIN), ACTIN, pa.array([0.2] * len(table))
            )
        pq.write_table(pa.concat_tables([table, control]).replace_schema_metadata(provenance), path)
    rows = []

    def add(t, *, center, finite=(5, 4), wells=(5, 5), exclude="", **criteria):
        for stat, values in (
            ("center", center),
            ("n_values", finite),
            ("n_wells", wells),
            ("mad", (0, 0)),
        ):
            rows.append(
                {
                    "plate": PLATE,
                    "population": "all",
                    "window": "hour",
                    "t": t,
                    "left_out_well": exclude,
                    "statistic": stat,
                    ACTIN: values[0],
                    DNA: values[1],
                    **criteria,
                }
            )

    actin_controls = [[0.1] * 10, [0.2] * 3, [0.4212345678901] * 2, [0.45], [0.62]]
    actin_center = median([median(values) for values in actin_controls])
    assert actin_center != median([value for values in actin_controls for value in values])
    add(0, center=(actin_center, 0.38))
    add(
        0,
        center=(median([median(values) for values in actin_controls[1:]]), 0.41),
        finite=(4, 4),
        wells=(4, 4),
        exclude="A02",
    )
    add(1, center=(0, 0.4))
    add(2, center=(0.4, 0.6), finite=(3, None))
    add(3, center=(0.9, 0.9), population="living_interior")
    add(4, center=(0.23, 0.18))
    add(4, center=(0.24, 0.19))
    add(0, center=(0.9, 0.9), plate="test_plate_2")
    add(None, center=(0.91, 0.92), window="pooled")
    add(None, center=(0.92, 0.93), window="pooled", exclude="A02")
    keys = ["plate", "population", "window", "left_out_well", "statistic"]
    schema = pa.schema(
        [
            ("t", pa.int64()),
            *((name, pa.large_string()) for name in keys),
            (ACTIN, pa.float64()),
            (DNA, pa.float64()),
        ],
        metadata=provenance,
    )
    pq.write_table(pa.Table.from_pylist(rows, schema), profile / "reference.parquet")
    return root


def test_area_shape_reference_advertises_coverage_and_keeps_control_exclusion(
    reference_root: Path, tmp_path: Path
) -> None:
    reference = reference_root / PROFILES / "cellprofiler" / PLATE / "reference.parquet"
    with _server(reference_root, tmp_path / "state") as server:
        area_catalogue = _table(server, "catalogue", family="AreaShape")
        assert "dmso_scope" not in area_catalogue
        assert all(not row["dmso"] for row in area_catalogue["features"])
        assert "dmso_scope" in _table(server, "catalogue")

        table = pq.read_table(reference)
        values = []
        for row in table.select(["t", "left_out_well", "statistic"]).to_pylist():
            center = 1700.5 if not row["left_out_well"] else 1300.5
            statistics = {"center": center + 10 * (row["t"] or 0), "n_values": 4, "n_wells": 5}
            values.append(statistics.get(row["statistic"]))
        table = table.append_column(CELL_AREA, pa.array(values, type=pa.float64()))
        pq.write_table(table, reference)

        for well, hour, center in (("B01", 0, 1700.5), ("B01", 1, 1710.5), ("A02", 0, 1300.5)):
            catalogue = _table(server, "catalogue", well=well, family="AreaShape")
            assert {row["id"] for row in catalogue["features"] if row["dmso"]} == {CELL_AREA}
            assert catalogue.get("dmso_excluded_well") == ("A02" if well == "A02" else None)
            values = _table(
                server, "well-block", product="dmso", well=well, t=hour,
                dmso_scope=catalogue["dmso_scope"], features=CELL_AREA,
            )["dmso"][CELL_AREA]
            assert values == {"status": "measured", "value": center, "n_values": 4, "n_wells": 5}


def test_remaining_family_can_be_covered_only_by_the_correct_hourly_reference(
    reference_root: Path, tmp_path: Path
) -> None:
    path = reference_root / PROFILES / "cellprofiler" / PLATE / "reference.parquet"
    table = pq.read_table(path)
    exclusions = table["left_out_well"].to_pylist()
    statistics = table["statistic"].to_pylist()
    values = [
        {"center": 0.0 if not excluded else 2.0, "n_values": 4, "n_wells": 5}.get(stat)
        for excluded, stat in zip(exclusions, statistics, strict=True)
    ]
    table = table.drop([ACTIN, DNA]).append_column(
        GOLGI_FRAGMENTS, pa.array(values, type=pa.float64())
    )
    pq.write_table(table, path)
    with _server(reference_root, tmp_path / "state") as server:
        intensity = _table(server, "catalogue")
        assert "dmso_scope" not in intensity
        assert all("dmso" not in row for row in intensity["features"])
        combined = _table(server, "catalogue", family="all")
        assert combined.get("dmso_scope")
        assert {row["id"] for row in combined["features"] if row["dmso"]} == {GOLGI_FRAGMENTS}

        scope = _table(server, "catalogue", well="A01", family="Count")
        row, = scope["features"]
        assert (row["id"], row["well"], row["object"], row["dmso"]) == (
            GOLGI_FRAGMENTS, False, False, True
        )
        for well, excluded, center in (("A01", None, 0.0), ("A02", "A02", 2.0)):
            catalogue = _table(server, "catalogue", well=well, family="Count")
            assert catalogue.get("dmso_excluded_well") == excluded
            reading = _table(
                server,
                "well-block",
                product="dmso",
                well=well,
                dmso_scope=catalogue["dmso_scope"],
                features=GOLGI_FRAGMENTS,
            )["dmso"][GOLGI_FRAGMENTS]
            assert reading == {"status": "measured", "value": center, "n_values": 4, "n_wells": 5}


def test_dmso_batch_keeps_exact_hour_exclusion_and_feature_support(
    reference_root: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with _server(reference_root, tmp_path / "state", features=False, segmentation=False) as server:
        treatment = _table(server, "catalogue")
        assert treatment["profile_status"] == "available" and treatment["object_status"] == "absent"
        assert treatment["dmso_scope"] == _table(server, "catalogue", site=2)["dmso_scope"]
        assert "dmso_excluded_well" not in treatment
        other = _table(server, "catalogue", well="A01")
        assert other["dmso_scope"] == treatment["dmso_scope"] and other["well_scope"] is None
        control = _table(server, "catalogue", well="A02")
        assert control["dmso_scope"] != treatment["dmso_scope"]
        assert control["dmso_excluded_well"] == "A02"

        requested = f"{ACTIN},{DNA},{ACTIN_OFFSET}"
        with monkeypatch.context() as patch:
            original = timed_measurements._block_rows

            def checked_projection(path, keys, ids):
                assert path.name == "reference.parquet"
                assert keys == {
                    "t": 0,
                    "plate": PLATE,
                    "population": "all",
                    "window": "hour",
                    "left_out_well": "",
                }
                assert ids == ("statistic", ACTIN, DNA)
                return original(path, keys, ids)

            patch.setattr(timed_measurements, "_block_rows", checked_projection)
            first = _table(server, "well-block", product="dmso", features=requested)
        assert first["values"] == {}
        assert first["dmso"][ACTIN] == {
            "status": "measured",
            "value": 0.4212345678901,
            "n_values": 5,
            "n_wells": 5,
        }
        assert first["dmso"][DNA] == {
            "status": "measured",
            "value": 0.38,
            "n_values": 4,
            "n_wells": 5,
        }
        assert first["dmso"][ACTIN_OFFSET]["status"] == "missing_column"
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN, well="A02")["dmso"][ACTIN][
                "value"
            ]
            == (0.4212345678901 + 0.45) / 2
        )
        well = _table(server, "well-block", well="A02", features=ACTIN)
        assert well == {"values": {ACTIN: {"status": "measured", "value": 0.2, "n": 2}}}
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN, t=1)["dmso"][ACTIN][
                "value"
            ]
            == 0
        )
        absent = _table(server, "well-block", product="dmso", features=requested, well="A02", t=1)
        assert {value["status"] for value in absent["dmso"].values()} == {"unavailable"}
        insufficient = _table(server, "well-block", product="dmso", features=requested, t=2)["dmso"]
        assert insufficient[ACTIN] == {
            "status": "insufficient_controls",
            "value": None,
            "n_values": 3,
            "n_wells": 5,
        }
        assert insufficient[DNA]["status"] == "unavailable"
        for t, expected in [(3, "unavailable"), (4, "ambiguous")]:
            unavailable = _table(server, "well-block", product="dmso", features=ACTIN, t=t)
            assert unavailable["dmso"][ACTIN]["status"] == expected
        metadata = reference_root / f"{PLATE}.zarr" / "B01_s1.zarr" / "zarr.json"
        document = json.loads(metadata.read_text())
        document["attributes"]["timed"]["t_indices"] = [0, 2, 4, 6, 8, 10]
        metadata.write_text(json.dumps(document), encoding="utf-8")
        # Both sites display frame index 1, but their exports have distinct producer hours.
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN, t=1, site=1)["dmso"][
                ACTIN
            ]["status"]
            == "insufficient_controls"
        )
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN, t=1, site=2)["dmso"][
                ACTIN
            ]["value"]
            == 0
        )


def test_dmso_export_revision_and_plate_keep_independent_scopes(
    reference_root: Path, data_root: Path, tmp_path: Path
) -> None:
    profile = reference_root / PROFILES / "cellprofiler" / PLATE
    path = profile / "reference.parquet"
    other_plate = profile.with_name("test_plate_2")
    shutil.copytree(profile, other_plate)
    shutil.copytree(data_root / "test_plate_2.zarr", reference_root / "test_plate_2.zarr")
    manifest = other_plate / "manifest.json"
    record = json.loads(manifest.read_text())
    record["plate"] = "test_plate_2"
    manifest.write_text(json.dumps(record), encoding="utf-8")
    with _server(reference_root, tmp_path / "state") as server:
        client, _ = server
        linked = client.post(
            "/api/datasets", headers=AUTH, json={"path": str(reference_root / "test_plate_2.zarr")}
        )
        assert linked.status_code == 201
        other = client.get(
            f"/api/datasets/{linked.json()['id']}/measurements/catalogue",
            headers=AUTH,
            params={"well": "B01", "site": 1},
        )
        first = _table(server, "catalogue")["dmso_scope"]
        assert other.status_code == 200 and other.json()["dmso_scope"] != first
        other_reference = client.get(
            f"/api/datasets/{linked.json()['id']}/measurements/well-block",
            headers=AUTH,
            params={"well": "B01", "site": 1, "t": 0, "product": "dmso", "features": ACTIN},
        )
        assert other_reference.status_code == 200
        assert other_reference.json()["dmso"][ACTIN]["value"] == 0.9
        table = pq.read_table(path)
        changed = table[ACTIN].to_pylist()
        changed[0] = 0.7
        pq.write_table(
            table.set_column(table.schema.get_field_index(ACTIN), ACTIN, pa.array(changed)), path
        )
        assert _table(server, "catalogue")["dmso_scope"] != first
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN)["dmso"][ACTIN]["value"]
            == 0.7
        )


def test_dmso_retry_is_isolated_and_identity_or_roster_mismatch_is_unavailable(
    reference_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    profile = reference_root / PROFILES / "cellprofiler" / PLATE
    path = profile / "reference.parquet"
    with _server(reference_root, tmp_path / "state") as server:
        with monkeypatch.context() as patch:

            def fail_reference(*args):
                raise OSError("private reference path")

            patch.setattr(timed_measurements._DMSO_FOOTERS, "get", fail_reference)
            assert _table(server, "catalogue")["dmso_scope"]
            failure = _get(server, "well-block", product="dmso", features=ACTIN)
            assert failure.status_code == 503 and "private reference path" not in failure.text
            assert _table(server, "well-block", features=ACTIN)["values"][ACTIN]["value"] == 0.75
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN)["dmso"][ACTIN]["status"]
            == "measured"
        )
        table = pq.read_table(path)
        pq.write_table(table.replace_schema_metadata(None), path)
        assert "dmso_scope" not in _table(server, "catalogue")
        assert (
            _table(server, "well-block", product="dmso", features=ACTIN)["dmso"][ACTIN]["status"]
            == "unavailable"
        )

        manifest = profile / "manifest.json"
        record = json.loads(manifest.read_text())
        record["identity"]["controls"].append(record["identity"]["controls"][0])
        manifest.write_text(json.dumps(record), encoding="utf-8")
        provenance = {b"timed.identity": json.dumps(record["identity"]).encode()}
        pq.write_table(table.replace_schema_metadata(provenance), path)
        for name in ("median.parquet", "n.parquet"):
            path = profile / name
            values = pq.read_table(path)
            pq.write_table(values.replace_schema_metadata(provenance), path)
        assert "dmso_scope" not in _table(server, "catalogue")
        assert _table(server, "well-block", features=ACTIN)["values"][ACTIN]["value"] == 0.75


def test_dmso_request_rejects_a_roster_changed_since_the_catalogue(
    reference_root: Path, tmp_path: Path
) -> None:
    profile = reference_root / PROFILES / "cellprofiler" / PLATE
    reference = profile / "reference.parquet"
    with _server(reference_root, tmp_path / "state") as server:
        original = _table(server, "catalogue")
        assert "dmso_excluded_well" not in original
        params = {"product": "dmso", "features": ACTIN}
        old_scope = original["dmso_scope"]
        assert (
            _table(server, "well-block", dmso_scope=old_scope, **params)["dmso"][ACTIN]["value"]
            == 0.4212345678901
        )

        manifest = profile / "manifest.json"
        record = json.loads(manifest.read_text())
        record["identity"]["controls"][0] = "B01"
        manifest.write_text(json.dumps(record), encoding="utf-8")
        provenance = {b"timed.identity": json.dumps(record["identity"]).encode()}
        for name in ("median.parquet", "n.parquet"):
            path = profile / name
            table = pq.read_table(path)
            pq.write_table(table.replace_schema_metadata(provenance), path)
        table = pq.read_table(reference)
        excluded = ["B01" if well == "A02" else well for well in table["left_out_well"].to_pylist()]
        index = table.schema.get_field_index("left_out_well")
        table = table.set_column(index, "left_out_well", pa.array(excluded, type=pa.large_string()))
        pq.write_table(table.replace_schema_metadata(provenance), reference)

        stale = _table(server, "well-block", dmso_scope=old_scope, **params)
        assert stale["values"] == {} and stale["dmso"][ACTIN]["status"] == "revision_changed"
        current = _table(server, "catalogue")
        assert current["dmso_excluded_well"] == "B01" and current["dmso_scope"] != old_scope
        new = _table(server, "well-block", dmso_scope=current["dmso_scope"], **params)
        assert new["dmso"][ACTIN]["value"] == (0.4212345678901 + 0.45) / 2
        reference.unlink()
        removed = _table(server, "well-block", dmso_scope=current["dmso_scope"], **params)
        assert removed["dmso"][ACTIN]["status"] == "revision_changed"
        assert _table(server, "well-block", **params)["dmso"][ACTIN]["status"] == "unavailable"


def test_inspect_reads_geometry_once_then_projects_compartment_blocks(
    server: tuple[TestClient, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cell = _table(server, "inspect", target="cell", model=MODEL, x=84, y=56)
    nucleus = _table(server, "inspect", target="nucleus", model=MODEL, x=64, y=130)
    assert cell["status"] == nucleus["status"] == "selected"
    assert cell["label"] == nucleus["label"] == 1
    assert cell["primary_nucleus_label"] == 1 and nucleus["primary_nucleus_label"] is None
    assert cell["outline"] == _pick(server, feature=ACTIN, x=84, y=56)["outline"]
    assert nucleus["outline"] == _pick(server)["outline"]

    def fail_if_decoded(self: TimedMaskPlane) -> None:
        pytest.fail("An object block must not decode plane pixels")

    monkeypatch.setattr(TimedMaskPlane, "labels", fail_if_decoded)
    requested = ",".join((DNA, ACTIN, CYTO_ACTIN, GOLGI_MEAN, ACTIN_SUM, ACTIN_OFFSET))
    cell_values = _table(
        server,
        "object-block",
        target="cell",
        model=MODEL,
        selection=cell["selection"],
        features=requested,
    )["values"]
    expected = {
        DNA: 0.25,
        ACTIN: 0.5,
        CYTO_ACTIN: 0.4,
        GOLGI_MEAN: 0.2,
        ACTIN_SUM: 123.45678,
        ACTIN_OFFSET: 1.23456,
    }
    assert {feature: cell_values[feature]["value"] for feature in expected} == expected
    nucleus_values = _table(
        server,
        "object-block",
        target="nucleus",
        model=MODEL,
        selection=nucleus["selection"],
        features=requested,
    )["values"]
    assert nucleus_values[DNA] == {"status": "measured", "value": 0.25}
    assert nucleus_values[ACTIN]["status"] == "incompatible_target"
    for mismatch in (
        {"t": 1},
        {"site": 2},
        {"target": "nucleus"},
        {"model": "masks_raw"},
        {"selection": "2." + cell["selection"].split(".", 1)[1]},
    ):
        params = {
            "target": "cell",
            "model": MODEL,
            "selection": cell["selection"],
            "features": ACTIN,
        }
        assert _get(server, "object-block", **(params | mismatch)).status_code == 422


def test_object_blocks_distinguish_null_zero_background_unmatched_and_ambiguous(
    server: tuple[TestClient, str],
) -> None:
    blank = _table(server, "inspect", target="cell", model=MODEL, t=2, x=144, y=56)
    assert blank["status"] == "selected" and blank["label"] == 2 and blank["outline"]
    value = _table(
        server,
        "object-block",
        t=2,
        target="cell",
        model=MODEL,
        selection=blank["selection"],
        features=ACTIN,
    )["values"][ACTIN]
    assert value == {"status": "null", "value": None}
    zero = _table(server, "inspect", target="nucleus", model=MODEL, t=1, x=104, y=130)
    value = _table(
        server,
        "object-block",
        t=1,
        target="nucleus",
        model=MODEL,
        selection=zero["selection"],
        features=DNA,
    )["values"][DNA]
    assert value == {"status": "measured", "value": 0.0}
    background = _table(server, "inspect", target="cell", model=MODEL, x=0, y=0)
    assert background["status"] == "background" and background["outline"] is None
    unmatched = _table(server, "inspect", target="nucleus", model=MODEL, x=64, y=152)
    assert (
        unmatched["status"] == "unmatched"
        and unmatched["outline"]
        and unmatched["selection"] is None
    )
    duplicate = _table(server, "inspect", target="nucleus", model=MODEL, t=2, x=144, y=152)
    assert duplicate["status"] == "ambiguous" and duplicate["selection"] is None
    assert (
        _table(server, "inspect", target="cell", model="masks_raw", x=84, y=56)["status"]
        == "incompatible_run"
    )


@pytest.mark.parametrize(
    ("t", "x", "y", "label", "primary", "dna_status", "dna", "actin"),
    [
        (1, 124, 56, 1, 1, "measured", 0.0, 0.75),
        (2, 144, 56, 2, 2, "null", None, None),
        (2, 144, 152, 1, None, "ambiguous", None, 0.25),
        (2, 144, 440, 5, None, "no_primary_nucleus", None, 0.25),
    ],
)
def test_cell_pick_primary_nucleus_status_keeps_same_cell_values(
    server: tuple[TestClient, str],
    t: int,
    x: int,
    y: int,
    label: int,
    primary: int | None,
    dna_status: str,
    dna: float | None,
    actin: float | None,
) -> None:
    params = {"t": t, "target": "cell", "model": MODEL}
    cell = _table(server, "inspect", **params, x=x, y=y)
    assert cell["status"] == "selected" and cell["outline"]
    assert (cell["label"], cell["primary_nucleus_label"]) == (label, primary)
    values = _table(
        server,
        "object-block",
        **params,
        selection=cell["selection"],
        features=f"{DNA},{ACTIN}",
    )["values"]
    assert values[DNA] == {"status": dna_status, "value": dna}
    assert values[ACTIN] == {"status": "null" if actin is None else "measured", "value": actin}


def _copy_measurements(data_root: Path, root: Path) -> None:
    for name in (f"{PLATE}.zarr", FEATURES, PROFILES, SEGMENTATION):
        shutil.copytree(data_root / name, root / name)


@pytest.mark.parametrize("status", ["missing_column", "unsupported"])
def test_optional_nucleus_support_preserves_the_cell_pick(
    data_root: Path, tmp_path: Path, status: str
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    directory = root / FEATURES / "cellprofiler" / PLATE
    path = directory / "B01_s1.parquet"
    with pq.ParquetFile(path) as source:
        table = source.read()
    if status == "missing_column":
        table = table.drop(["primary_nucleus_label"])
    else:
        manifest = directory / "manifest.json"
        record = json.loads(manifest.read_text(encoding="utf-8"))
        site = next(part["site"] for part in record["parts"] if part["file"] == path.name)
        del site["nucleus_label_plan_sha256"]
        manifest.write_text(json.dumps(record), encoding="utf-8")
        footer = record["identity"] | {"site": site}
        table = table.replace_schema_metadata({b"timed.identity": json.dumps(footer).encode()})
    pq.write_table(table, path)
    with _server(root, tmp_path / "state") as server:
        catalogue = _table(server, "catalogue")
        assert catalogue["targets"] == ["cell"] and catalogue["cell_primary_nucleus"]
        params = {"model": MODEL, "target": "cell"}
        picked = _table(server, "inspect", **params, x=84, y=56)
        assert picked["status"] == "selected" and picked["primary_nucleus_label"] is None
        values = _table(
            server,
            "object-block",
            **params,
            selection=picked["selection"],
            features=f"{DNA},{ACTIN}",
        )["values"]
        assert values[DNA] == {"status": status, "value": None}
        assert values[ACTIN] == {"status": "measured", "value": 0.5}


def test_duplicate_cell_key_cannot_attribute_a_primary_nucleus(
    data_root: Path, tmp_path: Path
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    path = root / FEATURES / "cellprofiler" / PLATE / "B01_s1.parquet"
    with pq.ParquetFile(path) as source:
        table = source.read()
    pq.write_table(pa.concat_tables((table, table.slice(0, 1))), path)
    with _server(root, tmp_path / "state") as server:
        picked = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        assert picked["status"] == "ambiguous" and picked["outline"]
        assert picked["primary_nucleus_label"] is None and picked["selection"] is None


def test_nucleus_only_object_columns_allow_cell_and_direct_nucleus_picks(
    data_root: Path, tmp_path: Path
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    path = root / FEATURES / "cellprofiler" / PLATE / "B01_s1.parquet"
    columns = ["plate", "well", "site", "t", "feature_cell_label", "primary_nucleus_label", DNA]
    with pq.ParquetFile(path) as source:
        table = source.read(columns=columns)
    pq.write_table(table, path)
    with _server(root, tmp_path / "state", profiles=False) as server:
        catalogue = _table(server, "catalogue")
        assert catalogue["targets"] == ["cell", "nucleus"] and catalogue["cell_primary_nucleus"]
        assert {row["id"] for row in catalogue["features"] if row["object"]} == {DNA}
        cell = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        nucleus = _table(server, "inspect", model=MODEL, target="nucleus", x=64, y=130)
        assert cell["primary_nucleus_label"] == nucleus["label"] == 1
        assert cell["outline"]["bounds"] != nucleus["outline"]["bounds"]
        for target, pick in (("cell", cell), ("nucleus", nucleus)):
            values = _table(
                server,
                "object-block",
                model=MODEL,
                target=target,
                selection=pick["selection"],
                features=f"{DNA},{ACTIN}",
            )["values"]
            assert values[DNA] == {"status": "measured", "value": 0.25}
            status = "missing_column" if target == "cell" else "incompatible_target"
            assert values[ACTIN] == {"status": status, "value": None}


def test_catalogue_keeps_profile_only_object_only_and_empty_installations(
    data_root: Path,
    tmp_path: Path,
) -> None:
    with _server(data_root, tmp_path / "well", features=False, segmentation=False) as server:
        catalogue = _table(server, "catalogue")
        assert catalogue["profile_status"] == "available" and catalogue["object_status"] == "absent"
        assert catalogue["well_scope"] and not catalogue["targets"]
        assert not catalogue["cell_primary_nucleus"]
        assert all(row["well"] and not row["object"] for row in catalogue["features"])
    with _server(data_root, tmp_path / "object", profiles=False) as server:
        catalogue = _table(server, "catalogue")
        assert catalogue["profile_status"] == "absent" and catalogue["object_status"] == "available"
        assert catalogue["well_scope"] is None and catalogue["targets"] == ["cell", "nucleus"]
        assert catalogue["cell_primary_nucleus"]
        assert all(row["object"] and not row["well"] for row in catalogue["features"])
        assert _table(server, "well-block", features=DNA)["values"][DNA]["status"] == "unavailable"
    with _server(data_root, tmp_path / "empty", features=False, profiles=False) as server:
        catalogue = _table(server, "catalogue")
        assert catalogue["profile_status"] == catalogue["object_status"] == "absent"
        assert not catalogue["features"] and not catalogue["targets"]


def test_well_block_uses_each_sites_producer_time(data_root: Path, tmp_path: Path) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    metadata = root / f"{PLATE}.zarr" / "B01_s1.zarr" / "zarr.json"
    contents = json.loads(metadata.read_text())
    contents["attributes"]["timed"]["t_indices"] = [0, 2, 4, 6, 8, 10]
    metadata.write_text(json.dumps(contents), encoding="utf-8")
    with _server(root, tmp_path / "state", features=False, segmentation=False) as server:
        first = _table(server, "catalogue", site=1)
        second = _table(server, "catalogue", site=2)
        assert first["well_scope"] == second["well_scope"]
        assert first["producer_times"][1] == 2 and second["producer_times"][1] == 1
        assert _table(server, "well-block", features=ACTIN, site=1, t=1)["values"][ACTIN] == {
            "status": "measured",
            "value": 0.25,
            "n": 2,
        }
        assert _table(server, "well-block", features=ACTIN, site=2, t=1)["values"][ACTIN] == {
            "status": "measured",
            "value": 0.5,
            "n": 2,
        }


def test_profile_blocks_check_missing_columns_null_values_and_duplicate_rows(
    data_root: Path,
    tmp_path: Path,
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    path = root / PROFILES / "cellprofiler" / PLATE / "median.parquet"
    with pq.ParquetFile(path) as original:
        table = original.read().drop([ACTIN_OFFSET])
    dna_index = table.schema.get_field_index(DNA)
    table = table.set_column(dna_index, DNA, pa.array([None, 0.25, None], type=pa.float64()))
    pq.write_table(pa.concat_tables((table, table.slice(1, 1))), path)
    with _server(root, tmp_path / "state") as server:
        first = _table(server, "well-block", features=f"{DNA},{ACTIN_OFFSET}")["values"]
        assert first[DNA] == {"status": "null", "value": None, "n": 2}
        assert first[ACTIN_OFFSET]["status"] == "missing_column"
        assert (
            _table(server, "well-block", t=1, features=ACTIN)["values"][ACTIN]["status"]
            == "ambiguous"
        )


def test_different_source_table_identity_keeps_the_verified_well_profile(
    data_root: Path,
    tmp_path: Path,
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    profile = root / PROFILES / "cellprofiler" / PLATE
    manifest = profile / "manifest.json"
    with _server(root, tmp_path / "state") as server:
        before = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        assert before["status"] == "selected"
        record = json.loads(manifest.read_text())
        record["identity"]["sources"]["table"]["identity"]["code"] = {
            "commit": "another-table-source"
        }
        manifest.write_text(json.dumps(record), encoding="utf-8")
        for name in ("median.parquet", "n.parquet"):
            path = profile / name
            with pq.ParquetFile(path) as original:
                table = original.read()
            pq.write_table(
                table.replace_schema_metadata(
                    {b"timed.identity": json.dumps(record["identity"]).encode()}
                ),
                path,
            )
        catalogue = _table(server, "catalogue")
        assert (
            catalogue["profile_status"] == "available"
            and catalogue["object_status"] == "unsupported"
        )
        assert not catalogue["targets"] and not catalogue["pick_model"]
        assert catalogue["features"] and all(
            row["well"] and not row["object"] for row in catalogue["features"]
        )
        assert _table(server, "well-block", features=ACTIN)["values"][ACTIN]["value"] == 0.75
        assert (
            _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)["status"]
            == "unsupported"
        )
        assert (
            _table(
                server,
                "object-block",
                model=MODEL,
                target="cell",
                features=ACTIN,
                selection=before["selection"],
            )["values"][ACTIN]["status"]
            == "unsupported"
        )


def test_transient_object_footer_failure_leaves_catalogue_retryable(
    server: tuple[TestClient, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unavailable(*args: object) -> None:
        raise OSError("private details stay server-side")

    assert _table(server, "catalogue")["object_status"] == "available"
    with monkeypatch.context() as patch:
        patch.setattr(timed_measurements._OBJECT_FOOTERS, "get", unavailable)
        failure = _get(server, "catalogue")
        assert failure.status_code == 503
        assert "private details" not in failure.text
        assert _well(server)["value"] == 0.375 and not _well(server)["can_pick"]
    assert _table(server, "catalogue")["object_status"] == "available"


def test_unknown_profile_footer_does_not_disable_verified_object_only_inspection(
    data_root: Path,
    tmp_path: Path,
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    counts = root / PROFILES / "cellprofiler" / PLATE / "n.parquet"
    with pq.ParquetFile(counts) as original:
        table = original.read()
    pq.write_table(table.replace_schema_metadata(None), counts)
    with _server(root, tmp_path / "state") as server:
        catalogue = _table(server, "catalogue")
        assert (
            catalogue["profile_status"] == "unsupported"
            and catalogue["object_status"] == "available"
        )
        assert catalogue["well_scope"] is None and catalogue["targets"]
        assert (
            _table(server, "well-block", features=ACTIN)["values"][ACTIN]["status"] == "unsupported"
        )
        assert (
            _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)["status"]
            == "selected"
        )


def test_object_selection_binds_mask_revision(data_root: Path, tmp_path: Path) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    with _server(root, tmp_path / "state") as server:
        selected = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        metadata = (
            timed_mask_stores.run_array_dir(root / SEGMENTATION, PLATE, "B01", 1, MODEL)
            / "zarr.json"
        )
        metadata.write_bytes(metadata.read_bytes() + b"\n")
        assert (
            _get(
                server,
                "object-block",
                target="cell",
                model=MODEL,
                selection=selected["selection"],
                features=ACTIN,
            ).status_code
            == 422
        )
        refreshed = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        assert refreshed["selection"] != selected["selection"]
        assert refreshed["outline"] == selected["outline"]


def test_object_block_rejects_replacement_during_projection(
    data_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    path = root / FEATURES / "cellprofiler" / PLATE / "B01_s1.parquet"
    with pq.ParquetFile(path) as original:
        table = original.read()
    column = table.schema.get_field_index(DNA)
    values = table[DNA].to_pylist()
    values[0] = 0.125
    replacement = path.with_suffix(".replace")
    pq.write_table(table.set_column(column, DNA, pa.array(values, type=pa.float64())), replacement)
    project = timed_measurements._block_rows

    def replace_before_read(*args: object) -> pa.Table:
        replacement.replace(path)
        return project(*args)

    with _server(root, tmp_path / "state") as server:
        picked = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        params = {"model": MODEL, "target": "cell", "features": DNA}
        with monkeypatch.context() as patch:
            patch.setattr(timed_measurements, "_block_rows", replace_before_read)
            assert (
                _get(server, "object-block", **params, selection=picked["selection"]).status_code
                == 503
            )
        assert (
            _get(server, "object-block", **params, selection=picked["selection"]).status_code == 422
        )
        refreshed = _table(server, "inspect", model=MODEL, target="cell", x=84, y=56)
        reading = _table(server, "object-block", **params, selection=refreshed["selection"])
        assert reading["values"][DNA] == {"status": "measured", "value": 0.125}


def test_well_coverage_includes_profiles_with_only_the_other_feature(
    data_root: Path, tmp_path: Path
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    for name in ("median.parquet", "n.parquet"):
        path = root / PROFILES / "cellprofiler" / PLATE / name
        with pq.ParquetFile(path) as source:
            actin_only = source.read().drop([DNA])
        pq.write_table(actin_only, path)

    with _server(root, tmp_path / "state", features=False, segmentation=False) as server:
        dna = _well(server)
        assert dna["status"] == "unavailable" and dna["available"] is True
        assert dna["can_pick"] is False
        actin = _well(server, feature=ACTIN)
        assert (actin["status"], actin["value"], actin["n"]) == ("measured", 0.75, 2)
        assert _well(server, well="A01")["available"] is False


def test_well_coverage_survives_missing_object_partition(data_root: Path, tmp_path: Path) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    (root / FEATURES / "cellprofiler" / PLATE / "B01_s2.parquet").unlink()
    with _server(root, tmp_path / "state") as server:
        site2 = _well(server, site=2)
        assert site2["value"] == 0.375 and site2["can_pick"] is False
        assert _pick(server, site=2, x=88, y=56)["status"] == "unavailable"
        assert _pick(server)["value"] == 0.25


def test_unusable_object_footer_or_columns_leave_well_values_readable(
    data_root: Path, tmp_path: Path
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    path = root / FEATURES / "cellprofiler" / PLATE / "B01_s1.parquet"
    with _server(root, tmp_path / "state") as server:
        assert _well(server)["can_pick"] is True
        with pq.ParquetFile(path) as source:
            without_dna = source.read().drop([DNA])
        pq.write_table(without_dna, path)
        reading = _well(server)
        assert reading["value"] == 0.375 and reading["can_pick"] is False
        assert reading["pick_model"] is None
        assert _pick(server)["status"] == "unavailable"
        assert _well(server, feature=ACTIN)["can_pick"] is True
        assert _pick(server, feature=ACTIN, x=84, y=56)["value"] == 0.5

        path.write_bytes(b"Invalid Parquet footer")
        assert _well(server, feature=ACTIN)["value"] == 0.75
        assert _well(server, feature=ACTIN)["can_pick"] is False
        assert _pick(server, feature=ACTIN, x=84, y=56)["status"] == "unavailable"

    with _server(root, tmp_path / "object-only", profiles=False) as server:
        assert _well(server)["available"] is False


def test_equal_label_with_changed_run_plan_cannot_be_joined(
    data_root: Path, tmp_path: Path
) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    run = root / SEGMENTATION / PLATE / "sites" / "B01_s1" / "stage1"
    plan = run / timed_mask_stores.NUCLEUS_RUN / "plan.json"
    plan.write_bytes(plan.read_bytes() + b"\n")
    with _server(root, tmp_path / "state") as server:
        assert _well(server)["value"] == 0.375
        assert _well(server)["can_pick"] is False
        assert _pick(server)["status"] == "incompatible_run"
        assert _pick(server, feature=ACTIN, x=84, y=56)["value"] == 0.5


def test_malformed_query_and_bounds_are_rejected(server: tuple[TestClient, str]) -> None:
    assert _get(server, "well", well="../B01").status_code == 422
    assert _get(server, "well", feature="unknown").status_code == 422
    assert _get(server, "well", t=88).status_code == 422
    assert _get(server, "pick", model=MODEL, x=512, y=64).status_code == 422


@pytest.mark.needs_symlinks
def test_measurement_files_cannot_escape_their_roots(data_root: Path, tmp_path: Path) -> None:
    root = tmp_path / "copy"
    _copy_measurements(data_root, root)
    configured = root / PROFILES / "cellprofiler" / PLATE / "median.parquet"
    outside = tmp_path / "other.parquet"
    configured.rename(outside)
    try:
        configured.symlink_to(outside)
    except OSError as exc:
        pytest.skip(f"symlinks are unavailable: {exc}")
    with _server(root, tmp_path / "state") as server:
        response = _get(server, "well")
        assert response.status_code == 200 and response.json()["value"] is None
        assert str(tmp_path) not in response.text
        assert _pick(server)["value"] == 0.25
