"""API contracts for the verified TIMED CellProfiler measurements."""

from typing import Literal

from .models import ApiModel

type MeasurementFeature = Literal["Nuc_Intensity_Mean_DNA", "Cell_Intensity_Mean_Actin"]
type WellMeasurementStatus = Literal["measured", "no_contributors", "unavailable", "ambiguous"]
type ObjectMeasurementStatus = Literal[
    "measured",
    "unmatched",
    "background",
    "unavailable",
    "incompatible_run",
    "ambiguous",
]


class WellMeasurementResponse(ApiModel):
    feature: MeasurementFeature
    well: str
    value: float | None
    n: int | None
    status: WellMeasurementStatus
    aggregation: Literal["median"]
    population: Literal["all"]
    scope: Literal["well"]
    scale: Literal["raw_0_1"]
    available: bool
    can_pick: bool
    pick_model: str | None


class MeasurementOutline(ApiModel):
    data_url: str
    bounds: tuple[int, int, int, int]
    """Half-open image bounds in level-zero pixels, as (left, top, right, bottom)."""


class ObjectMeasurementResponse(ApiModel):
    feature: MeasurementFeature
    status: ObjectMeasurementStatus
    value: float | None
    label: int | None
    outline: MeasurementOutline | None
