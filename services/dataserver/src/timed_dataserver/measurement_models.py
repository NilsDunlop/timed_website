"""API contracts for the verified TIMED CellProfiler measurements."""

from typing import Literal

from pydantic import Field

from .models import ApiModel
from .timed_measurement_dictionary import ValueFormat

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


type MeasurementTarget = Literal["cell", "nucleus"]
type ProductCoverage = Literal["available", "absent", "unsupported"]
type WellBlockStatus = Literal[
    "measured",
    "no_contributors",
    "null",
    "missing_column",
    "unavailable",
    "ambiguous",
    "unsupported",
    "revision_changed",
]
type DmsoBlockStatus = Literal[
    "measured",
    "unavailable",
    "ambiguous",
    "missing_column",
    "insufficient_controls",
    "revision_changed",
]
type ObjectBlockStatus = Literal[
    "measured",
    "null",
    "missing_column",
    "unavailable",
    "ambiguous",
    "unsupported",
    "unmatched",
    "incompatible_target",
    "no_primary_nucleus",
]
type InspectionStatus = Literal[
    "selected",
    "unmatched",
    "background",
    "unavailable",
    "incompatible_run",
    "ambiguous",
    "unsupported",
]


class CatalogueFeature(ApiModel):
    id: str
    family: str
    subgroup: str
    label: str
    compartment: str
    signal: str
    statistic: str
    unit: str
    definition: str
    description: str | None = Field(default=None, exclude_if=lambda value: value is None)
    method: str | None = Field(default=None, exclude_if=lambda value: value is None)
    availability: str | None = Field(default=None, exclude_if=lambda value: value is None)
    aliases: tuple[str, ...] | None = Field(default=None, exclude_if=lambda value: value is None)
    join_target: MeasurementTarget
    outline: MeasurementTarget
    format: ValueFormat
    parameters: dict[str, int | float | str]
    well: bool
    object: bool
    dmso: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    """Whether the published reference contains this feature, when known."""


class MeasurementCatalogueResponse(ApiModel):
    features: list[CatalogueFeature]
    profile_status: ProductCoverage
    object_status: ProductCoverage
    well_scope: str | None
    producer_times: list[int]
    pick_model: str | None
    targets: list[MeasurementTarget]
    cell_primary_nucleus: bool = False
    """Cell selections accept primary-nucleus features, with coverage reported per value."""
    dmso_scope: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """Opaque hourly reference scope, incorporating plate, product revision and exclusion."""
    dmso_excluded_well: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """The control well omitted by this reference, if any."""


class WellBlockValue(ApiModel):
    status: WellBlockStatus
    value: float | None = None
    n: int | None = None


class DmsoBlockValue(ApiModel):
    status: DmsoBlockStatus
    value: float | None = None
    n_values: int | None = None
    n_wells: int | None = None


class WellBlockResponse(ApiModel):
    values: dict[str, WellBlockValue]
    dmso: dict[str, DmsoBlockValue] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class InspectionResponse(ApiModel):
    status: InspectionStatus
    label: int | None = None
    outline: MeasurementOutline | None = None
    selection: str | None = None
    primary_nucleus_label: int | None = None
    """Unique assigned primary nucleus of a picked cell, if verified."""


class ObjectBlockValue(ApiModel):
    status: ObjectBlockStatus
    value: float | None = None


class ObjectBlockResponse(ApiModel):
    values: dict[str, ObjectBlockValue]
