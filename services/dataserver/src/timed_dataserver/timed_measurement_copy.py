"""Shared display copy for the verified TIMED CellProfiler declaration."""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .timed_measurement_dictionary import FeatureDescriptor

_REGIONS = {
    "Cell": "whole cell",
    "Nuc": "primary nucleus",
    "Cyto": "cytoplasm",
    "Golgi": "Golgi foreground within the cell",
}
_REGION_METHODS = {
    "Nuc": (
        "The primary nucleus is the largest segmented nucleus whose rounded centroid falls within "
        "the cell."
    ),
    "Cyto": "The cytoplasm is the cell mask after all segmented nuclei have been removed.",
    "Golgi": (
        "Golgi foreground is the part of the cell above the field-wide Otsu threshold "
        "in the 405 nm channel."
    ),
}
_NO_NUCLEUS = "the cell has no assigned primary nucleus"
_NO_FOREGROUND = "the cell has no Golgi foreground"
_NO_405 = "the 405 nm image is missing"
_NO_CYTOPLASM = "no cytoplasmic pixels remain"
_UNIFORM = "the measured region has uniform intensity"
_ZERO_WITHOUT_FOREGROUND = (
    "Zero when the 405 nm image is available and the cell has no Golgi foreground. "
    "A missing 405 nm image gives no reading."
)

_AREA_SHAPE = {
    "Area": ("Area", "Area covered by the {region}."),
    "Perimeter": ("Perimeter", "Length of the boundary of the {region}."),
    "FormFactor": (
        "Circularity (form factor)",
        "Circularity of the {region}, calculated from four times π times area divided by "
        "squared perimeter. A long perimeter relative to area lowers the value.",
    ),
    "Eccentricity": (
        "Eccentricity",
        "How elongated the {region} is, measured using an ellipse with the same second "
        "moments. Values near zero indicate a rounder ellipse. Values near one indicate a more "
        "elongated ellipse.",
    ),
    "Solidity": (
        "Solidity",
        "Area of the {region} divided by its convex hull area. Deep indentations can lower the "
        "value.",
    ),
    "Extent": (
        "Bounding box occupancy",
        "Fraction of the axis-aligned bounding box occupied by the {region} (extent).",
    ),
    "MajorAxisLength": (
        "Major axis length",
        "Length of the long axis of an ellipse with the same second moments as the {region}.",
    ),
    "MinorAxisLength": (
        "Minor axis length",
        "Length of the short axis of an ellipse with the same second moments as the {region}.",
    ),
    "MaxFeretDiameter": (
        "Maximum caliper diameter",
        "Largest distance between parallel lines enclosing the {region}, measured across "
        "orientations (maximum Feret diameter).",
    ),
    "BodyCellRatio": (
        "Cell body to cell area ratio",
        "Area of the cell body after binary opening, divided by the full cell area.",
    ),
    "NucleusCellRatio": (
        "Nucleus to cell area ratio",
        "Area of the full assigned primary nucleus divided by the full cell area.",
    ),
    "BoundingBoxArea": (
        "Bounding box area",
        "Area of the smallest axis-aligned rectangle enclosing the {region}.",
    ),
    "ConvexArea": (
        "Convex hull area",
        "Area of the smallest convex shape enclosing the {region}. It spans indentations along "
        "the boundary.",
    ),
    "EquivalentDiameter": (
        "Equivalent circle diameter",
        "Diameter of a circle with the same area as the {region}.",
    ),
    "Compactness": (
        "Compactness",
        "Squared perimeter of the {region} divided by four times π times its area. A longer "
        "boundary for the same area gives a higher value.",
    ),
    "EulerNumber": (
        "Euler number",
        "Number of connected components in the {region} minus the number of enclosed holes.",
    ),
    "MaximumRadius": (
        "Maximum interior radius",
        "Greatest distance from a pixel in the {region} to the nearest pixel outside it.",
    ),
    "MeanRadius": (
        "Mean interior radius",
        "Average distance from pixels in the {region} to their nearest pixel outside it.",
    ),
    "MedianRadius": (
        "Median interior radius",
        "Median distance from pixels in the {region} to their nearest pixel outside it.",
    ),
    "FilledArea": ("Area with holes filled", "Area of the {region} after filling enclosed holes."),
    "PerimeterCrofton": (
        "Crofton perimeter",
        "Boundary length of the {region} estimated from intersections with lines in different "
        "directions.",
    ),
    "MinFeretDiameter": (
        "Minimum caliper diameter",
        "Smallest distance between parallel lines enclosing the {region}, measured across "
        "orientations (minimum Feret diameter).",
    ),
}

_SHAPE_MOMENTS = {
    "SpatialMoment": (
        "Spatial moment ({indices})",
        "Summarizes the positions of pixels in the {region} using spatial weights of order "
        "({indices}).",
    ),
    "CentralMoment": (
        "Central moment ({indices})",
        "Summarizes how the pixels of the {region} are distributed about its centroid, using "
        "moment order ({indices}).",
    ),
    "NormalizedMoment": (
        "Normalized central moment ({indices})",
        "Summarizes the shape of the {region} about its centroid after normalization for size, "
        "using moment order ({indices}).",
    ),
    "HuMoment": (
        "Hu moment {indices}",
        "Indexed Hu shape descriptor {indices} for the {region}, derived from normalized "
        "central moments.",
    ),
    "InertiaTensor": (
        "Inertia tensor component ({indices})",
        "Component ({indices}) of the inertia tensor, which describes how the pixels of the "
        "{region} are distributed about the centroid.",
    ),
    "InertiaTensorEigenvalues": (
        "Inertia tensor eigenvalue {indices}",
        "Eigenvalue {indices} of the inertia tensor of the {region}. It summarizes spatial "
        "spread along a principal axis.",
    ),
    "Zernike": (
        "Zernike shape moment ({indices})",
        "Strength of Zernike shape component ({indices}) in the binary mask of the {region}.",
    ),
}

_INTENSITY = {
    "Mean": "Average pixel intensity in the {region}, measured in the {signal} channel.",
    "Median": "Middle pixel intensity in the {region}, measured in the {signal} channel.",
    "Std": (
        "Standard deviation of the pixel intensities in the {region}, measured in the {signal} "
        "channel."
    ),
    "MAD": (
        "Median absolute difference between each pixel intensity and the median intensity in "
        "the {region}, measured in the {signal} channel."
    ),
    "LowerQuartile": (
        "25th percentile of the pixel intensities in the {region}, measured in the {signal} "
        "channel."
    ),
    "UpperQuartile": (
        "75th percentile of the pixel intensities in the {region}, measured in the {signal} "
        "channel."
    ),
    "Max": "Highest pixel intensity in the {region}, measured in the {signal} channel.",
    "Integrated": (
        "Sum of the scaled pixel intensities in the {region}, measured in the {signal} channel."
    ),
    "MassDisplacement": (
        "Distance between the geometric center and the intensity-weighted center of the "
        "{region} in the {signal} channel."
    ),
    "MeanEdge": (
        "Average intensity of the boundary pixels in the {region}, measured in the {signal} "
        "channel."
    ),
    "P90": (
        "90th percentile of the pixel intensities in the {region}, measured in the {signal} "
        "channel."
    ),
    "Min": "Lowest pixel intensity in the {region}, measured in the {signal} channel.",
    "IntegratedEdge": (
        "Sum of the scaled intensities at the boundary pixels in the {region}, measured in the "
        "{signal} channel."
    ),
    "StdEdge": (
        "Standard deviation of the boundary pixel intensities in the {region}, measured in the "
        "{signal} channel."
    ),
    "MinEdge": (
        "Lowest intensity among the boundary pixels in the {region}, measured in the {signal} "
        "channel."
    ),
    "MaxEdge": (
        "Highest intensity among the boundary pixels in the {region}, measured in the {signal} "
        "channel."
    ),
}

_TEXTURE = {
    "AngularSecondMoment": (
        "Angular second moment",
        "Measures how strongly a few intensity pairs dominate. A higher value means the same "
        "intensity pairs recur more often. Pixel pairs come from the {region} in the {signal} "
        "channel at a {offset} px offset.",
        "angular second moment",
    ),
    "Contrast": (
        "Contrast",
        "Measures how much {signal} intensity differs between pixel pairs at a {offset} px "
        "offset in the {region}. Larger differences contribute more.",
        "contrast",
    ),
    "Correlation": (
        "Texture correlation",
        "Measures how closely the intensity of one pixel tracks the intensity of its paired "
        "pixel. Pixel pairs come from the {region} in the {signal} channel at a {offset} px "
        "offset.",
        "correlation",
    ),
    "Variance": (
        "Texture variance",
        "Measures the spread of intensity levels in the pixel-pair distribution. Pixel pairs "
        "come from the {region} in the {signal} channel at a {offset} px offset.",
        "variance",
    ),
    "InverseDifferenceMoment": (
        "Local homogeneity",
        "Gives greater weight to pixel pairs with similar intensities. This is the Haralick "
        "inverse difference moment. Pixel pairs come from the {region} in the {signal} channel "
        "at a {offset} px offset.",
        "inverse difference moment",
    ),
    "SumAverage": (
        "Mean of paired intensity sums",
        "Average of the summed intensity levels of paired pixels. Pixel pairs come from the "
        "{region} in the {signal} channel at a {offset} px offset.",
        "sum average",
    ),
    "SumVariance": (
        "Variance of paired intensity sums",
        "Haralick sum variance summarizes variation in the distribution of paired intensity "
        "sums. Pixel pairs come from the {region} in the {signal} channel at a {offset} px "
        "offset.",
        "sum variance",
    ),
    "SumEntropy": (
        "Entropy of paired intensity sums",
        "Measures how broadly the sums of paired intensities are distributed. Pixel pairs come "
        "from the {region} in the {signal} channel at a {offset} px offset.",
        "sum entropy",
    ),
    "Entropy": (
        "Texture entropy",
        "Measures how broadly different pixel-intensity pairs are represented. Pixel pairs "
        "come from the {region} in the {signal} channel at a {offset} px offset.",
        "entropy",
    ),
    "DifferenceVariance": (
        "Variance of intensity differences",
        "Haralick difference variance summarizes the distribution of intensity differences "
        "between paired pixels. Pixel pairs come from the {region} in the {signal} channel at "
        "a {offset} px offset.",
        "difference variance",
    ),
    "DifferenceEntropy": (
        "Entropy of intensity differences",
        "Measures how broadly the differences between paired intensities are distributed. "
        "Pixel pairs come from the {region} in the {signal} channel at a {offset} px offset.",
        "difference entropy",
    ),
    "InfoMeas1": (
        "Information measure of correlation 1",
        "First Haralick information measure of correlation. It uses entropy to describe "
        "dependence between paired intensities. Pixel pairs come from the {region} in the "
        "{signal} channel at a {offset} px offset.",
        "information measure of correlation 1",
    ),
    "InfoMeas2": (
        "Information measure of correlation 2",
        "Second Haralick information measure of correlation. It uses entropy to describe "
        "dependence between paired intensities. Pixel pairs come from the {region} in the "
        "{signal} channel at a {offset} px offset.",
        "information measure of correlation 2",
    ),
}

_RINGS = {
    "FracAtD": (
        "Fraction of signal",
        "Share of the total {signal} signal in the {region} that falls in ring {ring}.",
    ),
    "MeanFrac": (
        "Relative ring intensity",
        "Fraction of {signal} signal in ring {ring} divided by the fraction of the {region}’s "
        "pixels in that ring. A value of 1 means signal follows area.",
    ),
    "RadialCV": (
        "Variation around a ring",
        "Coefficient of variation in {signal} intensity between eight sectors of ring {ring} "
        "in the {region}.",
    ),
}

_COLOCALIZATION = {
    "Pearson": (
        "Pearson correlation",
        "Measures whether brighter pixels in one channel tend to be brighter or dimmer in the "
        "other.",
    ),
    "Manders1": (
        "Manders coefficient 1",
        "First Manders coefficient for the ordered pair of channels.",
    ),
    "Manders2": (
        "Manders coefficient 2",
        "Second Manders coefficient for the ordered pair of channels.",
    ),
    "RWC1": (
        "Rank-weighted colocalization 1",
        "First rank-weighted colocalization coefficient for the ordered pair of channels.",
    ),
    "RWC2": (
        "Rank-weighted colocalization 2",
        "Second rank-weighted colocalization coefficient for the ordered pair of channels.",
    ),
    "Overlap": (
        "Overlap coefficient",
        "Measures spatial overlap between the two intensity patterns.",
    ),
    "K1": (
        "K1 overlap coefficient",
        "First K overlap coefficient for the ordered pair of channels.",
    ),
    "K2": (
        "K2 overlap coefficient",
        "Second K overlap coefficient for the ordered pair of channels.",
    ),
    "Slope": (
        "Channel intensity slope",
        "Slope of the exported relationship between the two channel intensities, using the "
        "displayed channel order.",
    ),
}

_NEIGHBORS = {
    "TouchingCount": (
        "Touching neighbors",
        "Number of other cells touching this cell along a pixel edge.",
    ),
    "PercentTouching": (
        "Boundary in contact",
        "Percentage of the cell boundary touching another cell.",
    ),
    "FirstClosestDistance": (
        "Nearest neighbor distance",
        "Distance from the cell centroid to the nearest other cell centroid.",
    ),
    "SecondClosestDistance": (
        "Second-nearest neighbor distance",
        "Distance from the cell centroid to the second-nearest other cell centroid.",
    ),
    "AngleBetweenNeighbors": (
        "Angle between the two nearest neighbors",
        "Angle at the cell centroid between the directions to its two nearest neighbors.",
    ),
    "WithinRadiusCount": (
        "Neighbors within {radius} px",
        "Number of other cell centroids within {radius} pixels of the cell centroid.",
    ),
    "Density": (
        "Neighbor density within {radius} px",
        "Number of other cell centroids within {radius} pixels of the cell centroid, divided "
        "by the area of that search circle.",
    ),
    "MeanThreeClosestDistance": (
        "Mean distance to three nearest neighbors",
        "Average distance from the cell centroid to the three nearest other cell centroids.",
    ),
}

_ORGANIZATION = {
    "CentroidNucleusDistance": (
        "Golgi to nucleus distance",
        "Distance between the intensity-weighted center of the Golgi signal and the center of "
        "the primary nucleus, expressed in nuclear diameters.",
    ),
    "RadiusOfGyration": (
        "Golgi radius of gyration",
        "Intensity-weighted spread of the Golgi foreground around its center.",
    ),
    "PerinuclearFraction": (
        "Golgi signal near the nucleus",
        "Fraction of Golgi intensity within one nuclear equivalent radius of the nucleus.",
    ),
    "NucleusAreaRatio": (
        "Golgi to nucleus area ratio",
        "Area of the Golgi foreground divided by the area of the primary nucleus.",
    ),
}


def _join(*sentences: str | None) -> str | None:
    return " ".join(sentence for sentence in sentences if sentence) or None


def _unavailable(*conditions: str | None) -> str | None:
    missing = [condition for condition in conditions if condition]
    if not missing:
        return None
    if missing == [_NO_405]:
        return "A missing 405 nm image gives no reading."
    if len(missing) == 1:
        return f"Unavailable if {missing[0]}."
    if len(missing) == 2:
        return f"Unavailable if {missing[0]} or {missing[1]}."
    return f"Unavailable if {', '.join(missing[:-1])}, or {missing[-1]}."


def _channel_method(signal: str, wavelengths: Mapping[str, int]) -> str:
    return f"The {signal} channel is {wavelengths[signal]} nm."


def display_copy(
    feature: FeatureDescriptor, wavelengths: Mapping[str, int]
) -> tuple[str, str, str | None, str | None]:
    """Describe published measurements without changing their source definition or units."""
    region_key = feature.id.split("_", 1)[0]
    region = _REGIONS[region_key]
    region_method = _REGION_METHODS.get(region_key)
    stat = feature.statistic
    signal = feature.signal
    parameters = feature.parameters
    no_nucleus = _NO_NUCLEUS if region_key == "Nuc" else None
    no_cytoplasm = _NO_CYTOPLASM if region_key == "Cyto" else None
    no_405 = _NO_405 if signal == "Golgi" else None

    match feature.family:
        case "AreaShape":
            if stat in _AREA_SHAPE:
                label, description = _AREA_SHAPE[stat]
                description = description.format(region=region)
            else:
                stem = stat.rstrip("0123456789")
                indices = ", ".join(stat[len(stem) :])
                label, description = _SHAPE_MOMENTS[stem]
                label = label.format(indices=indices)
                description = description.format(region=region, indices=indices)
            if stat == "BodyCellRatio":
                region_method = (
                    "The opening uses a disk with radius one quarter of the nuclear diameter, "
                    "with a minimum radius of 1 px. The nucleus supplies the diameter used to "
                    "set the opening radius."
                )
            if region_key == "Golgi":
                availability = (
                    _ZERO_WITHOUT_FOREGROUND
                    if stat == "Area"
                    else _unavailable(_NO_FOREGROUND, _NO_405)
                )
            else:
                availability = _unavailable(
                    _NO_NUCLEUS if stat in ("BodyCellRatio", "NucleusCellRatio") else no_nucleus
                )
            return label, description, region_method, availability

        case "Intensity":
            description = _INTENSITY[stat].format(region=region, signal=signal)
            percentile = "TIMED uses CellProfiler’s n × q percentile interpolation."
            method = _join(
                region_method,
                None
                if region_key == "Golgi" and signal == "Golgi"
                else _channel_method(signal, wavelengths),
                f"Intensities use the raw pixel value divided by {parameters['divisor']:,}.",
                percentile if stat == "P90" else None,
            )
            if region_key == "Golgi" and signal == "Golgi" and stat == "Integrated":
                availability = _ZERO_WITHOUT_FOREGROUND
            elif region_key == "Cyto":
                availability = _unavailable(
                    "the 405 nm image is unavailable" if no_405 else None, no_cytoplasm
                )
            else:
                availability = _unavailable(
                    no_nucleus, _NO_FOREGROUND if region_key == "Golgi" else None, no_405
                )
            return feature.label, description, method, availability

        case "Texture":
            label, description, statistic_name = _TEXTURE[stat]
            offset = parameters["offset_px"]
            levels = parameters["gray_levels"]
            method = _join(
                region_method,
                f"Haralick {statistic_name} using the {wavelengths[signal]} nm channel.",
                f"Pixel intensities in each region are rescaled to {levels} gray levels.",
                "The result averages four directions.",
            )
            if region_key == "Cyto":
                availability = _unavailable(
                    _UNIFORM, "the 405 nm image is unavailable" if no_405 else None, no_cytoplasm
                )
            else:
                availability = _unavailable(
                    _UNIFORM, no_nucleus, _NO_FOREGROUND if region_key == "Golgi" else None, no_405
                )
            return (
                f"{label} ({offset} px offset)",
                description.format(region=region, signal=signal, offset=offset),
                method,
                availability,
            )

        case "RadialDistribution":
            if stat in _RINGS:
                label, description = _RINGS[stat]
                ring, rings = parameters["ring"], parameters["rings"]
                method = _join(
                    region_method,
                    f"Ring 1 is innermost and ring {rings} is outermost.",
                    "Distances are measured from the center of the primary nucleus."
                    if region_key == "Nuc"
                    else "Rings follow distances inside the cell mask from the assigned nucleus.",
                    _channel_method(signal, wavelengths),
                )
                availability = _unavailable(_NO_NUCLEUS, no_405)
                return (
                    f"{label} (ring {ring} of {rings})",
                    description.format(region=region, signal=signal, ring=ring),
                    method,
                    availability,
                )
            order, repetition = parameters["order"], parameters["repetition"]
            return (
                f"Zernike signal magnitude ({order}, {repetition})",
                f"Strength of the ({order}, {repetition}) Zernike component in the spatial pattern "
                f"of {signal} intensity across the {region}.",
                _join(
                    region_method,
                    f"This intensity-weighted moment uses the {wavelengths[signal]} nm image.",
                ),
                _unavailable(no_nucleus, no_405),
            )

        case "Colocalization":
            label, description = _COLOCALIZATION[stat]
            first, second = signal.split(" / ")
            ordered_method = (
                f"{first} ({wavelengths[first]} nm) and {second} ({wavelengths[second]} nm) "
                "are read at matching pixel locations."
            )
            threshold = parameters["threshold_percent_where_used"]
            threshold_method = (
                f"The export specifies a {threshold}% threshold for statistics "
                "that use thresholding."
            )
            method = _join(
                region_method,
                ordered_method,
                threshold_method if "where used" in feature.definition else None,
            )
            uniform = (
                "either channel is uniform in the measured region"
                if stat in ("Pearson", "Slope")
                else None
            )
            golgi_input = "Golgi" in (first, second)
            availability = (
                _unavailable("the 405 nm image is unavailable", no_cytoplasm, uniform)
                if golgi_input and (no_cytoplasm or uniform)
                else _unavailable(_NO_405 if golgi_input else None, no_cytoplasm, uniform)
            )
            return (
                label,
                f"{description} The channel pair is {first} then {second}, "
                f"measured in the {region}.",
                method,
                availability,
            )

        case "Granularity":
            step = parameters["step"]
            return (
                f"Granularity (step {step} of {parameters['steps']})",
                f"Percentage of {signal} signal lost at step {step} of the granularity "
                f"measurement in the {region}.",
                _join(
                    region_method,
                    "Successive morphological openings measure structures at increasing scales.",
                    _channel_method(signal, wavelengths),
                ),
                _unavailable(no_nucleus, no_405),
            )

        case "Neighbors":
            label, description = _NEIGHBORS[stat]
            radius = parameters.get("radius_px")
            method = "The neighborhood includes all other cell masks in the field."
            minimum_neighbors = {
                "FirstClosestDistance": "there is no other cell in the field",
                "SecondClosestDistance": "the field contains fewer than two other cells",
                "AngleBetweenNeighbors": "the field contains fewer than two other cells",
                "MeanThreeClosestDistance": "the field contains fewer than three other cells",
            }
            return (
                label.format(radius=radius),
                description.format(radius=radius),
                method if radius else None,
                _unavailable(minimum_neighbors.get(stat)),
            )

        case "Organization":
            label, description = _ORGANIZATION[stat]
            return (
                label,
                description,
                _join(region_method, "The Golgi signal is measured in the 405 nm image."),
                _unavailable(_NO_NUCLEUS, _NO_FOREGROUND, _NO_405),
            )

        case "Count":
            return (
                "Golgi fragment count",
                "Number of connected Golgi fragments inside the cell. Pixels belong to the same "
                "fragment when they connect along an edge.",
                region_method,
                _ZERO_WITHOUT_FOREGROUND,
            )
        case _:
            raise ValueError(f"Unknown measurement family {feature.family}")
