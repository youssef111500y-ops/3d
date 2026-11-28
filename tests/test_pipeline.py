"""Backend tests on the real Research Dataset 008 (data/dicom/008, data/annotations/008).
Run from the project root:  python -m pytest -q tests
"""
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import dicom_processing as dp  # noqa: E402

DICOM = ROOT / "data" / "dicom" / "008"
ANN = ROOT / "data" / "annotations" / "008"
pytestmark = pytest.mark.skipif(not DICOM.is_dir(), reason="dataset 008 not present")


@pytest.fixture(scope="module")
def vol():
    return dp.read_series_folder(str(DICOM))


@pytest.fixture(scope="module")
def refs(vol):
    paths = sorted(ANN.glob("*.stl"))
    return paths, dp.reference_info(vol, paths)


def test_metadata(vol):
    assert vol.size_xyz == (512, 512, 311)
    assert np.allclose(vol.spacing, [0.529296875, 0.529296875, 0.7])
    assert vol.modality == "CT" and vol.file_count == 311


def test_voxel_physical_roundtrip(vol):
    ijk = np.array([[0, 0, 0], [511, 511, 310], [312, 221, 200]], float)
    assert np.allclose(vol.physical_to_index(vol.index_to_physical(ijk)), ijk, atol=1e-6)
    # axis order check: x index moves along physical x, z index along physical z
    p0, p1 = vol.index_to_physical([0, 0, 0]), vol.index_to_physical([1, 0, 0])
    assert abs((p1 - p0)[0] - vol.spacing[0]) < 1e-9 and abs((p1 - p0)[1]) < 1e-9


def test_seed_validation(vol):
    with pytest.raises(dp.PipelineError):
        dp.segment(vol, [9999, 0, 0], dp.SegmentSettings())
    with pytest.raises(dp.PipelineError):
        dp.segment(vol, [200, 150, 250], dp.SegmentSettings())  # soft tissue/air region, not lumen
    with pytest.raises(dp.PipelineError):
        dp.SegmentSettings(lower=500, upper=100).validate()


def test_reference_registration_is_checked(refs):
    _, infos = refs
    for i in infos:
        assert i["inside_volume"] and i["units_plausible_mm"]
        assert i["registration"]["supported"]  # enclosed voxels are bright lumen
        assert i["enclosed_median_intensity"] > i["surrounding_median_intensity"] + 150


@pytest.mark.parametrize("n", [0, 1])
def test_segmentation_mesh_and_reference(vol, refs, n):
    paths, infos = refs
    s = dp.SegmentSettings()
    r = dp.segment(vol, infos[n]["centroid_index_xyz"], s)
    data = dp.build_mesh(vol, r, s)
    st = r.stats
    assert st["volume_ml"] < 5            # a sac/vessel segment, not a skull-base blob
    assert st["mesh_size_bytes"] < 6e6    # was 455 MB before
    assert st["mesh_triangles"] <= s.target_triangles
    # valid VTP read back by VTK
    import vtk
    rd = vtk.vtkXMLPolyDataReader()
    rd.SetReadFromInputString(True)
    rd.SetInputString(data)
    rd.Update()
    out = rd.GetOutput()
    assert out.GetNumberOfPolys() == st["mesh_triangles"]
    b = out.GetBounds()
    vmin, vmax = vol.bounds_physical()
    assert b[0] >= vmin[0] and b[1] <= vmax[0] and b[2] >= vmin[1] and b[3] <= vmax[1] and b[4] >= vmin[2] and b[5] <= vmax[2]
    # mesh sits on the reference sac in physical space
    c = dp.compare_with_reference(vol, r, paths[n], infos[n])
    assert c["computed"] and c["reference_recall"] > 0.5 and c["ref_to_seg_p95_mm"] < 3.0


def test_unregistered_reference_not_compared(vol, refs):
    paths, infos = refs
    s = dp.SegmentSettings()
    r = dp.segment(vol, infos[0]["centroid_index_xyz"], s)
    bad = dict(infos[0])
    bad["registration"] = {"supported": False, "reason": "forced"}
    assert dp.compare_with_reference(vol, r, paths[0], bad)["computed"] is False


@pytest.mark.parametrize("n,min_dice", [(0, 0.8), (1, 0.65)])
def test_sac_candidate_vs_reference(vol, refs, n, min_dice):
    paths, infos = refs
    s = dp.SegmentSettings(threshold_fraction=0.4, homogeneity=0.15)
    r = dp.segment(vol, infos[n]["centroid_index_xyz"], s)
    sac, info = dp.isolate_sac(vol, r, infos[n]["centroid_index_xyz"])
    assert sac is not None and info["volume_ml"] > 0.05
    m = dp.sac_vs_reference(vol, sac, r.offset, paths[n], infos[n])
    assert m["computed"] and m["dice"] >= min_dice
    # not the same structure -> must not be scored
    other = dp.sac_vs_reference(vol, sac, r.offset, paths[1 - n], infos[1 - n])
    assert other["computed"] is False
