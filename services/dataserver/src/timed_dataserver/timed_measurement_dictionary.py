"""Verified CellProfiler v1 features and the reviewed Intensity presentation."""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

_METADATA = json.loads(
    Path(__file__).with_name("timed_measurement_v1.json").read_text(encoding="utf-8")
)
DECLARATION_DIGEST: str = _METADATA["identity"]["declaration_digest"]


def declaration_digest(declaration: object) -> str:
    """Use the v1 producer's canonical JSON encoding for declaration identities."""
    return hashlib.sha256(json.dumps(declaration, sort_keys=True).encode()).hexdigest()


type PickTarget = Literal["cell", "nucleus"]
type ValueFormat = Literal["scaled", "integrated", "distance", "number"]
type Parameter = int | float | str


@dataclass(frozen=True, slots=True)
class FeatureDescriptor:
    id: str
    family: str
    subgroup: str
    label: str
    compartment: str
    signal: str
    statistic: str
    unit: str
    definition: str
    join_target: PickTarget | None
    outline: PickTarget | None
    format: ValueFormat
    parameters: dict[str, Parameter]

    def accepts(self, value: object) -> bool:
        if type(value) not in (float, int):
            return False
        try:
            if not math.isfinite(value):
                return False
        except OverflowError:
            return False
        if self.format == "scaled":
            return 0 <= value <= 1
        if self.format in ("integrated", "distance"):
            return value >= 0
        # Families that have not yet had their display semantics reviewed can
        # have signed or fractional well medians, even for count statistics.
        return True


_COMPARTMENTS: dict[str, tuple[str, PickTarget, str]] = {
    "Cell": ("Whole cell", "cell", "Production cell mask"),
    "Nuc": ("Primary nucleus", "nucleus", "Full classical primary nucleus mask"),
    "Cyto": ("Cytoplasm", "cell", "Cell mask minus every classical nucleus"),
    "Golgi": (
        "Golgi foreground",
        "cell",
        "405 nm foreground above the whole-field Otsu threshold within the cell",
    ),
}

_WAVELENGTH_NM = {"Actin": 505, "DNA": 625, "Golgi": 405}

# In table order: Level, Spread, Total signal, Edge, Spatial.
_INTENSITY_STATS: dict[str, tuple[str, str, ValueFormat]] = {
    "Mean": ("Mean intensity", "Level", "scaled"),
    "Median": ("Median intensity", "Level", "scaled"),
    "Min": ("Minimum intensity", "Level", "scaled"),
    "Max": ("Maximum intensity", "Level", "scaled"),
    "LowerQuartile": ("25th percentile intensity", "Level", "scaled"),
    "UpperQuartile": ("75th percentile intensity", "Level", "scaled"),
    "P90": ("90th percentile intensity", "Level", "scaled"),
    "Std": ("Intensity standard deviation", "Spread", "scaled"),
    "MAD": ("Median absolute deviation of intensity", "Spread", "scaled"),
    "Integrated": ("Integrated intensity", "Total signal", "integrated"),
    "MeanEdge": ("Mean edge intensity", "Edge", "scaled"),
    "MinEdge": ("Minimum edge intensity", "Edge", "scaled"),
    "MaxEdge": ("Maximum edge intensity", "Edge", "scaled"),
    "StdEdge": ("Edge intensity standard deviation", "Edge", "scaled"),
    "IntegratedEdge": ("Integrated edge intensity", "Edge", "integrated"),
    "MassDisplacement": ("Intensity centroid offset", "Spatial", "distance"),
}

_INTENSITY_UNITS = {
    "scaled": "scaled intensity",
    "integrated": "scaled intensity × px²",
    "distance": "px",
}


def _describe(feature: str, declared_unit: str, definition: str) -> FeatureDescriptor:
    region, family, statistic, *suffix = feature.split("_")
    compartment, target, mask = _COMPARTMENTS[region]
    signal = suffix[0] if suffix else ""
    if family != "Intensity":
        return FeatureDescriptor(
            feature,
            family,
            "",
            statistic,
            compartment,
            signal,
            statistic,
            declared_unit,
            definition,
            None,
            None,
            "number",
            {},
        )

    label, subgroup, format = _INTENSITY_STATS[statistic]
    settings = _METADATA["parameters"]
    parameters: dict[str, Parameter] = {
        "pixels": settings["pixels"][signal],
        "divisor": int(settings["divisors"][signal]),
        "wavelength_nm": _WAVELENGTH_NM[signal],
        "mask": mask,
    }
    if statistic == "P90":
        parameters["quantile_fraction"] = settings["quantile_fraction"]
    if region == "Golgi":
        parameters["otsu_bins"] = settings["otsu_bins"]
    return FeatureDescriptor(
        feature,
        family,
        subgroup,
        label,
        compartment,
        signal,
        statistic,
        _INTENSITY_UNITS[format],
        definition,
        target,
        target,
        format,
        parameters,
    )


FEATURES_BY_ID = {row[0]: _describe(*row) for row in _METADATA["columns"]}

_FIRST_MEANS = ("Nuc_Intensity_Mean_DNA", "Cell_Intensity_Mean_Actin")
_INTENSITY_ORDER = (
    f"{region}_Intensity_{statistic}_{signal}"
    for statistic in _INTENSITY_STATS
    for region in _COMPARTMENTS
    for signal in _WAVELENGTH_NM
)
INTENSITY_FEATURES = (
    *(FEATURES_BY_ID[name] for name in _FIRST_MEANS),
    *(FEATURES_BY_ID[name] for name in _INTENSITY_ORDER if name not in _FIRST_MEANS),
)
