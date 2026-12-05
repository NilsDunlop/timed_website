"""Linked-well site identities and verified Opera stage coordinates."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
import pytest
from fastapi.testclient import TestClient
from served_stores import write_json, write_sharded_timed_field
from timed_dataserver.app import ServerSettings, create_app

if TYPE_CHECKING:
    from conftest import WriteAudit

TOKEN = "test-bearer"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
FRAME = (
    "well_relative: field centre minus well centre, mm; "
    "x toward higher column numbers, y toward higher row letters (as Squid)"
)
STAGE_MM = {
    5: (0.640846, 0.640846),
    1: (0.0, 0.0),
    3: (0.640846, -0.640846),
    2: (-0.640846, -0.640846),
    4: (-0.640846, 0.640846),
}
DIAGRAM_UM = {
    1: (0.0, 0.0),
    2: (-640.846, 640.846),
    3: (640.846, 640.846),
    4: (-640.846, -640.846),
    5: (640.846, -640.846),
}


def _write_plate(plate: Path, sites: tuple[int, ...], layout: str) -> None:
    for site in sites:
        write_sharded_timed_field(
            plate / f"C14_s{site}.zarr",
            np.ones((1, 1, 2, 2), dtype=np.uint16),
            chunks=(1, 1, 2, 2),
            timed={
                "well": "C14",
                "site": site,
                "axes": ["t", "c", "y", "x"],
                "channels_nm": [488522],
                "t_indices": [0],
                "channel_names": ["Alexa 488"],
                "px_size_um": 0.5933762649494021,
                "source": "opera",
            },
        )
    if layout == "missing":
        return
    entries = [{"site": site, "x_mm": x, "y_mm": y} for site, (x, y) in STAGE_MM.items()]
    if layout == "duplicate":
        entries[-1]["site"] = entries[0]["site"]
    write_json(
        plate / "acquisition_config.json",
        {
            "plate_name": plate.stem,
            "source": "opera",
            "stage_xy_frame": "unverified units" if layout == "unknown frame" else FRAME,
            "grid": {"num_fields": len(entries), "fields": entries},
        },
    )


@pytest.mark.parametrize(
    ("stem", "sites", "layout"),
    [
        ("KURA_OVCAR_48h_JUMP_CPDs", (4, 1, 5, 3, 2), "complete"),
        ("KURA_U2OS_48h_JUMP_CPDs", (4, 1, 5, 3), "complete"),
        ("KURA_U2OS_48h_JUMP_CPDs", (3, 1), "missing"),
        ("KURA_U2OS_48h_JUMP_CPDs", (3, 1), "duplicate"),
        ("KURA_U2OS_48h_JUMP_CPDs", (3, 1), "unknown frame"),
    ],
)
def test_linked_opera_well_sites(
    tmp_path: Path, write_audit: WriteAudit, stem: str, sites: tuple[int, ...], layout: str
) -> None:
    data = tmp_path / "data"
    plate = data / f"{stem}.zarr"
    _write_plate(plate, sites, layout)
    write_audit.watch(data)

    settings = ServerSettings(data_roots=(data,), state_dir=tmp_path / "state", environment="local")
    with TestClient(create_app(settings, TOKEN), headers=AUTH) as client:
        link = client.post("/api/datasets", json={"path": str(plate), "name": "Opera preview"})
        assert link.status_code == 201, link.text
        response = client.get(f"/api/datasets/{link.json()['id']}/wells/C14")
        assert response.status_code == 200, response.text

    assert response.json()["well_path"] == "C14"
    fields = response.json()["fields"]
    assert [field["site_number"] for field in fields] == sorted(sites)
    for field in fields:
        site = field["site_number"]
        assert field["path"] == f"C14_s{site}.zarr"
        assert "site_position_fix" not in field
        if layout == "complete":
            assert (field["x_um"], field["y_um"]) == pytest.approx(DIAGRAM_UM[site])
        else:
            assert "x_um" not in field and "y_um" not in field
