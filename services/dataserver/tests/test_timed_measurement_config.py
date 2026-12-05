"""Private configuration and confinement of the two TIMED measurement roots."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from served_stores import write_native_plate
from timed_dataserver.app import ServerSettings, create_app
from timed_dataserver.cli import main
from timed_dataserver.paths import RootGuard
from timed_dataserver.timed_measurement_config import resolve_timed_measurement_mappings

TOKEN = "measurement-config-test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.mark.parametrize("option", ["--timed-features", "--timed-profiles"])
def test_cli_rejects_malformed_measurement_mapping(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], option: str
) -> None:
    arguments = [
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--data-root",
        str(tmp_path),
        "--connection-file",
        str(tmp_path / "connection.json"),
        "--environment",
        "local",
    ]
    with pytest.raises(SystemExit) as stopped:
        main([*arguments, option, "relative=folder"])
    assert stopped.value.code == 2
    assert f"{option} paths must be absolute" in capsys.readouterr().err


def test_resolved_measurement_roots_allow_missing_optional_exports(tmp_path: Path) -> None:
    collection = tmp_path / "images"
    collection.mkdir()
    missing = tmp_path / "not-copied" / "v1"
    guard = RootGuard([collection])
    assert resolve_timed_measurement_mappings({collection: missing}, guard) == {
        collection.resolve(): missing.resolve()
    }
    with pytest.raises(ValueError, match="cannot contain a data root"):
        resolve_timed_measurement_mappings({collection: tmp_path}, guard)
    with pytest.raises(ValueError, match="Invalid TIMED measurement collection"):
        resolve_timed_measurement_mappings({tmp_path: missing}, guard)


def test_measurement_folders_cannot_be_browsed_linked_or_served(tmp_path: Path) -> None:
    root = tmp_path / "data"
    store = write_native_plate(root / "store.zarr")
    features = root / "hidden-features"
    profiles = store / "hidden-profiles"
    features.mkdir()
    profiles.mkdir()
    (profiles / "median.parquet").write_bytes(b"private data")
    settings = ServerSettings(
        data_roots=(root,),
        state_dir=tmp_path / "state",
        environment="local",
        timed_features={root: features},
        timed_profiles={root: profiles},
    )
    with TestClient(create_app(settings, TOKEN)) as client:
        entries = client.get("/api/fs/list", params={"path": str(root)}, headers=AUTH).json()
        assert [entry["name"] for entry in entries["entries"]] == [store.name]
        for folder in (features, profiles):
            relative = folder.relative_to(root).as_posix()
            for path in (str(folder), relative):
                listed = client.get("/api/fs/list", params={"path": path}, headers=AUTH)
                linked = client.post("/api/datasets", json={"path": path}, headers=AUTH)
                assert listed.status_code == 403
                assert linked.status_code == 403
                assert folder.name not in listed.text + linked.text
        linked_store = client.post("/api/datasets", json={"path": str(store)}, headers=AUTH)
        assert linked_store.status_code == 201
        dataset_id = linked_store.json()["id"]
        assert client.get(f"/zarr/{dataset_id}/.zattrs", headers=AUTH).status_code == 200
        for name in ("median.parquet", "missing.parquet"):
            response = client.get(f"/zarr/{dataset_id}/hidden-profiles/{name}", headers=AUTH)
            assert response.status_code == 403
            assert response.json() == {"detail": "Configured measurement folders are not served"}
