"""Tiny Zarr plates for the comparison tray's site-selection browser tests."""

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import zarr
from zarr.codecs import BloscCodec

SITE_FIXTURE_DIRECTORY = "site-fixtures"
OPERA_CHANNEL_CODES = [488522, 488706, 561599, 640706, 740000]
OPERA_CHANNEL_NAMES = [
    "Alexa 488",
    "ChromaLIVE 488/650-760",
    "Alexa 568",
    "ChromaLIVE 640-650-760",
    "Brightfield",
]
OPERA_GRID = [
    {"site": 1, "x_mm": 0, "y_mm": 0},
    {"site": 2, "x_mm": -0.640846, "y_mm": -0.640846},
    {"site": 3, "x_mm": 0.640846, "y_mm": -0.640846},
    {"site": 4, "x_mm": -0.640846, "y_mm": 0.640846},
    {"site": 5, "x_mm": 0.640846, "y_mm": 0.640846},
]
AXES = ["t", "c", "y", "x"]
CHUNKS = (1, 1, 32, 32)


def _write_opera_plate(
    path: Path, wells: dict[str, tuple[int, ...]], pixels: np.ndarray, harmony_ids: list[int]
) -> None:
    path.mkdir()
    config = {
        "source": "opera",
        "plate_name": path.stem,
        "wellplate_type": {"Num_wells_y": 16, "Num_wells_x": 24},
        "stage_xy_frame": (
            "well_relative: field centre minus well centre, mm; "
            "x toward higher column numbers, y toward higher row letters (as Squid); "
            "stage_x = Harmony PositionX * 1000, stage_y = -Harmony PositionY * 1000 "
            "(Harmony +Y points to row A). No absolute stage XY is recorded by Harmony."
        ),
        "grid": {"num_fields": len(OPERA_GRID), "fields": OPERA_GRID},
    }
    (path / "acquisition_config.json").write_text(json.dumps(config), encoding="utf-8")
    for well, sites in wells.items():
        for site in sites:
            array = zarr.create_array(
                path / f"{well}_s{site}.zarr",
                shape=pixels.shape,
                dtype=pixels.dtype,
                chunks=CHUNKS,
                shards=pixels.shape,
                compressors=[BloscCodec(cname="zstd", clevel=5, shuffle="shuffle")],
                attributes={
                    "timed": {
                        "well": well,
                        "site": site,
                        "axes": AXES,
                        "t_indices": [0, 1],
                        "source": "opera",
                        "channels_nm": OPERA_CHANNEL_CODES,
                        "channel_names": OPERA_CHANNEL_NAMES,
                        "harmony_channel_ids": harmony_ids,
                        "px_size_um": 0.5933762649494021,
                    }
                },
            )
            array[:] = pixels + 100 * site


def _opera_pixels() -> np.ndarray:
    # Each stored plane has a different dim, cell-sized structure against its local background.
    centres = ((16, 16), (48, 16), (32, 32), (16, 48), (48, 48))
    y, x = np.indices((64, 64))
    pixels = np.empty((2, len(centres), 64, 64), dtype=np.uint16)
    for channel, (cx, cy) in enumerate(centres):
        background = 180 + 30 * channel
        for frame in range(2):
            cell = (x - cx - 2 * frame) ** 2 + (y - cy) ** 2 <= 8**2
            pixels[frame, channel] = background + 5 * frame + cell * (270 + 15 * channel)
    return pixels


def _write_native_plate(path: Path, pixels: np.ndarray) -> None:
    plate = zarr.create_group(
        path,
        zarr_format=3,
        attributes={
            "ome": {
                "version": "0.5",
                "plate": {
                    "name": "Native site fixture",
                    "rows": [{"name": "A"}],
                    "columns": [{"name": "1"}],
                    "wells": [{"path": "A/1", "rowIndex": 0, "columnIndex": 0}],
                    "acquisitions": [{"id": 7, "name": "hourly"}],
                },
            }
        },
    )
    well = plate.create_group(
        "A/1",
        attributes={
            "ome": {
                "version": "0.5",
                "well": {"images": [{"path": site, "acquisition": 7} for site in ("0", "2")]},
            }
        },
    )
    for site in ("0", "2"):
        image = well.create_group(
            site,
            attributes={
                "ome": {
                    "version": "0.5",
                    "multiscales": [
                        {
                            "name": f"Native site {site}",
                            "axes": [
                                {"name": axis, "type": axis_type}
                                for axis, axis_type in zip(
                                    AXES, ("time", "channel", "space", "space"), strict=True
                                )
                            ],
                            "datasets": [
                                {
                                    "path": "s0",
                                    "coordinateTransformations": [
                                        {"type": "scale", "scale": [1, 1, 0.3, 0.3]}
                                    ],
                                }
                            ],
                        }
                    ],
                    "omero": {"channels": [{"label": "405 nm"}]},
                }
            },
        )
        image.create_array("s0", data=pixels[:, :1], chunks=CHUNKS, dimension_names=AXES)


def write_fixture_site_stores(root: Path, metadata: Path) -> None:
    """Write Opera fixtures with sparse sites and wells with differing coverage."""
    root.mkdir()
    opera_pixels = _opera_pixels()
    native_pixels = np.arange(2 * 5 * 64 * 64, dtype=np.uint16).reshape(2, 5, 64, 64) % 4096
    ovcar = "KURA_OVCAR_48h_JUMP_CPDs"
    u2os = "KURA_U2OS_48h_JUMP_CPDs"
    all_sites = (1, 2, 3, 4, 5)
    _write_opera_plate(
        root / f"{ovcar}.zarr", {"C13": all_sites, "C14": all_sites}, opera_pixels, [4, 2, 3, 5, 1]
    )
    _write_opera_plate(
        root / f"{u2os}.zarr",
        {"C14": all_sites, "C15": (1, 3, 4, 5), "C16": (1, 2)},
        opera_pixels,
        [3, 5, 2, 4, 1],
    )
    _write_native_plate(root / "native-sites.zarr", native_pixels)
    pq.write_table(
        pa.table(
            {
                "plate": [ovcar, ovcar, u2os, u2os, u2os, u2os],
                "well": ["C13", "C14", "B18", "C13", "C14", "C15"],
                "plate_barcode": ["NONE"] * 6,
                "cell_line": ["OVCAR3", "Kuramochi", "Kuramochi", "U2OS", "U2OS", "U2OS"],
                "cmpdname": ["DMSO", "Aloxistatin", None, "Aloxistatin", "Dexamethasone", "DMSO"],
                "is_control": [True, False, None, False, False, True],
                "dose_uM": [0.0, 0.083333, 0.0, 0.083333, 0.083333, 0.0],
                "target_compound_concentration_uM": [0.0, 0.0833333, None, None, None, 0.0],
                "seeding_density_cells_per_well": [500, 1000, 1400, 400, 400, 400],
                "withdrawn_flag": [None, False, None, False, True, None],
                "moa": [None, None, None, None, None, "TUB"],
                "mechanism_of_action": [
                    None, None, None, None, "Glucocorticoid receptor agonist", None
                ],
                "chembl_id": [None, "CHEMBL63440", None, "CHEMBL63440", "CHEMBL1", None],
                "lot_number": pa.array([None] * 6, type=pa.string()),
            }
        ),
        metadata / "timed_moac_plate_metadata.parquet",
    )
