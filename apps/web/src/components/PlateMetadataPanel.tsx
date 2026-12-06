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
};

const wellFactKeys = new Set([
  "seeding_density_cells_per_well", "target", "pathway", "mechanism_of_action",
  "target_compound_concentration_uM",
]);

export default function PlateMetadataPanel({
  metadata,
  selectedWell,
  selectedAnnotation,
  hasImages,
  detailsOnly = false,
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
  const fields = annotationFields(metadata);
  const omitMissing = metadata?.labels != null;
  const show = (value: unknown) => !omitMissing || hasValue(value);
  const showPlate = (value: unknown) => opera ? hasValue(value) : show(value);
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
          {well && opera && (
            <div>
              <dt>Cell line</dt>
              <dd>{shown(cellLine)}</dd>
            </div>
          )}
          {well && show(well.compound) && (
            <div>
              <dt>{labels.compound}</dt>
              <dd>{shown(well.compound)}</dd>
            </div>
          )}
          {well && show(well.dose_um) && (
            <div>
              <dt>Dose</dt>
              <dd>{doseLabel(well.dose_um, opera)}</dd>
            </div>
          )}
          {opera && sourceDetail && (
            <div>
              <dt>{sourceField?.label}</dt>
              <dd>{sourceDetail}</dd>
            </div>
          )}
          {well && opera && (
            <div>
              <dt>Control status</dt>
              <dd>{well.is_control === true ? "Control" : well.is_control === false ? "Treated" : "Not specified"}</dd>
            </div>
          )}
          {well && opera && density && (
            <div>
              <dt>{density.label}</dt>
              <dd>{annotationLabel(density, annotationValue(well, density))}</dd>
            </div>
          )}
          {well && !opera && show(well.well_type) && (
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
      {address && !detailsOnly && hasImages === false && <p>No images available</p>}

      {well &&
        (detailsOnly ||
          well.moa ||
          well.target ||
          well.pathway ||
          well.mechanism_of_action ||
          (well.details?.length ?? 0) > 0) && (
          <details>
            <summary>Biological annotation</summary>
            <dl className="status-grid metadata-annotation-grid">
              {detailsOnly && show(well.well_type) && (
                <div>
                  <dt>Treatment type</dt>
                  <dd>
                    {well.is_control && !metadata?.labels
                      ? controlName
                      : shown(well.well_type)}
                  </dd>
                </div>
              )}
              {show(well.moa) && (
                <div>
                  <dt>{opera ? "MoA class" : labels.moa}</dt>
                  <dd>{shown(well.moa)}</dd>
                </div>
              )}
              {opera && biological.map((field) => (
                <div key={field.key}>
                  <dt>{field.label}</dt>
                  <dd>{annotationLabel(field, annotationValue(well, field))}</dd>
                </div>
              ))}
              {!opera && show(well.target) && (
                <div>
                  <dt>Target</dt>
                  <dd>{shown(well.target)}</dd>
                </div>
              )}
              {!opera && show(well.pathway) && (
                <div>
                  <dt>Pathway</dt>
                  <dd>{shown(well.pathway)}</dd>
                </div>
              )}
              {!opera && show(well.mechanism_of_action) && (
                <div>
                  <dt>Mechanism</dt>
                  <dd>{shown(well.mechanism_of_action)}</dd>
                </div>
              )}
              {(well.details ?? [])
                .filter((detail) => detailsOnly || !sourceDetail || detail.label !== "Source concentration (µM)")
                .map((detail) => (
                  <div key={detail.label + "\u0000" + detail.value}>
                    <dt>{detail.label}</dt>
                    <dd>{detail.value}</dd>
                  </div>
                ))}
            </dl>
          </details>
        )}

      {well && additional.length > 0 && (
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
            {showPlate(plate.plate_barcode) && (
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
            {showPlate(plate.cell_line) && (!opera || !well) && (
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
                <dt>Passage</dt>
                <dd>{shown(plate.passage)}</dd>
              </div>
            )}
            {showPlate(plate.seeding_density_cells_per_well) && (!opera || !well) && (
              <div>
                <dt>Seeding density</dt>
                <dd>
                  {plate.seeding_density_cells_per_well == null
                    ? "Not specified"
                    : plate.seeding_density_cells_per_well.toLocaleString() +
                      " cells/well"}
                </dd>
              </div>
            )}
            {showPlate(plate.dye_program) && !commonKeys.has("dye_program") && (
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

      {acquisition && (
        <details>
          <summary>Acquisition</summary>
          <dl className="status-grid metadata-details">
            {(!omitMissing ||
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
            {show(acquisition.timepoint_count) && (
              <div>
                <dt>Time course</dt>
                <dd>
                  {acquisition.timepoint_count == null
                    ? "Not specified"
                    : String(acquisition.timepoint_count) +
                      (acquisition.timepoint_count === 1
                        ? " timepoint"
                        : " timepoints") +
                      (acquisition.interval_minutes == null
                        ? ""
                        : " \u00b7 " +
                          acquisition.interval_minutes.toLocaleString() +
                          " min interval")}
                </dd>
              </div>
            )}
            {show(acquisition.sites_per_well) && (
              <div>
                <dt>Sites per well</dt>
                <dd>{shown(acquisition.sites_per_well)}</dd>
              </div>
            )}
            {(!omitMissing ||
              acquisition.site_spacing_x_mm != null ||
              acquisition.site_spacing_y_mm != null) && (
              <div>
                <dt>Site spacing</dt>
                <dd>
                  {acquisition.site_spacing_x_mm == null
                    ? "Not specified"
                    : acquisition.site_spacing_x_mm.toLocaleString() +
                      " \u00d7 " +
                      shown(acquisition.site_spacing_y_mm) +
                      " mm"}
                </dd>
              </div>
            )}
            {show(acquisition.autofocus_enabled) && (
              <div>
                <dt>Autofocus</dt>
                <dd>{shown(acquisition.autofocus_enabled)}</dd>
              </div>
            )}
            {show(acquisition.plate_bottom_offset_mm) && (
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
              <h4>Enabled channels</h4>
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
