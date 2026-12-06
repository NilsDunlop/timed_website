"""Physical TIMED plate axes stay independent of the image inventory."""

from __future__ import annotations

from string import ascii_uppercase
from typing import TYPE_CHECKING

import numpy as np
import pytest
from fastapi.testclient import TestClient
from served_stores import write_json, write_sharded_timed_field
from timed_dataserver.app import ServerSettings, create_app

if TYPE_CHECKING:
    from pathlib import Path

TOKEN = "test-bearer"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


def _write_field(plate: Path, well: str) -> None:
    write_sharded_timed_field(
        plate / f"{well}_s2.zarr",
        np.ones((1, 1, 2, 2), dtype=np.uint16),
        chunks=(1, 1, 2, 2),
        timed={
            "well": well,
            "site": 2,
            "axes": ["t", "c", "y", "x"],
            "channels_nm": [488],
            "t_indices": [0],
        },
    )


@pytest.mark.parametrize(
    ("config", "settings", "dimensions"),
    [
        pytest.param(
            {"wellplate_type": {"Num_wells_y": 16, "Num_wells_x": 24}},
            {},
            (16, 24),
            id="explicit-384",
        ),
        pytest.param(
            {"wellplate_type": {"Num_wells_y": 8, "Num_wells_x": 12}},
            {"wellplate_model": "PhenoPlate 384-well"},
            (8, 12),
            id="explicit-96-over-model",
        ),
        pytest.param(
            {"wellplate_type": {"Num_wells_y": 32, "Num_wells_x": 48}},
            {},
            (32, 48),
            id="explicit-1536",
        ),
        pytest.param({}, {"wellplate_model": "PhenoPlate 384-well"}, (16, 24), id="known-model"),
        pytest.param({}, {}, None, id="unknown"),
        pytest.param({}, {"wellplate_model": "unknown 384-well"}, None, id="unknown-model"),
        pytest.param(
            {"grid": {"Num_wells_y": 16, "Num_wells_x": 24}},
            {},
            None,
            id="grid-is-not-a-plate-format",
        ),
        pytest.param(
            {
                "plate_name": "another-plate",
                "wellplate_type": {"Num_wells_y": 16, "Num_wells_x": 24},
            },
            {},
            None,
            id="mismatched-plate-name",
        ),
        pytest.param(
            {"wellplate_type": {"Num_wells_y": 2, "Num_wells_x": 2}},
            {},
            None,
            id="outside-declared-extent",
        ),
    ],
)
def test_linked_timed_plate_layout(
    tmp_path: Path,
    config: dict[str, object],
    settings: dict[str, object],
    dimensions: tuple[int, int] | None,
) -> None:
    data = tmp_path / "data"
    plate = data / "PB100140_P2.1.zarr"
    _write_field(plate, "C06")
    if config:
        write_json(plate / "acquisition_config.json", {"plate_name": plate.stem, **config})
    if settings:
        write_json(plate / "acquisition_settings.json", {"plate_name": plate.stem, **settings})

    server = ServerSettings(data_roots=(data,), state_dir=tmp_path / "state", environment="local")
    with TestClient(create_app(server, TOKEN), headers=AUTH) as client:
        link = client.post("/api/datasets", json={"path": str(plate), "name": "Plate preview"})
        assert link.status_code == 201, link.text
        dataset = f"/api/datasets/{link.json()['id']}"
        response = client.get(f"{dataset}/summary")
        assert response.status_code == 200, response.text
        summary = response.json()
        assert summary["wells"] == [{"path": "C06", "row": "C", "column": "6"}]

        if dimensions is None:
            assert "physical_layout" not in summary
            assert summary["rows"] == ["C"]
            assert summary["columns"] == ["6"]
            return

        rows, columns = dimensions
        expected_rows = list(ascii_uppercase[:rows])
        if rows > 26:
            expected_rows.extend(f"A{suffix}" for suffix in ascii_uppercase[: rows - 26])
        assert summary["physical_layout"] is True
        assert summary["rows"] == expected_rows
        assert summary["columns"] == [str(number) for number in range(1, columns + 1)]

        _write_field(plate, "D07")
        refreshed = client.get(f"{dataset}/summary")
        assert refreshed.status_code == 200, refreshed.text
        after = refreshed.json()
        assert after["rows"] == summary["rows"]
        assert after["columns"] == summary["columns"]
        assert after["wells"] == [*summary["wells"], {"path": "D07", "row": "D", "column": "7"}]
        fields = client.get(f"{dataset}/wells/D07")
        assert fields.status_code == 200, fields.text
        assert fields.json()["fields"][0]["path"] == "D07_s2.zarr"
