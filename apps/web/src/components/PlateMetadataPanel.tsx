import {
  annotationFields,
  annotationLabel,
  annotationValue,
  canonicalWellAddress,
  doseLabel,
  findWellMetadata,
  hasOperaAnnotations,
  hasValue,
  metadataLabels,
  METADATA_ONLY_LABEL,
  NO_MOA_CLASS_LABEL,
  operaPlateLabel,
  shown,
  wellCellLine,
  type PlateMetadata,
  type WellMetadata,
} from "../lib/plateMetadata";

type Props = {
  metadata: PlateMetadata | null;
  selectedWell?: string;
  selectedAnnotation?: WellMetadata | null;
  hasImages?: boolean;
  detailsOnly?: boolean;
  presentation?: "data";
};

const wellFactKeys = new Set([
  "seeding_density_cells_per_well", "target", "pathway", "mechanism_of_action",
  "target_compound_concentration_uM",
]);

function cornerLayoutLabel(x: number, y: number): string {
  const xMm = x.toLocaleString(undefined, { maximumFractionDigits: 6 });
  const yMm = y.toLocaleString(undefined, { maximumFractionDigits: 6 });
  const offset = x === y ? `${xMm} mm along each axis` : `${xMm} mm along X and ${yMm} mm along Y`;
  return `Centre and four corners · ${offset} from centre to corner`;
}

export default function PlateMetadataPanel({
  metadata,
  selectedWell,
  selectedAnnotation,
  hasImages,
  detailsOnly = false,
  presentation,
}: Props) {
  const plate = metadata?.available ? metadata.plate : null;
  const acquisition = plate?.acquisition;
  const well = selectedAnnotation === undefined
    ? findWellMetadata(metadata, selectedWell)
    : selectedAnnotation;
  const address = well?.well ?? (selectedWell && canonicalWellAddress(selectedWell));
  if ((!plate && !address) || (detailsOnly && !plate)) return null;

  const labels = metadataLabels(metadata);
  const opera = hasOperaAnnotations(metadata);
  const data = presentation === "data";
  // Data presents the documented well facts and the typed plate summary.
  const fields = data ? [] : annotationFields(metadata);
  const omitMissing = data || metadata?.labels != null;
  const show = (value: unknown) => !omitMissing || hasValue(value);
  const showPlate = (value: unknown) => opera ? hasValue(value) : show(value);
  const showIdentifier = (value: string | null | undefined) =>
    showPlate(value) && (!data || value?.trim().toUpperCase() !== "NONE");
  const controlName = metadata?.labels?.control ?? "Solvent control";
  const cellLine = wellCellLine(metadata, well);
  const sourceField = fields.find((field) => field.key === "target_compound_concentration_uM");
  const sourceConcentration = well && sourceField ? annotationValue(well, sourceField) : null;
  const sourceDetail = well && sourceField && hasValue(sourceConcentration) &&
    sourceConcentration !== well.dose_um ? annotationLabel(sourceField, sourceConcentration) : null;
  const additional = well ? fields.filter((field) => !wellFactKeys.has(field.key) &&
    !hasValue(field.common_value) && hasValue(annotationValue(well, field))) : [];
  const common = fields.filter((field) => hasValue(field.common_value) &&
    field.key !== "target_compound_concentration_uM");
  const commonKeys = new Set(common.map((field) => field.key));
  const biological = fields.filter((field) =>
    field.key === "target" || field.key === "pathway" || field.key === "mechanism_of_action");
  const density = fields.find((field) => field.key === "seeding_density_cells_per_well");
  const densityValue = well && density ? annotationValue(well, density) : null;
  const selectedCellLine = data && (opera || hasValue(well?.cell_line)) ? cellLine : undefined;
  const wellPassage = well?.annotations?.passage;
  const wellDensity = well?.seeding_density_cells_per_well;
  const compound = well && show(well.compound) ? shown(well.compound) : null;
  const dose = well && show(well.dose_um) ? doseLabel(well.dose_um, opera) : null;
  const wellDetails = data ? [] : (well?.details ?? []).filter((detail) =>
    detailsOnly || !sourceDetail || detail.label !== "Source concentration (µM)");
  const showTreatmentType = well && (data ? hasValue(well.well_type) : detailsOnly && show(well.well_type));
  const showBiological = well && (detailsOnly ||
    showTreatmentType || hasValue(well.moa) ||
    hasValue(well.target) || hasValue(well.pathway) || hasValue(well.mechanism_of_action) ||
    (!data && (well.details?.length ?? 0) > 0));
  const operaAcquisition = opera || operaPlateLabel(plate?.plate_id ?? "") != null;
  const omitAcquisitionRows = omitMissing || operaAcquisition;
  const showAcquisitionValue = (value: unknown) => !omitAcquisitionRows || hasValue(value);
  const siteSpacingX = acquisition?.site_spacing_x_mm;
  const siteSpacingY = acquisition?.site_spacing_y_mm;
  const cornerOffsets = acquisition?.site_center_to_corner_mm;
  const interval = acquisition?.interval_minutes;
  const intervalLabel = interval == null ? null : operaAcquisition
    ? `${interval.toLocaleString(undefined, { maximumSignificantDigits: 3 })} min median interval`
    : `${interval.toLocaleString()} min interval`;
  const showAcquisition = acquisition && (!(data || operaAcquisition) || [
    acquisition.plate_manufacturer,
    acquisition.plate_model,
    acquisition.timepoint_count,
    interval,
    acquisition.sites_per_well,
    siteSpacingX,
    siteSpacingY,
    cornerOffsets,
    acquisition.autofocus_enabled,
    acquisition.plate_bottom_offset_mm,
  ].some(hasValue) || Boolean(acquisition.channels?.length));

  return (
    <section
      className={
        "subpanel metadata-panel stack" +
        (detailsOnly ? " metadata-panel-details-only" : "")
      }
      data-testid="plate-metadata"
      aria-label="Experiment metadata"
    >
      {!detailsOnly && (
        <div>
          <p className="eyebrow">Experiment metadata</p>
          <h3>{address ? "Plate and well information" : "Plate information"}</h3>
        </div>
      )}

      {address && !detailsOnly && (
        <dl className="status-grid well-metadata-grid">
          <div>
            <dt>Well</dt>
            <dd>{address}</dd>
          </div>
          {well && (data ? hasValue(selectedCellLine) : opera) && (
            <div>
              <dt>Cell line</dt>
              <dd>{shown(data ? selectedCellLine : cellLine)}</dd>
            </div>
          )}
          {data && (compound || dose) && (
            <div>
              <dt>
                {compound && dose ? `${labels.compound} and dose` : compound ? labels.compound : "Dose"}
              </dt>
              <dd>{[compound, dose].filter(Boolean).join(" · ")}</dd>
            </div>
          )}
          {!data && compound && (
            <div>
              <dt>{labels.compound}</dt>
              <dd>{compound}</dd>
            </div>
          )}
          {!data && dose && (
            <div>
              <dt>Dose</dt>
              <dd>{dose}</dd>
            </div>
          )}
          {!data && opera && sourceDetail && (
            <div>
              <dt>{sourceField?.label}</dt>
              <dd>{sourceDetail}</dd>
            </div>
          )}
          {well && (data ? well.is_control != null : opera) && (
            <div>
              <dt>Control status</dt>
              <dd>{well.is_control === true ? "Control" : well.is_control === false ? "Treated" : "Not specified"}</dd>
            </div>
          )}
          {data && well && opera && !hasValue(well.moa) && well.is_control === false && (
            <div>
              <dt>MoA class</dt>
              <dd>{NO_MOA_CLASS_LABEL}</dd>
            </div>
          )}
          {data && hasValue(wellPassage) && wellPassage !== plate?.passage && (
            <div>
              <dt>Well passage</dt>
              <dd>{shown(wellPassage)}</dd>
            </div>
          )}
          {data && wellDensity != null && wellDensity !== plate?.seeding_density_cells_per_well && (
            <div>
              <dt>Well seeding density</dt>
              <dd>{wellDensity.toLocaleString()} cells/well</dd>
            </div>
          )}
          {!data && well && opera && density && (
            <div>
              <dt>{density.label}</dt>
              <dd>{annotationLabel(density, densityValue)}</dd>
            </div>
          )}
          {!data && well && !opera && show(well.well_type) && (
            <div>
              <dt>Type</dt>
              <dd>
                {well.is_control && !metadata?.labels
                  ? controlName
                  : shown(well.well_type)}
              </dd>
            </div>
          )}
        </dl>
      )}

      {address && !detailsOnly && !well && <p className="muted">Annotation unavailable</p>}
      {address && !detailsOnly && hasImages === false && (data ? (
        <p><strong>{METADATA_ONLY_LABEL}</strong> · <span>No images available</span></p>
      ) : <p>No images available</p>)}

      {well &&
        showBiological && (
          <details>
            <summary>Biological annotation</summary>
            <dl className="status-grid metadata-annotation-grid">
              {showTreatmentType && (
                <div>
                  <dt>Treatment type</dt>
                  <dd>
                    {!data && well.is_control && !metadata?.labels
                      ? controlName
                      : shown(well.well_type)}
                  </dd>
                </div>
              )}
              {show(well.moa) && (
                <div>
                  <dt>{data || opera ? "MoA class" : labels.moa}</dt>
                  <dd>{shown(well.moa)}</dd>
                </div>
              )}
              {opera && biological.map((field) => (
                <div key={field.key}>
                  <dt>{field.label}</dt>
                  <dd>{annotationLabel(field, annotationValue(well, field))}</dd>
                </div>
              ))}
              {(data || !opera) && show(well.target) && (
                <div>
                  <dt>Target</dt>
                  <dd>{shown(well.target)}</dd>
                </div>
              )}
              {(data || !opera) && show(well.pathway) && (
                <div>
                  <dt>Pathway</dt>
                  <dd>{shown(well.pathway)}</dd>
                </div>
              )}
              {(data || !opera) && show(well.mechanism_of_action) && (
                <div>
                  <dt>{data ? "Mechanism of action" : "Mechanism"}</dt>
                  <dd>{shown(well.mechanism_of_action)}</dd>
                </div>
              )}
              {wellDetails.map((detail) => (
                <div key={detail.label + "\u0000" + detail.value}>
                  <dt>{detail.label}</dt>
                  <dd>{detail.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}

      {!data && well && additional.length > 0 && (
        <details>
          <summary>Additional annotations</summary>
          <dl className="status-grid metadata-details">
            {additional.map((field) => (
              <div key={field.key}>
                <dt>{field.label}</dt>
                <dd>{annotationLabel(field, annotationValue(well, field))}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}

      {plate && (
        <details>
          <summary>Plate and experiment</summary>
          <dl className="status-grid metadata-details">
            <div>
              <dt>Plate</dt>
              <dd>{plate.plate_id}</dd>
            </div>
            {showPlate(plate.project ?? acquisition?.project_name) && (
              <div>
                <dt>Project</dt>
                <dd>{shown(plate.project ?? acquisition?.project_name)}</dd>
              </div>
            )}
            {((!omitMissing && !opera) ||
              hasValue(plate.plate_series) ||
              plate.plate_replicate != null) && (
              <div>
                <dt>Series and replicate</dt>
                <dd>
                  {[
                    plate.plate_series,
                    plate.plate_replicate == null
                      ? null
                      : "replicate " + String(plate.plate_replicate),
                  ]
                    .filter((value) => value != null)
                    .join(" \u00b7 ") || "Not specified"}
                </dd>
              </div>
            )}
            {showIdentifier(plate.plate_barcode) && (
              <div>
                <dt>Barcode</dt>
                <dd>{shown(plate.plate_barcode)}</dd>
              </div>
            )}
            {showPlate(plate.experiment_date) && (
              <div>
                <dt>Experiment date</dt>
                <dd>{shown(plate.experiment_date)}</dd>
              </div>
            )}
            {showPlate(plate.cell_line) && (!opera || !well) && !selectedCellLine && (
              <div>
                <dt>Cell line</dt>
                <dd>{shown(plate.cell_line)}</dd>
              </div>
            )}
            {showPlate(plate.cell_modification) && !commonKeys.has("cell_modification") && (
              <div>
                <dt>Cell modification</dt>
                <dd>{shown(plate.cell_modification)}</dd>
              </div>
            )}
            {showPlate(plate.passage) && !commonKeys.has("passage") && (
              <div>
                <dt>{data ? "Plate passage" : "Passage"}</dt>
                <dd>{shown(plate.passage)}</dd>
              </div>
            )}
            {showPlate(plate.seeding_density_cells_per_well) && (data || !opera || !well) && (
              <div>
                <dt>{data ? "Plate seeding density" : "Seeding density"}</dt>
                <dd>
                  {plate.seeding_density_cells_per_well == null
                    ? "Not specified"
                    : plate.seeding_density_cells_per_well.toLocaleString() +
                      " cells/well"}
                </dd>
              </div>
            )}
            {showIdentifier(plate.dye_program) && !commonKeys.has("dye_program") && (
              <div>
                <dt>Dye program</dt>
                <dd>{shown(plate.dye_program)}</dd>
              </div>
            )}
            {common.map((field) => (
              <div key={field.key}>
                <dt>{field.label}</dt>
                <dd>{annotationLabel(field, field.common_value)}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}

      {acquisition && showAcquisition && (
        <details>
          <summary>Acquisition</summary>
          <dl className="status-grid metadata-details">
            {(!omitAcquisitionRows ||
              hasValue(acquisition.plate_manufacturer) ||
              hasValue(acquisition.plate_model)) && (
              <div>
                <dt>Plate model</dt>
                <dd>
                  {[acquisition.plate_manufacturer, acquisition.plate_model]
                    .filter(Boolean)
                    .join(" \u00b7 ") || "Not specified"}
                </dd>
              </div>
            )}
            {(showAcquisitionValue(acquisition.timepoint_count) || intervalLabel != null) && (
              <div>
                <dt>Time course</dt>
                <dd>
                  {acquisition.timepoint_count == null
                    ? intervalLabel ?? "Not specified"
                    : String(acquisition.timepoint_count) +
                      (acquisition.timepoint_count === 1
                        ? " timepoint"
                        : " timepoints") +
                      (intervalLabel == null ? "" : " · " + intervalLabel)}
                </dd>
              </div>
            )}
            {showAcquisitionValue(acquisition.sites_per_well) && (
              <div>
                <dt>Sites per well</dt>
                <dd>{shown(acquisition.sites_per_well)}</dd>
              </div>
            )}
            {cornerOffsets && (
              <div>
                <dt>Site layout</dt>
                <dd>{cornerLayoutLabel(cornerOffsets.x_mm, cornerOffsets.y_mm)}</dd>
              </div>
            )}
            {(!omitAcquisitionRows || siteSpacingX != null || siteSpacingY != null) && (
              <div>
                <dt>Site spacing</dt>
                <dd>
                  {siteSpacingX != null && siteSpacingY != null
                    ? `${siteSpacingX.toLocaleString()} × ${siteSpacingY.toLocaleString()} mm`
                    : siteSpacingX != null ? `${siteSpacingX.toLocaleString()} mm along X`
                    : siteSpacingY != null ? `${siteSpacingY.toLocaleString()} mm along Y`
                    : "Not specified"}
                </dd>
              </div>
            )}
            {showAcquisitionValue(acquisition.autofocus_enabled) && (
              <div>
                <dt>Autofocus</dt>
                <dd>{shown(acquisition.autofocus_enabled)}</dd>
              </div>
            )}
            {showAcquisitionValue(acquisition.plate_bottom_offset_mm) && (
              <div>
                <dt>Bottom offset</dt>
                <dd>
                  {acquisition.plate_bottom_offset_mm == null
                    ? "Not specified"
                    : acquisition.plate_bottom_offset_mm.toLocaleString() + " mm"}
                </dd>
              </div>
            )}
          </dl>

          {acquisition.channels && acquisition.channels.length > 0 && (
            <div>
              <h4>{operaAcquisition ? "Recorded channels" : "Enabled channels"}</h4>
              <ul className="metadata-channel-list">
                {acquisition.channels.map((channel) => (
                  <li key={channel.name}>{channel.name}</li>
                ))}
              </ul>
            </div>
          )}
        </details>
      )}
    </section>
  );
}
