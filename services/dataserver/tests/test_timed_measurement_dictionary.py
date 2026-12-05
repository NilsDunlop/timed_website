from collections import Counter

from timed_dataserver.timed_measurement_dictionary import (
    AREA_SHAPE_FEATURES,
    DECLARATION_DIGEST,
    FEATURE_FAMILIES,
    FEATURES_BY_ID,
    INTENSITY_FEATURES,
    declaration_digest,
)


def test_dictionary_covers_exact_feature_roles_and_orders_intensity() -> None:
    assert DECLARATION_DIGEST == "f1589ac7a9604c19009a6dba64b519e7956e1af27fa90f2b56bc2b9e20bdd73b"
    assert declaration_digest({"unit": "px²", "a": [1, 2]}) == (
        "4f8a76f645b3029b8f15e7310dc6b6ba57e27935b2d98b38310dc7dd1748d5e5"
    )
    assert Counter(feature.family for feature in FEATURES_BY_ID.values()) == {
        "Intensity": 192,
        "AreaShape": 287,
        "RadialDistribution": 164,
        "Texture": 156,
        "Colocalization": 54,
        "Granularity": 48,
        "Neighbors": 10,
        "Organization": 4,
        "Count": 1,
    }
    assert not {"plate", "feature_cell_label", "primary_nucleus_label", "nuclei_in_cell"} & (
        FEATURES_BY_ID.keys()
    )
    assert len({feature.id for feature in INTENSITY_FEATURES}) == 192
    assert [feature.id for feature in INTENSITY_FEATURES[:4]] == [
        "Nuc_Intensity_Mean_DNA",
        "Cell_Intensity_Mean_Actin",
        "Cell_Intensity_Mean_DNA",
        "Cell_Intensity_Mean_Golgi",
    ]
    assert list(dict.fromkeys(feature.subgroup for feature in INTENSITY_FEATURES)) == [
        "Level",
        "Spread",
        "Total signal",
        "Edge",
        "Spatial",
    ]
    assert Counter(feature.format for feature in INTENSITY_FEATURES) == {
        "scaled": 156,
        "integrated": 24,
        "distance": 12,
    }


def test_intensity_regions_have_verified_geometry_and_signal_parameters() -> None:
    nucleus = FEATURES_BY_ID["Nuc_Intensity_Mean_DNA"]
    cytoplasm = FEATURES_BY_ID["Cyto_Intensity_Mean_Actin"]
    golgi = FEATURES_BY_ID["Golgi_Intensity_P90_Actin"]
    assert (nucleus.join_target, nucleus.outline) == ("nucleus", "nucleus")
    assert nucleus.parameters["divisor"] == 65535
    assert nucleus.parameters["wavelength_nm"] == 625
    assert (cytoplasm.join_target, cytoplasm.outline) == ("cell", "cell")
    assert cytoplasm.parameters["mask"] == "Cell mask minus every classical nucleus"
    assert (golgi.join_target, golgi.outline) == ("cell", "cell")
    assert golgi.compartment == "Golgi foreground"
    assert golgi.signal == "Actin"
    assert golgi.parameters["wavelength_nm"] == 505
    assert golgi.parameters["quantile_fraction"] == 0.9
    assert golgi.parameters["otsu_bins"] == 256


def test_area_shape_exposes_exact_declaration_units_and_geometry() -> None:
    assert {feature.id for feature in AREA_SHAPE_FEATURES} == {
        name for name in FEATURES_BY_ID if "_AreaShape_" in name
    }
    assert len(AREA_SHAPE_FEATURES) == 287
    assert list(dict.fromkeys(feature.subgroup for feature in AREA_SHAPE_FEATURES)) == [
        "Size",
        "Shape",
        "Topology",
        "Ratios",
        "Shape descriptors",
    ]
    assert Counter(feature.format for feature in AREA_SHAPE_FEATURES) == {
        "area": 27,
        "distance": 30,
        "number": 165,
        "ratio": 2,
        "count": 3,
        "px^3": 6,
        "px^4": 18,
        "px^5": 18,
        "px^6": 12,
        "px^7": 6,
    }
    assert all(
        feature.join_target == feature.outline
        == ("nucleus" if feature.id.startswith("Nuc_") else "cell")
        for feature in AREA_SHAPE_FEATURES
    )
    assert FEATURES_BY_ID["Nuc_AreaShape_Eccentricity_None"].signal == "None"
    assert FEATURES_BY_ID["Golgi_AreaShape_Area_Golgi"].signal == "Golgi"
    assert FEATURES_BY_ID["Cell_AreaShape_Zernike00_None"].label == "Zernike shape moment (0, 0)"


def test_feature_domains_preserve_zero_large_and_signed_values() -> None:
    mean = FEATURES_BY_ID["Cell_Intensity_Mean_Actin"]
    integrated = FEATURES_BY_ID["Cell_Intensity_Integrated_Actin"]
    displacement = FEATURES_BY_ID["Cell_Intensity_MassDisplacement_Actin"]
    assert mean.accepts(0) and mean.accepts(1)
    assert not mean.accepts(-0.1) and not mean.accepts(1.0001)
    assert integrated.unit == "scaled intensity × px²"
    assert integrated.accepts(2617.4566988349)
    assert displacement.unit == "px" and displacement.accepts(1.9800645503)
    assert not integrated.accepts(-1) and not displacement.accepts(-1)
    for invalid in (None, True, "0.5", float("inf"), float("nan"), 10**1000):
        assert not mean.accepts(invalid)
    area = FEATURES_BY_ID["Golgi_AreaShape_Area_Golgi"]
    assert (area.label, area.unit, area.format) == ("Area", "px²", "area")
    assert area.accepts(2968.5) and not area.accepts(float("inf"))
    assert FEATURES_BY_ID["Cell_AreaShape_InertiaTensor01_None"].accepts(-12.5)
    assert FEATURES_BY_ID["Cell_AreaShape_CentralMoment03_None"].accepts(-1200.0)
    assert FEATURES_BY_ID["Cell_AreaShape_EulerNumber_None"].accepts(-1.5)


def test_all_declared_families_preserve_units_signal_order_and_distinguishing_parameters() -> None:
    assert [(name, len(features)) for name, features in FEATURE_FAMILIES.items()] == [
        ("Intensity", 192),
        ("AreaShape", 287),
        ("RadialDistribution", 164),
        ("Texture", 156),
        ("Colocalization", 54),
        ("Granularity", 48),
        ("Neighbors", 10),
        ("Organization", 4),
        ("Count", 1),
    ]
    ids = [feature.id for features in FEATURE_FAMILIES.values() for feature in features]
    assert len(ids) == 916 and set(ids) == FEATURES_BY_ID.keys()
    ring = FEATURES_BY_ID["Cell_RadialDistribution_FracAtD_DNA_1"]
    later_ring = FEATURES_BY_ID["Cell_RadialDistribution_FracAtD_DNA_4"]
    magnitude = FEATURES_BY_ID["Nuc_RadialDistribution_ZernikeMagnitude11_DNA"]
    assert ring.label != later_ring.label and ring.parameters["ring"] == 1
    assert ring.parameters["rings"] == 4
    assert (ring.signal, ring.format, ring.unit) == ("DNA", "ratio", "ratio")
    assert "magnitude (1, 1)" in magnitude.label
    assert (magnitude.join_target, magnitude.outline, magnitude.format) == (
        "nucleus", "nucleus", "scaled"
    )
    assert magnitude.accepts(1.25)

    offset3 = FEATURES_BY_ID["Cyto_Texture_AngularSecondMoment_Actin_3"]
    offset5 = FEATURES_BY_ID["Cyto_Texture_AngularSecondMoment_Actin_5"]
    assert offset3.label != offset5.label and offset5.parameters["offset_px"] == 5
    assert (offset5.signal, offset5.outline, offset5.unit) == ("Actin", "cell", "dimensionless")
    first = FEATURES_BY_ID["Cell_Colocalization_Manders1_GolgiDNA"]
    second = FEATURES_BY_ID["Cell_Colocalization_Manders2_GolgiDNA"]
    assert first.label != second.label and first.signal == second.signal == "Golgi / DNA"
    assert FEATURES_BY_ID["Cell_Colocalization_Pearson_ActinGolgi"].accepts(-0.5)
    granularity = FEATURES_BY_ID["Cell_Granularity_Spectrum_Actin_1"]
    assert granularity.parameters["step"] == 1 and granularity.unit == "percent"

    neighbors = FEATURES_BY_ID["Cell_Neighbors_WithinRadiusCount_None_100"]
    assert neighbors.signal == "None" and neighbors.parameters["radius_px"] == 100
    assert (neighbors.format, neighbors.unit) == ("count", "count")
    distance = FEATURES_BY_ID["Golgi_Organization_CentroidNucleusDistance_Golgi"]
    radius = FEATURES_BY_ID["Golgi_Organization_RadiusOfGyration_Golgi"]
    assert (distance.format, radius.format) == ("nuclear diameters", "distance")
    fragments = FEATURES_BY_ID["Golgi_Count_Fragments_Golgi"]
    assert fragments.accepts(0) and fragments.accepts(30.5) and not fragments.accepts(None)


def test_display_copy_covers_every_declared_feature_and_keeps_source_definitions() -> None:
    assert len(FEATURES_BY_ID) == 916
    assert all(feature.description and feature.aliases for feature in FEATURES_BY_ID.values())

    contrast = FEATURES_BY_ID["Nuc_Texture_Contrast_DNA_3"]
    contrast5 = FEATURES_BY_ID["Nuc_Texture_Contrast_DNA_5"]
    assert contrast.label == "Contrast (3 px offset)"
    assert contrast5.label == "Contrast (5 px offset)"
    assert contrast.aliases == ("Contrast · 3 px",)
    assert contrast.description == (
        "Measures how much DNA intensity differs between pixel pairs at a 3 px offset in "
        "the primary nucleus. Larger differences contribute more."
    )
    assert contrast.method and all(
        text in contrast.method for text in ("625 nm", "256 gray levels", "four directions")
    )
    assert "whose rounded centroid" in contrast.method
    assert contrast.availability == (
        "Unavailable if the measured region has uniform intensity or the cell has no assigned "
        "primary nucleus."
    )
    assert "Haralick Contrast of 625 nm (DNA)" in contrast.definition
    assert contrast.unit == "dimensionless" and contrast.join_target == "nucleus"

    density = FEATURES_BY_ID["Cell_Neighbors_Density_None_100"]
    assert density.label == "Neighbor density within 100 px"
    assert density.aliases == ("Centroid density within 100 px",)
    assert (density.signal, density.unit) == ("None", "cells/px²")
    assert density.parameters["radius_px"] == 100

    fragments = FEATURES_BY_ID["Golgi_Count_Fragments_Golgi"]
    assert fragments.availability == (
        "Zero when the 405 nm image is available and the cell has no Golgi foreground. "
        "A missing 405 nm image gives no reading."
    )
    assert fragments.accepts(0) and fragments.accepts(1.5) and not fragments.accepts(None)
