"""Describe and normalize Opera annotations beyond the first-class plate and well fields."""

from __future__ import annotations

import math
import re

from .models import WellAnnotationField, WellAnnotationValue

OPERA_ANNOTATION_FIELDS = tuple(
    WellAnnotationField(key=key, label=label, kind=kind, unit=unit)
    for key, label, kind, unit in (
        ("source_file", "Source file", "text", None),
        ("cell_modification", "Cell modification", "categorical", None),
        ("passage", "Passage", "categorical", None),
        ("viability_percent", "Viability", "number", "%"),
        ("cell_group", "Cell group", "categorical", None),
        ("working_concentration_cells_per_mL", "Working concentration", "number", "cells/mL"),
        ("cell_dispense_volume_uL", "Cell dispense volume", "number", "µL"),
        ("dye_program", "Dye program", "categorical", None),
        ("seeding_to_compound_addition_time", "Seeding to compound addition", "number", "h"),
        ("seeding_to_imaging_time", "Seeding to imaging", "number", "h"),
        ("imaging_duration", "Imaging duration", "number", "h"),
        ("dose_level", "Dose level", "categorical", None),
        ("target_compound_concentration_uM", "Source concentration", "number", "µM"),
        ("compound_stock_concentration_mM", "Compound stock concentration", "number", "mM"),
        ("source_plate_concentration_mM", "Source plate concentration", "number", "mM"),
        ("dispensed_volume_uL", "Dispensed volume", "number", "µL"),
        ("final_well_volume_uL", "Final well volume", "number", "µL"),
        ("solvent", "Solvent", "categorical", None),
        ("dmso_pct", "DMSO fraction", "number", "%"),
        ("mce_product_name", "MCE product name", "text", None),
        ("synonyms", "Synonyms", "text", None),
        ("cas_number", "CAS number", "text", None),
        ("lot_number", "Lot number", "text", None),
        ("vendor", "Vendor", "categorical", None),
        ("mce_catalog", "MCE catalogue number", "text", None),
        ("selleck_catalog", "Selleck catalogue number", "text", None),
        ("source_rack", "Source rack", "text", None),
        ("source_well", "Source well", "text", None),
        ("smiles", "SMILES", "text", None),
        ("smiles_canonical", "Canonical SMILES", "text", None),
        ("inchikey", "InChIKey", "text", None),
        ("formula", "Molecular formula", "text", None),
        ("mw_g_per_mol", "Molecular weight", "number", "g/mol"),
        ("saltdata", "Salt data", "text", None),
        ("alogp", "ALogP", "number", None),
        ("hba", "Hydrogen bond acceptors", "number", None),
        ("hbd", "Hydrogen bond donors", "number", None),
        ("aromatic_rings", "Aromatic rings", "number", None),
        ("ro5_violations", "Rule of five violations", "number", None),
        ("solubility", "Solubility", "text", None),
        ("biological_activity", "Biological activity", "text", None),
        ("action_type", "Action type", "categorical", None),
        ("target_chembl_id", "Target ChEMBL ID", "text", None),
        ("target_description", "Target description", "text", None),
        ("uniprot_id", "UniProt ID", "text", None),
        ("ec_numbers", "EC numbers", "text", None),
        ("protein_hierarchy", "Protein hierarchy", "text", None),
        ("chembl_id", "ChEMBL ID", "text", None),
        ("surechembl_id", "SureChEMBL ID", "text", None),
        ("max_phase", "Maximum clinical phase", "number", None),
        ("first_approval", "First approval year", "number", None),
        ("therapeutic_flag", "Therapeutic flag", "boolean", None),
        ("withdrawn_flag", "Withdrawn flag", "boolean", None),
        ("clinical_information", "Clinical information", "text", None),
        ("research_area", "Research area", "text", None),
        ("url", "Source URL", "text", None),
    )
)


def _annotation_value(field: WellAnnotationField, value: object) -> WellAnnotationValue:
    if isinstance(value, str):
        value = value.strip() or None
    if value is None or isinstance(value, float) and not math.isfinite(value):
        return None

    if field.kind == "boolean":
        if not isinstance(value, bool):
            raise ValueError(f"{field.key} must be a boolean")
        return value

    if field.kind == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            raise ValueError(f"{field.key} must be numeric")
        if isinstance(value, str):
            if field.unit == "h":
                value = re.sub(r"\s*(?:h|hours?)$", "", value, flags=re.IGNORECASE)
            try:
                value = float(value)
            except ValueError as exc:
                raise ValueError(f"{field.key} must be numeric") from exc
        return value if math.isfinite(value) else None

    # Arrow represents some catalog identifiers, such as SureChEMBL IDs, as floats.
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    text = str(value)
    if field.key == "source_file":
        return text.replace("\\", "/").rsplit("/", 1)[-1] or None
    return text


def opera_annotation_values(
    rows: list[dict[str, object]],
) -> tuple[list[WellAnnotationField], list[dict[str, WellAnnotationValue]]]:
    """Skip empty fields and store values common to all annotated wells once."""
    fields = []
    annotations: list[dict[str, WellAnnotationValue]] = [{} for _ in rows]
    for field in OPERA_ANNOTATION_FIELDS:
        values = [_annotation_value(field, row.get(field.key)) for row in rows]
        if not any(value is not None for value in values):
            continue
        first = values[0]
        if first is not None and all(value == first for value in values):
            fields.append(field.model_copy(update={"common_value": first}))
            continue
        fields.append(field)
        for annotation, value in zip(annotations, values, strict=True):
            if value is not None:
                annotation[field.key] = value
    return fields, annotations
