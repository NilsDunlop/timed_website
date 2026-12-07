"""Typed request and response models for the data-server API."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class ApiModel(BaseModel):
    """Base model with a closed schema so API drift is visible."""

    model_config = ConfigDict(extra="forbid")


def _omit_excluded_default(schema: dict[str, object]) -> None:
    schema.pop("default", None)


class Capabilities(ApiModel):
    gpu: bool = False
    plate_metadata: bool = False
    packed_datasets: bool = False
    qc_review: bool = False
    qc_annotations_writable: bool = False


AccessIssueKind = Literal[
    "data_root",
    "metadata",
    "collection",
    "masks",
    "segmentation",
    "features",
    "profiles",
    "qc_export",
    "qc_annotations",
]


class AccessIssue(ApiModel):
    """A configured path this account can't read, or QC annotations it can't write.

    ``path`` names only data roots, the metadata folder and collections, which
    profiles already show; mask, measurement and QC folders stay unnamed. ``collection`` is
    the configured path of the collection the issue belongs to.
    """

    kind: AccessIssueKind
    reason: str
    path: str | None = None
    collection: str | None = None


class HandshakeResponse(ApiModel):
    api_version: str
    server_version: str
    environment: Literal["local", "hpc"]
    hostname: str
    data_roots: list[str]
    python_version: str
    capabilities: Capabilities
    access_issues: list[AccessIssue] = Field(default_factory=list)
    """What this account can't read, checked once at startup."""


class QcStatusResponse(ApiModel):
    """Operational state for one configured QC export."""

    available: bool
    core_ready: bool
    export_readable: bool
    annotations_writable: bool
    export_id: str | None = None
    registry_hash: str | None = None
    row_count: int | None = None
    hash_check: Literal["unavailable", "ok", "error"]
    missing_contract: list[str] = Field(default_factory=list)
    unknown_statuses: list[str] = Field(default_factory=list)
    malformed_annotation_lines: int = 0
    error: str | None = None


QcAnnotationScope = Literal["field", "well"]
QcAnnotationConfidence = Literal["low", "medium", "high"]
class QcAnnotationCreateRequest(ApiModel):
    """Operator-entered fields for one append-only annotation."""

    record: Literal["annotation"] = "annotation"
    export_id: str = Field(min_length=1, max_length=200)
    scope: QcAnnotationScope
    plate: int = Field(ge=1)
    well: str = Field(min_length=2, max_length=16, pattern=r"^[A-Za-z]+[0-9]+$")
    site: int | None = Field(default=None, ge=1)
    channel: str = Field(min_length=1, max_length=100)
    label: str = Field(min_length=1, max_length=100, pattern=r"^[a-z][a-z0-9_]*$")
    confidence: QcAnnotationConfidence
    note: str = Field(default="", max_length=2_000)

    @model_validator(mode="after")
    def validate_scope(self) -> "QcAnnotationCreateRequest":
        if self.scope == "field" and self.site is None:
            raise ValueError("Field annotations require a site")
        if self.scope == "well" and self.site is not None:
            raise ValueError("Well annotations do not accept a site")
        return self


class QcAnnotationRetractionRequest(ApiModel):
    """Request to append a retraction for a current annotation id."""

    record: Literal["retraction"]
    export_id: str = Field(min_length=1, max_length=200)
    id: str = Field(
        min_length=36,
        max_length=36,
        pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    )


QcAnnotationRequest = Annotated[
    QcAnnotationCreateRequest | QcAnnotationRetractionRequest,
    Field(discriminator="record"),
]


class QcAnnotationRecord(ApiModel):
    """One current, unretracted annotation returned by the server."""

    schema_version: Literal[1]
    record: Literal["annotation"]
    id: str
    time: str
    reviewer: str
    export_id: str
    registry_hash: str
    scope: QcAnnotationScope
    plate: int
    barcode: str | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    well: str
    site: int | None
    channel: str
    label: str
    confidence: QcAnnotationConfidence
    note: str
    blinded: bool
    app_version: str


class QcAnnotationRetractionRecord(ApiModel):
    """One append-only retraction audit record."""

    schema_version: Literal[1]
    record: Literal["retraction"]
    id: str
    time: str
    reviewer: str
    export_id: str
    registry_hash: str
    blinded: bool
    app_version: str


QcAnnotationAuditRecord = Annotated[
    QcAnnotationRecord | QcAnnotationRetractionRecord,
    Field(discriminator="record"),
]


class QcAnnotationsResponse(ApiModel):
    """Current annotations plus the health of the append-only store."""

    export_id: str
    registry_hash: str
    blinded: bool
    writable: bool
    malformed_lines: int
    labels: list["QcAnnotationLabelDefinition"]
    annotations: list[QcAnnotationRecord]


class QcAnnotationLabelDefinition(ApiModel):
    """One export-defined annotation choice and its operator guidance."""

    label: str
    description: str


class QcAnnotationMutationResponse(ApiModel):
    """The audit record appended by one successful mutation."""

    export_id: str
    registry_hash: str
    blinded: bool
    record: QcAnnotationAuditRecord


class QcRowsResponse(ApiModel):
    """An export-ordered QC table represented as JSON records."""

    export_id: str
    registry_hash: str
    blinded: bool
    rows: list[dict[str, object]]


class QcFieldsResponse(ApiModel):
    """The browser-filtered QC site table in columnar form."""

    export_id: str
    registry_hash: str
    blinded: bool
    row_count: int
    columns: dict[str, list[object]]
    well_metadata: dict[str, list[object]] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    annotations: list[QcAnnotationRecord] = Field(default_factory=list)
    labels: list[QcAnnotationLabelDefinition] = Field(default_factory=list)


class QcFieldResponse(ApiModel):
    """One QC field with its applicable dictionary definitions."""

    export_id: str
    registry_hash: str
    blinded: bool
    field: dict[str, object]
    dictionary: list[dict[str, object]]
    well_metadata: dict[str, object] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    annotations: list[QcAnnotationRecord] = Field(default_factory=list)
    labels: list[QcAnnotationLabelDefinition] = Field(default_factory=list)


class OmeZarrInfo(ApiModel):
    kind: Literal["plate", "well", "image"]
    version: str
    zarr_format: Literal[2, 3]


class FilesystemEntry(ApiModel):
    name: str
    path: str
    kind: Literal["dir", "file"]
    ome_zarr: OmeZarrInfo | None = None
    detail: str | None = Field(default=None, exclude_if=lambda value: value is None)


class FilesystemListResponse(ApiModel):
    path: str | None
    entries: list[FilesystemEntry]


class DatasetLinkRequest(ApiModel):
    path: str
    name: str | None = Field(default=None, min_length=1, max_length=200)


class DatasetRecord(ApiModel):
    id: str
    path: str
    name: str
    linked_at: str
    ome_zarr: OmeZarrInfo


class DatasetListResponse(ApiModel):
    datasets: list[DatasetRecord]


class AxisSummary(ApiModel):
    name: str
    type: str | None = None
    unit: str | None = None


class WindowSummary(ApiModel):
    min: float | None = None
    max: float | None = None
    start: float | None = None
    end: float | None = None


class ChannelSummary(ApiModel):
    name: str
    color: str | None = None
    window: WindowSummary | None = None
    active: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    display_order: int | None = Field(default=None, exclude_if=lambda value: value is None)


class ResolutionLevel(ApiModel):
    path: str
    shape: list[int]
    chunks: list[int]
    shard_shape: list[int] | None = None
    dtype: str
    coordinate_transformations: list[dict[str, object]] = Field(default_factory=list)


class ImageSummary(ApiModel):
    kind: Literal["image"] = "image"
    name: str
    path: str
    axes: list[AxisSummary]
    levels: list[ResolutionLevel]
    channels: list[ChannelSummary]
    auto_contrast: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    grayscale_available: bool = Field(
        default=False,
        exclude_if=lambda value: not value,
        json_schema_extra=_omit_excluded_default,
    )
    ome_zarr_version: str
    zarr_format: Literal[2, 3]


class AcquisitionSummary(ApiModel):
    id: int | str | None = None
    name: str | None = None


class WellSummary(ApiModel):
    row: str
    column: str
    path: str


class PlateSummary(ApiModel):
    kind: Literal["plate"] = "plate"
    name: str
    path: str
    rows: list[str]
    columns: list[str]
    physical_layout: bool | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
        description="Whether the TIMED plate axes describe its verified physical layout.",
    )
    acquisitions: list[AcquisitionSummary]
    wells: list[WellSummary]
    first_image: ImageSummary | None = None
    ome_zarr_version: str
    zarr_format: Literal[2, 3]


DatasetSummary = Annotated[ImageSummary | PlateSummary, Field(discriminator="kind")]


class SitePositionFixSummary(ApiModel):
    grid_x: int
    repaired_timepoints: list[int]


class FieldSummary(ApiModel):
    path: str
    acquisition: int | str | None = None
    site_number: int | None = Field(
        default=None,
        ge=0,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
        description="Stored site number, when known.",
    )
    x_um: float | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
        description="Well-relative X in micrometres, increasing rightward.",
    )
    y_um: float | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
        description="Well-relative Y in micrometres, increasing upward.",
    )
    site_position_fix: SitePositionFixSummary | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )


class WellFieldsResponse(ApiModel):
    well_path: str
    fields: list[FieldSummary]


class AcquisitionChannelSummary(ApiModel):
    name: str


class SiteCornerOffsetsSummary(ApiModel):
    x_mm: float
    y_mm: float


class PlateAcquisitionSummary(ApiModel):
    project_name: str | None = None
    configuration_timestamp: str | None = None
    autofocus_enabled: bool | None = None
    plate_manufacturer: str | None = None
    plate_model: str | None = None
    plate_bottom_offset_mm: float | None = None
    sites_per_well: int | None = None
    site_spacing_x_mm: float | None = None
    site_spacing_y_mm: float | None = None
    site_center_to_corner_mm: SiteCornerOffsetsSummary | None = Field(
        default=None,
        description=(
            "X and Y distances in mm from the centre site to each corner of a five-site layout."
        ),
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )
    timepoint_count: int | None = None
    interval_minutes: float | None = None
    channels: list[AcquisitionChannelSummary] = Field(default_factory=list)


class PlateExperimentSummary(ApiModel):
    plate_id: str
    plate_series: str | None = None
    plate_replicate: int | None = None
    plate_barcode: str | None = None
    project: str | None = None
    experiment_date: str | None = None
    cell_line: str | None = None
    cell_modification: str | None = None
    passage: str | None = None
    seeding_density_cells_per_well: int | None = None
    dye_program: str | None = None
    acquisition: PlateAcquisitionSummary | None = None


class MetadataDetailSummary(ApiModel):
    label: str
    value: str


class PlateMetadataLabels(ApiModel):
    compound: str
    moa: str
    control: str


type WellAnnotationValue = str | int | float | bool | None


class WellAnnotationField(ApiModel):
    key: str
    label: str
    kind: Literal["categorical", "number", "boolean", "text"]
    unit: str | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )
    common_value: WellAnnotationValue = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )


class WellMetadataSummary(ApiModel):
    well: str
    well_type: str | None = None
    cell_line: str | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )
    seeding_density_cells_per_well: int | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )
    has_images: bool | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
        description="Whether the linked plate has image fields for this annotated well.",
    )
    compound: str | None = None
    dose_um: float | None = None
    is_control: bool | None = False
    moa: str | None = None
    target: str | None = None
    pathway: str | None = None
    mechanism_of_action: str | None = None
    details: list[MetadataDetailSummary] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    annotations: dict[str, WellAnnotationValue] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )


class PlateMetadataResponse(ApiModel):
    available: bool
    plate: PlateExperimentSummary | None = None
    wells: list[WellMetadataSummary] = Field(default_factory=list)
    annotation_fields: list[WellAnnotationField] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        json_schema_extra=_omit_excluded_default,
    )
    labels: PlateMetadataLabels | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    category_colors: dict[str, str] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )


MatchMode = Literal["well", "gene", "control"]


class DatasetMatchSummary(ApiModel):
    path: str
    plate_label: str
    cell_line: str
    well: str
    guide: str
    is_control: bool
    well_type: str | None


class DatasetMatchesResponse(ApiModel):
    matches: list[DatasetMatchSummary]


class MaskModelSummary(ApiModel):
    """One segmentation model and whether it covers the plate."""

    model_tag: str
    recipe: str | None
    kinds: list[str]
    frozen: bool
    created_at: str | None
    available: bool
    default: bool


class MaskModelsResponse(ApiModel):
    """A linked dataset's segmentation models; empty when it has none."""

    models: list[MaskModelSummary]


class MaskFieldResponse(ApiModel):
    """One model's object counts for one field: each kind's largest label."""

    model_tag: str
    well: str
    site: int
    counts: dict[str, int]
