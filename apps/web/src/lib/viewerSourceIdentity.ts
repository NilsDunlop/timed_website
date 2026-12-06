import { siteIdFromPath, wellIdFromPath } from "./fieldPath";
import {
  doseLabel,
  findWellMetadata,
  hasOperaAnnotations,
  metadataLabels,
  wellCellLine,
} from "./plateMetadata";
import type { ViewerSourceState } from "./viewerSources";

const OPERA_PLATE_LABELS = new Map([
  ["U2OS_48h_JUMP_CPDs", "P1.U2OS"],
  ["OVCAR_48h_JUMP_CPDs", "P1.OVCAR"],
]);

export type ViewerSourceIdentity = {
  compoundLabel: string;
  compound: string;
  concentration: string | null;
  cellLine: string | null;
  well: string;
  site: string;
  plate: string;
};

export function viewerSourceIdentity(source: ViewerSourceState): ViewerSourceIdentity {
  const wellId = wellIdFromPath(source.path);
  const well = findWellMetadata(source.metadata, wellId);
  const labels = metadataLabels(source.metadata);
  const exactDose = hasOperaAnnotations(source.metadata);
  const plateId = source.metadata?.plate?.plate_id?.trim() || "Not specified";
  const cellLine = exactDose || well?.cell_line?.trim()
    ? wellCellLine(source.metadata, well)
    : null;
  return {
    compoundLabel: labels.compound,
    compound:
      well?.compound?.trim() ||
      (well?.is_control ? labels.control : "Not specified"),
    concentration:
      (source.metadata?.labels || exactDose) && well?.dose_um == null
        ? null
        : doseLabel(well?.dose_um, exactDose),
    cellLine: cellLine && cellLine !== plateId ? cellLine : null,
    well: wellId ?? "Not specified",
    site: siteIdFromPath(source.path) ?? "Not specified",
    plate: OPERA_PLATE_LABELS.get(plateId) ?? plateId,
  };
}
