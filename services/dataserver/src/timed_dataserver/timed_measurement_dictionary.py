"""Verified CellProfiler v1 features and their reviewed presentation."""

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
type ValueFormat = Literal[
    "scaled",
    "integrated",
    "distance",
    "number",
    "area",
    "ratio",
    "count",
    "px^3",
    "px^4",
    "px^5",
    "px^6",
    "px^7",
]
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
        # Moments, tensor cross terms and Euler numbers may be signed, and a
        # well median can be fractional even for count or pixel-area statistics.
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

_AREA_SHAPE_FORMATS: dict[str, ValueFormat] = {
    "px²": "area",
    "px": "distance",
    "dimensionless": "number",
    "ratio": "ratio",
    "count": "count",
    "px^3": "px^3",
    "px^4": "px^4",
    "px^5": "px^5",
    "px^6": "px^6",
    "px^7": "px^7",
}
_AREA_SHAPE_STATS = {
    "Area": ("Size", "Area"),
    "Perimeter": ("Size", "Perimeter"),
    "MajorAxisLength": ("Size", "Major axis length"),
    "MinorAxisLength": ("Size", "Minor axis length"),
    "MaxFeretDiameter": ("Size", "Maximum Feret diameter"),
    "MinFeretDiameter": ("Size", "Minimum Feret diameter"),
    "BoundingBoxArea": ("Size", "Bounding box area"),
    "ConvexArea": ("Size", "Convex area"),
    "EquivalentDiameter": ("Size", "Equivalent diameter"),
    "MaximumRadius": ("Size", "Maximum radius"),
    "MeanRadius": ("Size", "Mean radius"),
    "MedianRadius": ("Size", "Median radius"),
    "FilledArea": ("Size", "Filled area"),
    "PerimeterCrofton": ("Size", "Crofton perimeter"),
    "FormFactor": ("Shape", "Form factor"),
    "Eccentricity": ("Shape", "Eccentricity"),
    "Solidity": ("Shape", "Solidity"),
    "Extent": ("Shape", "Extent"),
    "Compactness": ("Shape", "Compactness"),
    "EulerNumber": ("Topology", "Euler number"),
    "BodyCellRatio": ("Ratios", "Body-to-cell area ratio"),
    "NucleusCellRatio": ("Ratios", "Nucleus-to-cell area ratio"),
}
_SHAPE_DESCRIPTOR_LABELS = {
    "SpatialMoment": "Spatial moment",
    "CentralMoment": "Central moment",
    "NormalizedMoment": "Normalized moment",
    "HuMoment": "Hu moment",
    "InertiaTensor": "Inertia tensor component",
    "InertiaTensorEigenvalues": "Inertia tensor eigenvalue",
    "Zernike": "Zernike shape moment",
}


def _area_shape_label(statistic: str) -> tuple[str, str]:
    if statistic in _AREA_SHAPE_STATS:
        return _AREA_SHAPE_STATS[statistic]
    name = statistic.rstrip("0123456789")
    indexes = ", ".join(statistic[len(name) :])
    return "Shape descriptors", f"{_SHAPE_DESCRIPTOR_LABELS[name]} ({indexes})"


def _describe(feature: str, declared_unit: str, definition: str) -> FeatureDescriptor:
    region, family, statistic, *suffix = feature.split("_")
    compartment, target, mask = _COMPARTMENTS[region]
    signal = suffix[0] if suffix else ""
    if family == "AreaShape":
        subgroup, label = _area_shape_label(statistic)
        return FeatureDescriptor(
            feature,
            family,
            subgroup,
            label,
            compartment,
            signal,
            statistic,
            declared_unit,
            definition,
            target,
            target,
            _AREA_SHAPE_FORMATS[declared_unit],
            {"mask": mask},
        )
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

_SHAPE_GROUPS = ("Size", "Shape", "Topology", "Ratios", "Shape descriptors")
AREA_SHAPE_FEATURES = tuple(
    feature
    for group in _SHAPE_GROUPS
    for feature in FEATURES_BY_ID.values()
    if feature.family == "AreaShape" and feature.subgroup == group
)
