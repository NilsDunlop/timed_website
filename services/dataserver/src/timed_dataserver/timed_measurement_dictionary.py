"""Verified CellProfiler v1 features and their reviewed presentation."""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Literal

from .timed_measurement_copy import display_copy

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
    "percent",
    "fraction",
    "rad",
    "cells/px²",
    "nuclear diameters",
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
    description: str | None = None
    method: str | None = None
    availability: str | None = None
    aliases: tuple[str, ...] = ()

    def accepts(self, value: object) -> bool:
        if type(value) not in (float, int):
            return False
        try:
            if not math.isfinite(value):
                return False
        except OverflowError:
            return False
        if self.family == "Intensity" and self.format == "scaled":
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

_FORMATS_BY_UNIT: dict[str, ValueFormat] = {
    "fixed-scale intensity (pixels / divisor, in [0, 1])": "scaled",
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
    "percent": "percent",
    "fraction": "fraction",
    "rad": "rad",
    "cells/px²": "cells/px²",
    "nuclear diameters": "nuclear diameters",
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
_RING_LABELS = {
    "FracAtD": "Signal fraction",
    "MeanFrac": "Mean fractional intensity",
    "RadialCV": "Radial coefficient of variation",
}
_TEXTURE_LABELS = {
    "AngularSecondMoment": "Angular second moment",
    "Contrast": "Contrast",
    "Correlation": "Correlation",
    "DifferenceEntropy": "Difference entropy",
    "DifferenceVariance": "Difference variance",
    "Entropy": "Entropy",
    "InfoMeas1": "Information measure 1",
    "InfoMeas2": "Information measure 2",
    "InverseDifferenceMoment": "Inverse difference moment",
    "SumAverage": "Sum average",
    "SumEntropy": "Sum entropy",
    "SumVariance": "Sum variance",
    "Variance": "Variance",
}
_COLOCALIZATION_LABELS = {
    "Pearson": ("Correlation", "Pearson correlation"),
    "Overlap": ("Overlap", "Overlap coefficient"),
    "Manders1": ("Directional coefficients", "Manders 1"),
    "Manders2": ("Directional coefficients", "Manders 2"),
    "RWC1": ("Directional coefficients", "RWC1"),
    "RWC2": ("Directional coefficients", "RWC2"),
    "K1": ("Directional coefficients", "K1 coefficient"),
    "K2": ("Directional coefficients", "K2 coefficient"),
    "Slope": ("Directional coefficients", "Slope"),
}
_SIGNAL_PAIRS = {
    "ActinDNA": "Actin / DNA",
    "ActinGolgi": "Actin / Golgi",
    "GolgiDNA": "Golgi / DNA",
}
_NEIGHBOR_LABELS = {
    "TouchingCount": ("Contact", "Touching cell count"),
    "PercentTouching": ("Contact", "Boundary touching another cell"),
    "FirstClosestDistance": ("Centroid distances", "Closest centroid distance"),
    "SecondClosestDistance": ("Centroid distances", "Second-closest centroid distance"),
    "MeanThreeClosestDistance": ("Centroid distances", "Mean distance to three closest centroids"),
    "AngleBetweenNeighbors": ("Centroid distances", "Angle between the two closest centroids"),
    "WithinRadiusCount": ("Local density", "Centroid count within"),
    "Density": ("Local density", "Centroid density within"),
}
_ORGANIZATION_LABELS = {
    "CentroidNucleusDistance": "Golgi centroid–nucleus distance",
    "RadiusOfGyration": "Golgi radius of gyration",
    "PerinuclearFraction": "Perinuclear Golgi signal fraction",
    "NucleusAreaRatio": "Golgi-to-nucleus area ratio",
}


def _area_shape_label(statistic: str) -> tuple[str, str]:
    if statistic in _AREA_SHAPE_STATS:
        return _AREA_SHAPE_STATS[statistic]
    name = statistic.rstrip("0123456789")
    indexes = ", ".join(statistic[len(name) :])
    return "Shape descriptors", f"{_SHAPE_DESCRIPTOR_LABELS[name]} ({indexes})"


def _label_and_parameters(
    family: str,
    statistic: str,
    indices: list[str],
    parameters: dict[str, Parameter],
) -> tuple[str, str]:
    settings = _METADATA["parameters"]
    match family:
        case "AreaShape":
            return _area_shape_label(statistic)
        case "RadialDistribution":
            if statistic in _RING_LABELS:
                ring, rings = int(indices[0]), settings["radial_bins"]
                parameters.update(ring=ring, rings=rings)
                if statistic == "RadialCV":
                    parameters["sectors"] = settings["radial_wedges"]
                return "Rings", f"{_RING_LABELS[statistic]} · ring {ring} of {rings}"
            order, repetition = map(int, statistic.removeprefix("ZernikeMagnitude"))
            parameters.update(order=order, repetition=repetition)
            return "Intensity-weighted moments", f"Zernike magnitude ({order}, {repetition})"
        case "Texture":
            offset = int(indices[0])
            parameters.update(offset_px=offset, gray_levels=settings["gray_levels"])
            return "Haralick texture", f"{_TEXTURE_LABELS[statistic]} · {offset} px"
        case "Colocalization":
            parameters["threshold_percent_where_used"] = settings[
                "colocalization_threshold_percent"
            ]
            return _COLOCALIZATION_LABELS[statistic]
        case "Granularity":
            step = int(indices[0])
            parameters.update(
                step=step,
                steps=settings["granularity_steps"],
                subsample=settings["granularity_subsample"],
                background_sample=settings["granularity_background_sample"],
                element_radius=settings["granularity_element_radius"],
            )
            return "Granularity spectrum", f"Granularity spectrum · step {step}"
        case "Neighbors":
            subgroup, label = _NEIGHBOR_LABELS[statistic]
            if indices:
                radius = int(indices[0])
                parameters["radius_px"] = radius
                label = f"{label} {radius} px"
            return subgroup, label
        case "Organization":
            return "Golgi positioning and spread", _ORGANIZATION_LABELS[statistic]
        case "Count":
            return "Golgi fragments", "Golgi fragment count"
        case _:
            raise ValueError(f"Unknown measurement family: {family}")


def _describe_source(feature: str, declared_unit: str, definition: str) -> FeatureDescriptor:
    region, family, statistic, raw_signal, *indices = feature.split("_")
    compartment, target, mask = _COMPARTMENTS[region]
    signal = _SIGNAL_PAIRS[raw_signal] if family == "Colocalization" else raw_signal
    if family != "Intensity":
        parameters: dict[str, Parameter] = {"mask": mask}
        subgroup, label = _label_and_parameters(family, statistic, indices, parameters)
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
            _FORMATS_BY_UNIT[declared_unit],
            parameters,
        )

    label, subgroup, format = _INTENSITY_STATS[statistic]
    settings = _METADATA["parameters"]
    parameters = {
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


def _describe(feature: str, declared_unit: str, definition: str) -> FeatureDescriptor:
    source = _describe_source(feature, declared_unit, definition)
    label, description, method, availability = display_copy(source, _WAVELENGTH_NM)
    return replace(
        source,
        label=label,
        description=description,
        method=method,
        availability=availability,
        aliases=(source.label,),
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

FEATURE_FAMILIES = {
    "Intensity": INTENSITY_FEATURES,
    "AreaShape": AREA_SHAPE_FEATURES,
    **{
        family: tuple(feature for feature in FEATURES_BY_ID.values() if feature.family == family)
        for family in (
            "RadialDistribution",
            "Texture",
            "Colocalization",
            "Granularity",
            "Neighbors",
            "Organization",
            "Count",
        )
    },
}
