"""The verified CellProfiler well and object lookups over HTTP."""

from __future__ import annotations

import base64
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

import httpx
import numpy as np
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient
from png_reader import read_png
from timed_dataserver.app import ServerSettings, create_app
from timed_dataserver.mask_outlines import outline_mask
from timed_dataserver.timed_mask_config import TimedMaskMapping

from scripts import timed_mask_stores
from scripts.make_test_data import HEIGHT, WIDTH, generate_test_data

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
    assert (well["value"], well["n"]) == (0.25, 1)


def _copy_measurements(data_root: Path, root: Path) -> None:
    for name in (f"{PLATE}.zarr", FEATURES, PROFILES, SEGMENTATION):
        shutil.copytree(data_root / name, root / name)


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
