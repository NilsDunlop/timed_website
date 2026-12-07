"""Exercise the shared Opera Parquet through the linked-dataset API."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from fastapi.testclient import TestClient
from served_stores import write_json, write_sharded_timed_field
from timed_dataserver.app import ServerSettings, create_app

if TYPE_CHECKING:
    from conftest import WriteAudit

OVCAR = "KURA_OVCAR_48h_JUMP_CPDs"
U2OS = "KURA_U2OS_48h_JUMP_CPDs"
PARQUET_NAME = "timed_moac_plate_metadata.parquet"
TOKEN = "opera-plate-metadata-test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
CHANNEL_NAMES = [
    "Alexa 488",
    "ChromaLIVE 488/650-760",
    "Alexa 568",
    "ChromaLIVE 640-650-760",
    "Brightfield",
]
SCHEMA = pa.schema(
    [
        (name, pa.large_string())
        for name in (
            "plate",
            "plate_id",
            "plate_series",
            "project",
            "plate_barcode",
            "experiment_date",
            "well",
            "well_type",
            "cell_line",
            "cell_modification",
            "passage",
            "dye_program",
            "cmpdname",
            "moa",
            "target",
            "pathway",
            "mechanism_of_action",
            "source_file",
            "imaging_duration",
            "chembl_id",
            "mce_product_name",
            "unrecognized_column",
        )
    ]
    + [
        ("plate_replicate", pa.int64()),
        ("seeding_density_cells_per_well", pa.int64()),
        ("dose_uM", pa.float64()),
        ("target_compound_concentration_uM", pa.float64()),
        ("is_control", pa.bool_()),
        ("surechembl_id", pa.float64()),
        ("dmso_pct", pa.float64()),
        ("therapeutic_flag", pa.bool_()),
        ("withdrawn_flag", pa.bool_()),
    ]
)

OVCAR_C13 = {
    "plate": OVCAR,
    "well": "C13",
    "well_type": "control",
    "cell_line": "OVCAR3",
    "seeding_density_cells_per_well": 1500,
    "cmpdname": "DMSO",
    "dose_uM": 0.0,
    "target_compound_concentration_uM": 0.0,
    "is_control": True,
}
U2OS_C13 = {
    "plate": U2OS,
    "well": "C13",
    "well_type": "compound",
    "cell_line": "U2OS",
    "seeding_density_cells_per_well": 1200,
    "cmpdname": "Aloxistatin",
    "dose_uM": 0.083333,
    "is_control": False,
}

type OperaSetup = tuple[TestClient, Path, dict[str, str]]


@pytest.fixture
def opera_setup(
    tmp_path: Path, write_audit: WriteAudit, request: pytest.FixtureRequest
) -> Iterator[OperaSetup]:
    data = tmp_path / "data"
    metadata = tmp_path / "metadata"
    metadata.mkdir()
    configs = getattr(request, "param", {})
    sites = {
        OVCAR: [("C13", 1), ("C13", 3), ("C14", 1), ("C15", 1)],
        U2OS: [("C14", 2), ("C14", 4), ("C16", 1)],
    }
    pixels = np.arange(1, 21, dtype=np.uint16).reshape(1, 5, 2, 2)
    for plate, fields in sites.items():
        for well, site in fields:
            write_sharded_timed_field(
                data / f"{plate}.zarr" / f"{well}_s{site}.zarr",
                pixels,
                chunks=(1, 1, 2, 2),
                timed={
                    "well": well,
                    "site": site,
                    "axes": ["t", "c", "y", "x"],
                    "channels_nm": [488522, 488706, 561599, 640706, 740000],
                    "t_indices": [0],
                    "channel_names": CHANNEL_NAMES,
                    "px_size_um": 0.5933762649494021,
                    "source": "opera",
                },
            )
        write_json(
            data / f"{plate}.zarr" / "acquisition_config.json",
            {"wellplate_type": {"Num_wells_x": 24, "Num_wells_y": 16}, **configs.get(plate, {})},
        )
    write_audit.watch(data)

    settings = ServerSettings(
        data_roots=(data,),
        state_dir=tmp_path / "state",
        environment="local",
        metadata_root=metadata,
    )
    with TestClient(create_app(settings, TOKEN), headers=AUTH) as client:
        urls = {}
        for plate in sites:
            # A misleading display label must never control the join key.
            name = f"{U2OS}.zarr" if plate == OVCAR else "Second plate for review"
            response = client.post(
                "/api/datasets", json={"path": str(data / f"{plate}.zarr"), "name": name}
            )
            assert response.status_code == 201, response.text
            assert response.json()["name"] == name
            urls[plate] = f"/api/datasets/{response.json()['id']}"
        yield client, metadata / PARQUET_NAME, urls


def _write_annotations(path: Path, *rows: dict[str, Any]) -> None:
    table = pa.Table.from_pylist(
        [{"plate_barcode": "NONE", "project": "Synthetic Opera", **row} for row in rows],
        schema=SCHEMA,
    )
    pq.write_table(table, path)


def _get(client: TestClient, url: str) -> dict[str, Any]:
    response = client.get(url)
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize(
    "opera_setup",
    [
        {
            OVCAR: {
                "source": "opera",
                "plate_name": OVCAR,
                "wellplate_type": {
                    "Model_name": "OVCAR fixture model",
                    "Num_wells_x": 24,
                    "Num_wells_y": 16,
                    "BottomSafePosZ_mm": 0.21,
                    "BottomThickness_mm": 0.19,
                },
                "stage_xy_frame": (
                    "well_relative: field centre minus well centre, mm; "
                    "x toward higher column numbers, y toward higher row letters"
                ),
                "grid": {
                    "num_fields": 5,
                    "num_t": 48,
                    "interval_s_median": 3600.2,
                    "fields": [
                        {"site": site, "x_mm": x, "y_mm": y}
                        for site, (x, y) in enumerate(
                            [(0, 0), (-0.5, -0.75), (0.5, -0.75), (-0.5, 0.75), (0.5, 0.75)], 1
                        )
                    ],
                },
                "autofocus": "not recorded",
                "channels": [{"name": name, "active": False} for name in CHANNEL_NAMES],
            },
            U2OS: {
                "source": "opera",
                "plate_name": U2OS,
                "autofocus_enabled": False,
                "wellplate_type": {"Model_name": "U2OS fixture model", "Offset_bottom_mm": 0},
                "grid": {"num_t": "unknown", "interval_s_median": 120.5},
            },
        },
    ],
    indirect=True,
)
def test_linked_opera_acquisition_uses_the_physical_store_and_keeps_partial_facts(
    opera_setup: OperaSetup,
) -> None:
    client, parquet, urls = opera_setup
    result = _get(client, f"{urls[OVCAR]}/metadata")
    assert result["available"] is True
    assert result["wells"] == []
    assert result["plate"]["plate_id"] == "OVCAR_48h_JUMP_CPDs"
    acquisition = result["plate"]["acquisition"]
    assert acquisition["plate_model"] == "OVCAR fixture model"
    assert acquisition["timepoint_count"] == 48
    assert acquisition["interval_minutes"] == pytest.approx(3600.2 / 60)
    assert acquisition["sites_per_well"] == 5
    assert acquisition["site_center_to_corner_mm"] == {"x_mm": 0.5, "y_mm": 0.75}
    assert acquisition["channels"] == [{"name": name} for name in CHANNEL_NAMES]
    assert acquisition["autofocus_enabled"] is None
    assert acquisition["plate_bottom_offset_mm"] is None

    _write_annotations(parquet, OVCAR_C13, {**U2OS_C13, "plate_id": "OVCAR_48h_JUMP_CPDs"})
    annotated = _get(client, f"{urls[OVCAR]}/metadata")
    assert annotated["plate"]["plate_id"] == "OVCAR_48h_JUMP_CPDs"
    assert annotated["plate"]["acquisition"] == acquisition
    result = _get(client, f"{urls[U2OS]}/metadata")
    assert result["wells"][0]["has_images"] is False
    assert result["plate"]["plate_id"] == "U2OS_48h_JUMP_CPDs"
    partial = result["plate"]["acquisition"]
    assert partial["plate_model"] == "U2OS fixture model"
    assert partial["autofocus_enabled"] is False
    assert partial["plate_bottom_offset_mm"] == 0
    assert partial["timepoint_count"] is None
    assert partial["interval_minutes"] == pytest.approx(120.5 / 60)
    assert partial["sites_per_well"] is None
    assert "site_center_to_corner_mm" not in partial


def test_opera_metadata_joins_plate_and_well_addresses_and_reports_coverage(
    opera_setup: OperaSetup,
) -> None:
    client, parquet, urls = opera_setup
    _write_annotations(
        parquet,
        {**OVCAR_C13, "well": " c013 "},
        U2OS_C13,
        {
            "plate": OVCAR,
            "well": "C14",
            "well_type": "other",
            "cell_line": "Kuramochi",
            "seeding_density_cells_per_well": 2000,
            "cmpdname": "Nocodazole",
            "dose_uM": 0.083333,
            "target_compound_concentration_uM": 0.0833333,
            "is_control": False,
            "moa": "TUB",
            "target": "Tubulin",
            "pathway": "Microtubules",
            "mechanism_of_action": "Polymerization inhibitor",
        },
        {**U2OS_C13, "well": "C14", "cmpdname": "Dexamethasone"},
        {
            **U2OS_C13,
            "well": "C16",
            "cmpdname": None,
            "dose_uM": None,
            "target_compound_concentration_uM": 0.125,
            "is_control": None,
            "mechanism_of_action": "Mechanism without an MoA class",
        },
        {**OVCAR_C13, "plate": f"{OVCAR}_archive", "cmpdname": "Different exact plate"},
    )

    ovcar_metadata = _get(client, f"{urls[OVCAR]}/metadata")
    u2os_metadata = _get(client, f"{urls[U2OS]}/metadata")
    assert ovcar_metadata["available"] is u2os_metadata["available"] is True
    assert ovcar_metadata["plate"]["plate_barcode"] == "NONE"
    assert u2os_metadata["plate"]["plate_barcode"] == "NONE"
    assert ovcar_metadata["plate"]["project"] == "Synthetic Opera"
    assert ovcar_metadata["plate"]["cell_line"] is None
    assert ovcar_metadata["plate"]["seeding_density_cells_per_well"] is None
    assert u2os_metadata["plate"]["cell_line"] == "U2OS"
    assert u2os_metadata["plate"]["seeding_density_cells_per_well"] == 1200

    ovcar = {well["well"]: well for well in ovcar_metadata["wells"]}
    u2os = {well["well"]: well for well in u2os_metadata["wells"]}
    assert {well: item["has_images"] for well, item in ovcar.items()} == {"C13": True, "C14": True}
    assert {well: item["has_images"] for well, item in u2os.items()} == {
        "C13": False,
        "C14": True,
        "C16": True,
    }
    assert ovcar["C13"]["cell_line"] == "OVCAR3"
    assert ovcar["C13"]["compound"] == "DMSO"
    assert ovcar["C13"]["dose_um"] == 0.0
    assert ovcar["C13"]["is_control"] is True
    assert ovcar["C13"]["seeding_density_cells_per_well"] == 1500
    assert "details" not in ovcar["C13"]

    treatment = ovcar["C14"]
    assert treatment["cell_line"] == "Kuramochi"
    assert treatment["dose_um"] == 0.083333
    assert treatment["is_control"] is False
    assert treatment["seeding_density_cells_per_well"] == 2000
    assert {"label": "Source concentration (µM)", "value": "0.0833333"} in treatment["details"]
    assert treatment["annotations"]["target_compound_concentration_uM"] == 0.0833333
    assert treatment["moa"] == "TUB"
    assert treatment["target"] == "Tubulin"
    assert treatment["pathway"] == "Microtubules"
    assert treatment["mechanism_of_action"] == "Polymerization inhibitor"

    assert u2os["C13"]["cell_line"] == "U2OS"
    assert u2os["C13"]["compound"] == "Aloxistatin"
    assert u2os["C13"]["dose_um"] == 0.083333
    assert u2os["C13"]["is_control"] is False
    assert u2os["C14"]["compound"] == "Dexamethasone"
    assert u2os["C16"]["compound"] is None
    assert u2os["C16"]["dose_um"] is None
    assert u2os["C16"]["is_control"] is None
    assert u2os["C16"]["moa"] is None
    assert u2os["C16"]["mechanism_of_action"] == "Mechanism without an MoA class"

    ovcar_summary = _get(client, f"{urls[OVCAR]}/summary")
    u2os_summary = _get(client, f"{urls[U2OS]}/summary")
    assert {well["path"] for well in ovcar_summary["wells"]} - ovcar.keys() == {"C15"}
    assert u2os.keys() - {well["path"] for well in u2os_summary["wells"]} == {"C13"}
    assert ovcar_summary["first_image"]["path"] == "C13_s1.zarr"
    assert u2os_summary["first_image"]["path"] == "C14_s2.zarr"

    for plate, well, paths in (
        (OVCAR, "C13", ["C13_s1.zarr", "C13_s3.zarr"]),
        (OVCAR, "C15", ["C15_s1.zarr"]),
        (U2OS, "C14", ["C14_s2.zarr", "C14_s4.zarr"]),
    ):
        fields = _get(client, f"{urls[plate]}/wells/{well}")
        assert [field["path"] for field in fields["fields"]] == paths
    assert client.get(f"{urls[U2OS]}/wells/C13").status_code == 404


def test_opera_metadata_preserves_typed_secondary_values(opera_setup: OperaSetup) -> None:
    client, parquet, urls = opera_setup
    _write_annotations(
        parquet,
        {
            **OVCAR_C13,
            "source_file": r"C:\private\OVCAR.csv",
            "imaging_duration": "48 hours",
            "dmso_pct": 0.0,
            "surechembl_id": 483320.0,
            "chembl_id": "CHEMBL63440",
            "therapeutic_flag": False,
            "withdrawn_flag": False,
            "mce_product_name": "  ",
            "unrecognized_column": "Never exposed",
        },
        {
            **OVCAR_C13,
            "well": "C14",
            "source_file": "/other/private/OVCAR.csv",
            "imaging_duration": "48 hours",
            "dmso_pct": 0.03333,
            "therapeutic_flag": False,
        },
        {**U2OS_C13, "source_file": "U2OS.csv", "chembl_id": "OTHER_PLATE_ONLY"},
    )

    metadata = _get(client, f"{urls[OVCAR]}/metadata")
    fields = {field["key"]: field for field in metadata["annotation_fields"]}
    wells = {well["well"]: well["annotations"] for well in metadata["wells"]}
    assert fields["source_file"]["common_value"] == "OVCAR.csv"
    assert fields["therapeutic_flag"]["common_value"] is False
    assert fields["imaging_duration"] == {
        "key": "imaging_duration",
        "label": "Imaging duration",
        "kind": "number",
        "unit": "h",
        "common_value": 48,
    }
    assert fields["withdrawn_flag"]["kind"] == "boolean"
    assert fields["dmso_pct"]["unit"] == "%"
    assert fields["surechembl_id"]["kind"] == "text"
    assert "mce_product_name" not in fields
    assert "unrecognized_column" not in fields
    assert wells == {
        "C13": {
            "dmso_pct": 0.0,
            "surechembl_id": "483320",
            "chembl_id": "CHEMBL63440",
            "withdrawn_flag": False,
        },
        "C14": {"dmso_pct": 0.03333},
    }
    assert wells["C13"]["withdrawn_flag"] is False
    assert isinstance(wells["C13"]["dmso_pct"], (int, float))


@pytest.mark.parametrize("well", ["C13", " c013 "])
def test_duplicate_opera_annotations_name_the_key_and_leave_images_available(
    opera_setup: OperaSetup, well: str
) -> None:
    client, parquet, urls = opera_setup
    _write_annotations(
        parquet, OVCAR_C13, U2OS_C13, {**OVCAR_C13, "well": well, "cmpdname": "Duplicate"}
    )

    response = client.get(f"{urls[OVCAR]}/metadata")
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert "duplicate" in detail.casefold()
    assert OVCAR in detail
    assert "C13" in detail
    assert PARQUET_NAME in detail
    assert str(parquet.parent) not in detail
    assert _get(client, f"{urls[U2OS]}/metadata")["wells"][0]["compound"] == "Aloxistatin"
    assert _get(client, f"{urls[OVCAR]}/summary")["first_image"]["path"] == "C13_s1.zarr"
    assert _get(client, f"{urls[OVCAR]}/wells/C13")["fields"][0]["path"] == "C13_s1.zarr"


def test_out_of_layout_opera_annotations_leave_the_physical_plate_and_images_available(
    opera_setup: OperaSetup,
) -> None:
    client, parquet, urls = opera_setup
    _write_annotations(parquet, {**OVCAR_C13, "well": "Q01"}, U2OS_C13)

    response = client.get(f"{urls[OVCAR]}/metadata")
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert OVCAR in detail
    assert "'Q01' outside the declared 16 × 24 plate layout" in detail
    assert _get(client, f"{urls[U2OS]}/metadata")["wells"][0]["compound"] == "Aloxistatin"
    summary = _get(client, f"{urls[OVCAR]}/summary")
    assert summary["physical_layout"] is True
    assert summary["rows"] == list("ABCDEFGHIJKLMNOP")
    assert summary["columns"] == [str(number) for number in range(1, 25)]
    assert summary["first_image"]["path"] == "C13_s1.zarr"
    field = _get(client, f"{urls[OVCAR]}/wells/C13")["fields"][0]["path"]
    dataset_id = urls[OVCAR].rsplit("/", 1)[-1]
    assert _get(client, f"/zarr/{dataset_id}/{field}/zarr.json")["node_type"] == "group"


@pytest.mark.parametrize(
    "opera_setup",
    [{OVCAR: {"wellplate_type": {"Num_wells_y": 16, "Num_wells_x": 12}}}],
    indirect=True,
)
def test_opera_annotation_validation_uses_declared_extent_despite_outlying_images(
    opera_setup: OperaSetup,
) -> None:
    client, parquet, urls = opera_setup
    _write_annotations(parquet, {**OVCAR_C13, "well": "B13"})

    response = client.get(f"{urls[OVCAR]}/metadata")
    assert response.status_code == 422, response.text
    assert "'B13' outside the declared 16 × 12 plate layout" in response.json()["detail"]
    summary = _get(client, f"{urls[OVCAR]}/summary")
    assert "physical_layout" not in summary
    assert summary["columns"] == ["13", "14", "15"]
    assert _get(client, f"{urls[OVCAR]}/wells/C13")["fields"][0]["path"] == "C13_s1.zarr"


def test_opera_metadata_refreshes_when_added_and_replaced(opera_setup: OperaSetup) -> None:
    client, parquet, urls = opera_setup
    url = f"{urls[OVCAR]}/metadata"
    missing = _get(client, url)
    assert missing["available"] is False
    assert missing["wells"] == []
    assert _get(client, f"{urls[OVCAR]}/summary")["first_image"]["path"] == "C13_s1.zarr"
    assert _get(client, f"{urls[OVCAR]}/wells/C13")["fields"][0]["path"] == "C13_s1.zarr"

    _write_annotations(parquet, OVCAR_C13)
    added = _get(client, url)
    assert added["available"] is True
    assert added["wells"][0]["compound"] == "DMSO"

    replacement = parquet.with_name("replacement.parquet")
    _write_annotations(replacement, {**OVCAR_C13, "cmpdname": "Revised annotation"})
    replacement.replace(parquet)
    revised = _get(client, url)
    assert revised["available"] is True
    assert revised["wells"][0]["compound"] == "Revised annotation"
