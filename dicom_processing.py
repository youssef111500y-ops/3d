"""DICOM loading, vessel segmentation and surface extraction.

This module holds the processing logic. dicom_api.py only exposes it over HTTP.

Conventions (read before editing):
  * NumPy arrays from SimpleITK are indexed [z, y, x].
  * Every public function that takes a seed or voxel index uses (x, y, z) order.
  * Physical (patient/LPS, mm) = origin + D @ (index_xyz * spacing_xyz),
    where D is the 3x3 direction matrix reported by SimpleITK.
  * Segmentation is a research prototype. A valid mesh does not prove that
    the anatomy is right. Every result carries measurable checks and warnings.
"""
from __future__ import annotations

import base64
import re
import shutil
import struct
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Optional

import numpy as np
import SimpleITK as sitk
from PIL import Image
from scipy import ndimage as ndi


class PipelineError(Exception):
    """Error with a message that is safe and useful to show to the user."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


# --------------------------------------------------------------------------
# Volume + coordinate handling
# --------------------------------------------------------------------------

@dataclass
class Volume:
    array: np.ndarray            # int16/float32, shape (z, y, x)
    spacing: np.ndarray          # (sx, sy, sz) mm
    origin: np.ndarray           # (ox, oy, oz) mm
    direction: np.ndarray        # 3x3
    series_uid: str = ""
    modality: str = ""
    description: str = ""
    file_count: int = 0

    @property
    def size_xyz(self):
        z, y, x = self.array.shape
        return (x, y, z)

    def index_to_physical(self, ijk_xyz) -> np.ndarray:
        ijk = np.asarray(ijk_xyz, dtype=float)
        return self.origin + (ijk * self.spacing) @ self.direction.T

    def physical_to_index(self, xyz_mm) -> np.ndarray:
        p = np.asarray(xyz_mm, dtype=float) - self.origin
        return (p @ self.direction) / self.spacing

    def inside(self, seed) -> bool:
        x, y, z = seed
        sx, sy, sz = self.size_xyz
        return 0 <= x < sx and 0 <= y < sy and 0 <= z < sz

    def bounds_physical(self):
        sx, sy, sz = self.size_xyz
        corners = np.array([[i, j, k] for i in (0, sx - 1) for j in (0, sy - 1) for k in (0, sz - 1)])
        phys = self.index_to_physical(corners)
        return phys.min(0), phys.max(0)

    @property
    def is_ct(self) -> bool:
        return self.modality.upper() == "CT"


def read_series_folder(folder: str) -> Volume:
    """Read the largest DICOM series in a folder. Slices are sorted by position."""
    ids = sitk.ImageSeriesReader.GetGDCMSeriesIDs(folder)
    if not ids:
        raise PipelineError("No readable DICOM series was found in the selected files.")
    best = None
    for sid in ids:
        names = sitk.ImageSeriesReader.GetGDCMSeriesFileNames(folder, sid)
        if best is None or len(names) > len(best[1]):
            best = (sid, names)
    sid, names = best
    if len(names) < 3:
        raise PipelineError(
            f"The largest DICOM series has only {len(names)} slice(s). A 3D volume needs at least 3."
        )
    reader = sitk.ImageSeriesReader()
    reader.SetFileNames(names)
    reader.MetaDataDictionaryArrayUpdateOn()
    reader.LoadPrivateTagsOff()
    try:
        image = reader.Execute()
    except RuntimeError as exc:
        raise PipelineError(f"DICOM series could not be read: {exc}")

    def meta(key):
        try:
            return reader.GetMetaData(0, key).strip()
        except Exception:
            return ""

    array = sitk.GetArrayFromImage(image)
    if array.ndim != 3 or min(array.shape) < 3:
        raise PipelineError("The DICOM volume dimensions are invalid.")
    if array.dtype not in (np.int16, np.float32):
        array = array.astype(np.float32) if array.dtype.kind == "f" else array.astype(np.int16)
    return Volume(
        array=array,
        spacing=np.array(image.GetSpacing(), dtype=float),
        origin=np.array(image.GetOrigin(), dtype=float),
        direction=np.array(image.GetDirection(), dtype=float).reshape(3, 3),
        series_uid=sid,
        modality=meta("0008|0060"),
        description=meta("0008|103e"),
        file_count=len(names),
    )


# --------------------------------------------------------------------------
# Sessions (in-memory volumes with expiry and temp-file cleanup)
# --------------------------------------------------------------------------

@dataclass
class Session:
    token: str
    volume: Volume
    folder: Optional[str] = None         # temp folder holding uploaded files
    case_id: Optional[str] = None
    created: float = field(default_factory=time.time)
    touched: float = field(default_factory=time.time)
    result: Optional["SegmentationResult"] = None


class SessionStore:
    def __init__(self, ttl_seconds=3600, max_sessions=3):
        self.ttl = ttl_seconds
        self.max = max_sessions
        self._items: dict[str, Session] = {}
        self._lock = threading.Lock()

    def add(self, volume, folder=None, case_id=None) -> Session:
        with self._lock:
            self._purge_locked()
            while len(self._items) >= self.max:
                oldest = min(self._items.values(), key=lambda s: s.touched)
                self._drop_locked(oldest.token)
            session = Session(token=str(uuid.uuid4()), volume=volume, folder=folder, case_id=case_id)
            self._items[session.token] = session
            return session

    def get(self, token: str) -> Session:
        with self._lock:
            self._purge_locked()
            s = self._items.get(token)
            if not s:
                raise PipelineError("The DICOM session expired. Load the series again.", 404)
            s.touched = time.time()
            return s

    def drop(self, token):
        with self._lock:
            self._drop_locked(token)

    def clear(self):
        with self._lock:
            for t in list(self._items):
                self._drop_locked(t)

    def _drop_locked(self, token):
        s = self._items.pop(token, None)
        if s and s.folder:
            shutil.rmtree(s.folder, ignore_errors=True)

    def _purge_locked(self):
        now = time.time()
        for t, s in list(self._items.items()):
            if now - s.touched > self.ttl:
                self._drop_locked(t)


def new_temp_folder() -> str:
    return tempfile.mkdtemp(prefix="aneurysm_dicom_")


# --------------------------------------------------------------------------
# Slices for display
# --------------------------------------------------------------------------

PLANES = ("axial", "coronal", "sagittal")


def plane_count(vol: Volume, plane: str) -> int:
    sx, sy, sz = vol.size_xyz
    return {"axial": sz, "coronal": sy, "sagittal": sx}[plane]


def default_window(vol: Volume):
    """Window from the data (1st-99th percentile of a subsample), not a fixed CT preset."""
    sample = vol.array[:: max(1, vol.array.shape[0] // 40), ::4, ::4].astype(np.float32)
    lo, hi = np.percentile(sample, [1, 99.5])
    if vol.is_ct:
        lo, hi = max(lo, -200), min(hi, 1200)  # soft tissue + contrast + some bone
        if hi <= lo:
            lo, hi = -200, 1200
    if hi <= lo:
        hi = lo + 1
    return float((hi + lo) / 2), float(hi - lo)


def extract_plane(vol: Volume, plane: str, index: int) -> np.ndarray:
    """2D array whose columns/rows map directly to the click mapping in the UI:
    axial:    col = x, row = y
    coronal:  col = x, row = (nz-1) - z   (superior at top)
    sagittal: col = y, row = (nz-1) - z
    """
    if plane not in PLANES:
        raise PipelineError(f"Unknown plane '{plane}'.")
    n = plane_count(vol, plane)
    if not 0 <= index < n:
        raise PipelineError(f"Slice index {index} is outside 0..{n - 1}.")
    if plane == "axial":
        return vol.array[index]
    if plane == "coronal":
        return vol.array[::-1, index, :]
    return vol.array[::-1, :, index]


def plane_aspect(vol: Volume, plane: str) -> float:
    """height/width of the displayed image in millimetres."""
    sx, sy, sz = vol.spacing
    nx, ny, nz = vol.size_xyz
    if plane == "axial":
        return (ny * sy) / (nx * sx)
    if plane == "coronal":
        return (nz * sz) / (nx * sx)
    return (nz * sz) / (ny * sy)


def render_plane_png(vol: Volume, plane, index, center, width, mask=None, mask_offset=None) -> bytes:
    img = extract_plane(vol, plane, index).astype(np.float32)
    width = max(float(width), 1.0)
    lo = center - width / 2
    gray = np.clip((img - lo) * 255.0 / width, 0, 255).astype(np.uint8)
    rgb = np.stack([gray, gray, gray], axis=-1)
    if mask is not None and mask_offset is not None:
        full2d = _mask_plane(vol, mask, mask_offset, plane, index)
        if full2d is not None:
            tint = np.array([255, 60, 60], dtype=np.float32)
            rgb[full2d] = (0.55 * rgb[full2d] + 0.45 * tint).astype(np.uint8)
    buf = BytesIO()
    Image.fromarray(rgb, "RGB").save(buf, format="PNG", compress_level=3)
    return buf.getvalue()


def _mask_plane(vol, mask, offset, plane, index):
    ox, oy, oz = offset            # ROI start index (x,y,z)
    mz, my, mx = mask.shape
    nx, ny, nz = vol.size_xyz
    if plane == "axial":
        k = index - oz
        if not 0 <= k < mz:
            return None
        out = np.zeros((ny, nx), bool)
        out[oy:oy + my, ox:ox + mx] = mask[k]
        return out
    if plane == "coronal":
        k = index - oy
        if not 0 <= k < my:
            return None
        out = np.zeros((nz, nx), bool)
        out[oz:oz + mz, ox:ox + mx] = mask[:, k, :]
        return out[::-1]
    k = index - ox
    if not 0 <= k < mx:
        return None
    out = np.zeros((nz, ny), bool)
    out[oz:oz + mz, oy:oy + my] = mask[:, :, k]
    return out[::-1]


# --------------------------------------------------------------------------
# Seed analysis and segmentation
# --------------------------------------------------------------------------

@dataclass
class SegmentSettings:
    roi_radius_mm: float = 25.0
    threshold_fraction: float = 0.5     # lower = bg + f * (lumen - bg)
    homogeneity: float = 0.12           # max local std-dev (3x3x3) as a fraction of (lumen - background)
    boundary_grow_mm: float = 1.2       # how far the final surface may grow from the homogeneous core
    lower: Optional[float] = None       # manual override (None = adaptive)
    upper: Optional[float] = None
    smoothing_sigma_mm: float = 0.4
    opening_radius_mm: float = 0.5
    exclude_bone: bool = True
    target_triangles: int = 120_000
    mesh_smooth_iterations: int = 15

    def validate(self):
        if not 8 <= self.roi_radius_mm <= 60:
            raise PipelineError("ROI radius must be between 8 and 60 mm.")
        if not 0.2 <= self.threshold_fraction <= 0.8:
            raise PipelineError("Threshold fraction must be between 0.2 and 0.8.")
        if not 0.03 <= self.homogeneity <= 0.3:
            raise PipelineError("Homogeneity must be between 0.03 and 0.30.")
        if not 0 <= self.boundary_grow_mm <= 3:
            raise PipelineError("Boundary growth must be between 0 and 3 mm.")
        if self.lower is not None and self.upper is not None and self.lower >= self.upper:
            raise PipelineError("Lower intensity must be below upper intensity.")
        if not 0 <= self.smoothing_sigma_mm <= 1.5:
            raise PipelineError("Smoothing sigma must be between 0 and 1.5 mm.")
        if not 0 <= self.opening_radius_mm <= 2.0:
            raise PipelineError("Opening radius must be between 0 and 2 mm.")
        if not 5_000 <= self.target_triangles <= 1_000_000:
            raise PipelineError("Target triangle count must be between 5,000 and 1,000,000.")
        if not 0 <= self.mesh_smooth_iterations <= 60:
            raise PipelineError("Mesh smoothing iterations must be between 0 and 60.")


def _ball(spacing, radius_mm):
    r = np.maximum(np.ceil(radius_mm / spacing).astype(int), 1)
    g = np.mgrid[-r[2]:r[2] + 1, -r[1]:r[1] + 1, -r[0]:r[0] + 1]
    d2 = (g[0] * spacing[2]) ** 2 + (g[1] * spacing[1]) ** 2 + (g[2] * spacing[0]) ** 2
    return d2 <= radius_mm ** 2 + 1e-9


def _roi_bounds(vol: Volume, seed, radius_mm):
    sx, sy, sz = vol.size_xyz
    r = np.ceil(radius_mm / vol.spacing).astype(int)
    lo = np.maximum(np.array(seed) - r, 0)
    hi = np.minimum(np.array(seed) + r + 1, np.array([sx, sy, sz]))
    return lo, hi


def probe(vol: Volume, seed) -> dict:
    """Intensity and coordinates at a voxel plus local lumen estimate."""
    if not vol.inside(seed):
        raise PipelineError(f"Seed {list(seed)} is outside the volume {list(vol.size_xyz)}.")
    x, y, z = [int(v) for v in seed]
    value = float(vol.array[z, y, x])
    local = _local_lumen(vol, seed)
    return {
        "seed": [x, y, z],
        "intensity": value,
        "physical_mm": [round(float(v), 3) for v in vol.index_to_physical([x, y, z])],
        "local_median": local["median"],
        "local_p75": local["p75"],
        "looks_like_contrast_lumen": bool(local["p75"] >= 200) if vol.is_ct else None,
    }


def _local_lumen(vol, seed, radius_mm=1.5):
    r = np.ceil(radius_mm / vol.spacing).astype(int)
    lo = np.maximum(np.array(seed) - r, 0)
    hi = np.minimum(np.array(seed) + r + 1, np.array(vol.size_xyz))
    sub = vol.array[lo[2]:hi[2], lo[1]:hi[1], lo[0]:hi[0]].astype(np.float32)
    return {"median": float(np.median(sub)), "p75": float(np.percentile(sub, 75))}


@dataclass
class SegmentationResult:
    mask: np.ndarray                 # ROI-cropped bool (z, y, x)
    offset: tuple                    # ROI start (x, y, z)
    lower: float
    upper: Optional[float]
    stats: dict
    mesh_bytes: Optional[bytes] = None
    sac_mask: Optional[np.ndarray] = None
    sac_bytes: Optional[bytes] = None
    sac_info: Optional[dict] = None


def _segment_mask(vol, seed, s: SegmentSettings, fraction, lower_override=None, homogeneity=None):
    homogeneity = s.homogeneity if homogeneity is None else homogeneity
    lo, hi = _roi_bounds(vol, seed, s.roi_radius_mm)
    sub = vol.array[lo[2]:hi[2], lo[1]:hi[1], lo[0]:hi[0]].astype(np.float32)
    sigma_vox = (s.smoothing_sigma_mm / vol.spacing)[::-1] if s.smoothing_sigma_mm > 0 else 0
    sm = ndi.gaussian_filter(sub, sigma_vox) if s.smoothing_sigma_mm > 0 else sub
    loc = np.array(seed) - lo
    lum = _local_lumen(vol, seed)
    mu = lum["p75"]

    if vol.is_ct:
        soft = sm[(sm > -50) & (sm < 150)]
        bg = float(np.median(soft)) if soft.size > 100 else 40.0
    else:
        bg = float(np.median(sm))

    if lower_override is not None:
        lower = float(lower_override)
    else:
        lower = bg + fraction * (mu - bg)
    upper = s.upper
    m = sm >= lower
    if upper is not None:
        m &= sm <= upper

    bone_hu = None
    if s.exclude_bone and vol.is_ct:
        # Cortical bone is far brighter than contrast-filled lumen. Its partial-volume
        # shell has vessel-like intensity, so exclude bone plus a thin margin.
        bone_hu = max(mu * 1.5, 1100.0)
        m &= ~ndi.binary_dilation(sm > bone_hu, _ball(vol.spacing, 1.2))

    # Homogeneity gate. Contrast-filled lumen is smooth; trabecular bone and soft-tissue
    # boundaries are textured even when their mean intensity is vessel-like. Requiring a low
    # local standard deviation stops growth into those regions (the main cause of "blob" meshes).
    mean3 = ndi.uniform_filter(sub, 3)
    sd3 = np.sqrt(np.maximum(ndi.uniform_filter(sub * sub, 3) - mean3 * mean3, 0))
    contrast = max(mu - bg, 1.0)
    m &= sd3 < homogeneity * contrast

    if s.opening_radius_mm > 0:
        m = ndi.binary_opening(m, _ball(vol.spacing, s.opening_radius_mm))

    lab, n = ndi.label(m)
    l = lab[loc[2], loc[1], loc[0]]
    snapped = False
    if l == 0:
        if n == 0:
            return None, lo, hi, dict(mu=mu, bg=bg, lower=lower, bone_hu=bone_hu, snapped=False)
        dist, idx = ndi.distance_transform_edt(lab == 0, sampling=vol.spacing[::-1], return_indices=True)
        d = dist[loc[2], loc[1], loc[0]]
        if d > 2.5:
            return None, lo, hi, dict(mu=mu, bg=bg, lower=lower, bone_hu=bone_hu, snapped=False)
        k = idx[:, loc[2], loc[1], loc[0]]
        l = lab[k[0], k[1], k[2]]
        snapped = True
    comp = lab == l
    if s.boundary_grow_mm > 0:
        # Restore the vessel wall: the homogeneity gate removes the 1-2 voxel edge band.
        allowed = ndi.binary_dilation(comp, _ball(vol.spacing, s.boundary_grow_mm)) & (sm >= lower)
        if upper is not None:
            allowed &= sm <= upper
        if bone_hu is not None:
            allowed &= sm <= bone_hu
        lab2, _ = ndi.label(allowed | comp)
        comp = lab2 == lab2[loc[2], loc[1], loc[0]]
    return comp, lo, hi, dict(mu=mu, bg=bg, lower=lower, bone_hu=bone_hu, snapped=snapped)


def segment(vol: Volume, seed, s: SegmentSettings) -> SegmentationResult:
    s.validate()
    seed = [int(v) for v in seed]
    if len(seed) != 3 or not vol.inside(seed):
        raise PipelineError(f"Seed must be (x, y, z) inside the volume {list(vol.size_xyz)}.")
    seed_value = float(vol.array[seed[2], seed[1], seed[0]])
    lum = _local_lumen(vol, seed)
    if vol.is_ct and lum["p75"] < 200 and s.lower is None:
        raise PipelineError(
            f"The seed region is {lum['p75']:.0f} HU, which looks like soft tissue or air, not contrast-filled "
            "vessel lumen. Click inside a bright vessel (typically several hundred HU on CTA), "
            "or enter a manual lower threshold."
        )

    comp, lo, hi, info = _segment_mask(vol, seed, s, s.threshold_fraction, s.lower)
    if comp is None:
        raise PipelineError(
            f"No connected region was found at the seed with lower threshold {info['lower']:.0f}. "
            "Move the seed to the centre of the vessel or lower the threshold fraction."
        )

    voxel_mm3 = float(np.prod(vol.spacing))
    n_vox = int(comp.sum())
    volume_mm3 = n_vox * voxel_mm3
    roi_voxels = comp.size
    fill = n_vox / roi_voxels
    if fill > 0.25:
        raise PipelineError(
            f"The segmentation fills {fill * 100:.0f}% of the ROI. That is not vessel-like (it usually means "
            "bone or soft tissue was included). Increase the threshold fraction or lower threshold, or use a smaller ROI."
        )
    if n_vox < 30:
        raise PipelineError("The segmented region is too small. Check the seed position and threshold.")

    # Leak check: if relaxing the threshold slightly makes the region explode, the result sits on a
    # leak boundary and small intensity changes change the anatomy a lot.
    warnings = []
    leak_ratio = None
    if s.lower is None:
        ratios = []
        for kw in ({"fraction": max(0.2, s.threshold_fraction - 0.1)}, {"fraction": s.threshold_fraction, "homogeneity": s.homogeneity * 1.5}):
            relaxed = _segment_mask(vol, seed, s, kw["fraction"], None, kw.get("homogeneity"))[0]
            if relaxed is not None:
                ratios.append(float(relaxed.sum()) / n_vox)
        if ratios:
            leak_ratio = max(ratios)
            if leak_ratio > 2.5:
                warnings.append(
                    f"Unstable result: relaxing the threshold or homogeneity slightly grows the region {leak_ratio:.1f}x. "
                    "The segmentation sits close to a leak into bone or soft tissue. Inspect the overlay and 3D shape carefully."
                )
    touches = bool(
        comp[0].any() or comp[-1].any() or comp[:, 0].any() or comp[:, -1].any()
        or comp[:, :, 0].any() or comp[:, :, -1].any()
    )
    if touches:
        warnings.append(
            "The vessel continues beyond the ROI boundary (expected for a vessel tree). "
            "The mesh is cut at the ROI; increase the ROI radius to include more."
        )
    if info["snapped"]:
        warnings.append("The seed was not inside the cleaned vessel mask; it was moved to the nearest vessel voxel (<=2.5 mm).")
    if vol.is_ct and info["bg"] is not None and info["mu"] < 0.0:
        warnings.append("Unusual lumen intensity.")
    if not vol.is_ct:
        warnings.append("Modality is not CT. Intensity assumptions are generic; check the overlay before use.")
    if np.any(np.abs(vol.direction - np.eye(3)) > 1e-3):
        warnings.append(
            "Volume is oblique/tilted. Display planes follow the voxel grid; the 3D mesh uses the full "
            "direction matrix so physical coordinates remain correct."
        )
    if vol.spacing.max() / vol.spacing.min() > 2.5:
        warnings.append("Strongly anisotropic voxels; the surface is less reliable along the thick axis.")

    ncomp_removed = None
    stats = {
        "seed": seed,
        "seed_intensity": seed_value,
        "lumen_intensity_estimate": info["mu"],
        "background_estimate": info["bg"],
        "lower_threshold": float(info["lower"]),
        "upper_threshold": s.upper,
        "threshold_mode": "manual" if s.lower is not None else "adaptive (half-way between background and local lumen)",
        "bone_exclusion_hu": info["bone_hu"],
        "voxels": n_vox,
        "volume_mm3": round(volume_mm3, 2),
        "volume_ml": round(volume_mm3 / 1000.0, 4),
        "roi_size_voxels": [int(v) for v in (hi - lo)],
        "roi_offset": [int(v) for v in lo],
        "roi_radius_mm": s.roi_radius_mm,
        "touches_roi_boundary": touches,
        "threshold_leak_ratio": leak_ratio,
        "warnings": warnings,
        "disclaimer": (
            "Research prototype. This is an intensity-based vessel lumen segmentation. It does not identify the aneurysm "
            "neck or label anatomy. Review the overlay on the original slices."
        ),
    }
    return SegmentationResult(mask=comp, offset=tuple(int(v) for v in lo), lower=float(info["lower"]), upper=s.upper, stats=stats)


# --------------------------------------------------------------------------
# Surface extraction + VTP writing
# --------------------------------------------------------------------------

def build_mesh(vol: Volume, result: SegmentationResult, s: SegmentSettings) -> bytes:
    """Vessel surface for the segmentation result; also records mesh statistics."""
    data, n_pts, n_tri, n_raw = mask_to_vtp(vol, result.mask, result.offset, s)
    result.stats.update({
        "mesh_points": n_pts, "mesh_triangles": n_tri, "mesh_raw_triangles": n_raw,
        "mesh_size_bytes": len(data), "mesh_size_mb": round(len(data) / 1e6, 2),
    })
    if len(data) > 60e6:
        result.stats["warnings"].append("Mesh is larger than 60 MB; lower the target triangle count.")
    return data


def mask_to_vtp(vol: Volume, mask_in: np.ndarray, offset, s: SegmentSettings):
    """Marching cubes -> physical coordinates -> smooth -> decimate -> (VTP bytes, points, triangles, raw triangles)."""
    import vtk
    from skimage.measure import marching_cubes
    from vtk.util import numpy_support

    mask = np.pad(mask_in, 1)  # close the surface at the ROI boundary
    field_ = ndi.gaussian_filter(mask.astype(np.float32), (0.7, 0.7, 0.7))
    if field_.max() < 0.5:
        raise PipelineError("Surface extraction produced an empty result.")
    sz, sy, sx = vol.spacing[2], vol.spacing[1], vol.spacing[0]
    verts, faces, _, _ = marching_cubes(field_, level=0.5, spacing=(sz, sy, sx), allow_degenerate=False)
    if len(faces) == 0:
        raise PipelineError("No valid surface was generated.")

    # verts are (z, y, x) in mm relative to the padded ROI -> voxel index (x, y, z) -> physical
    ijk = verts[:, ::-1] / vol.spacing + (np.array(offset) - 1)
    phys = vol.index_to_physical(ijk)
    faces = faces[:, ::-1]   # reversing axis order is a reflection: restore winding
    tri = phys[faces]
    signed_volume = np.einsum("ij,ij->", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])) / 6.0
    if signed_volume < 0:    # inward-facing winding
        faces = faces[:, ::-1]
    if not np.isfinite(phys).all():
        raise PipelineError("The surface contains invalid coordinates.")

    pts = vtk.vtkPoints()
    pts.SetData(numpy_support.numpy_to_vtk(phys.astype(np.float32), deep=True))
    cells = vtk.vtkCellArray()
    conn = numpy_support.numpy_to_vtkIdTypeArray(faces.astype(np.int64).ravel(), deep=True)
    offs = numpy_support.numpy_to_vtkIdTypeArray(np.arange(0, 3 * len(faces) + 1, 3, dtype=np.int64), deep=True)
    cells.SetData(offs, conn)
    poly = vtk.vtkPolyData()
    poly.SetPoints(pts)
    poly.SetPolys(cells)

    clean = vtk.vtkCleanPolyData()
    clean.SetInputData(poly)
    clean.Update()
    cur = clean.GetOutput()

    # Keep only the largest connected surface piece.
    conn_f = vtk.vtkPolyDataConnectivityFilter()
    conn_f.SetInputData(cur)
    conn_f.SetExtractionModeToLargestRegion()
    conn_f.Update()
    cur = conn_f.GetOutput()

    if s.mesh_smooth_iterations > 0:
        sm = vtk.vtkWindowedSincPolyDataFilter()
        sm.SetInputData(cur)
        sm.SetNumberOfIterations(s.mesh_smooth_iterations)
        sm.SetPassBand(0.1)
        sm.NonManifoldSmoothingOn()
        sm.NormalizeCoordinatesOn()
        sm.Update()
        cur = sm.GetOutput()

    n_tri = cur.GetNumberOfPolys()
    if n_tri > s.target_triangles:
        dec = vtk.vtkQuadricDecimation()
        dec.SetInputData(cur)
        dec.SetTargetReduction(1.0 - s.target_triangles / n_tri)
        dec.VolumePreservationOn()
        dec.Update()
        cur = dec.GetOutput()

    normals = vtk.vtkPolyDataNormals()
    normals.SetInputData(cur)
    normals.ConsistencyOn()
    normals.AutoOrientNormalsOff()
    normals.SplittingOff()
    normals.Update()
    cur = normals.GetOutput()

    writer = vtk.vtkXMLPolyDataWriter()
    path = Path(tempfile.mkdtemp(prefix="vtp_")) / "mesh.vtp"
    try:
        writer.SetFileName(str(path))
        writer.SetInputData(cur)
        writer.SetDataModeToBinary()          # inline base64: readable by VTK.js
        writer.SetCompressorTypeToNone()
        writer.SetHeaderTypeToUInt32()
        writer.Write()
        data = path.read_bytes()
    finally:
        shutil.rmtree(path.parent, ignore_errors=True)

    return data, int(cur.GetNumberOfPoints()), int(cur.GetNumberOfPolys()), int(n_tri)


# --------------------------------------------------------------------------
# Aneurysm sac candidate (heuristic) and its measurements
# --------------------------------------------------------------------------

def isolate_sac(vol: Volume, result: SegmentationResult, seed, radius_fraction=0.55):
    """Candidate aneurysm sac inside the vessel segmentation.

    Method: morphological opening by a ball whose radius is a fraction of the largest inscribed
    radius. Normal vessels are thinner than that and disappear; a bulbous sac survives. The surviving
    component containing the seed is grown back by the same radius inside the vessel mask.

    This is a heuristic. It only works when the seed is inside the sac and the sac is clearly wider
    than its parent vessel. It does NOT find the true neck plane. Returns (mask, info) or (None, reason).
    """
    mask = result.mask
    sp = vol.spacing[::-1]
    edt = ndi.distance_transform_edt(mask, sampling=sp)
    emax = float(edt.max())
    loc = np.array(seed) - np.array(result.offset)
    if (loc < 0).any() or (loc >= np.array(mask.shape[::-1])).any() or not mask[loc[2], loc[1], loc[0]]:
        return None, "Seed is not inside the segmented vessel, so no sac candidate was computed."
    r = radius_fraction * emax
    core = edt >= r
    lab, _ = ndi.label(core)
    l = lab[loc[2], loc[1], loc[0]]
    if l == 0:
        # snap to the nearest core voxel within 3 mm
        d, idx = ndi.distance_transform_edt(lab == 0, sampling=sp, return_indices=True)
        if d[loc[2], loc[1], loc[0]] > 3.0:
            return None, "The seed is not in a wide (bulbous) part of the vessel. Place the seed in the middle of the suspected sac."
        k = idx[:, loc[2], loc[1], loc[0]]
        l = lab[k[0], k[1], k[2]]
    sac = ndi.binary_dilation(lab == l, _ball(vol.spacing, r)) & mask
    # keep sac component connected to the core
    lab2, _ = ndi.label(sac)
    sac = lab2 == lab2[np.argwhere(lab == l)[0][0], np.argwhere(lab == l)[0][1], np.argwhere(lab == l)[0][2]]
    voxel = float(np.prod(vol.spacing))
    n = int(sac.sum())
    if n < 50:
        return None, "The candidate sac region is too small."
    sac_edt_max = float(edt[sac].max())
    # largest distance between any two boundary voxels (physical mm)
    from scipy.spatial import ConvexHull
    pts = np.argwhere(sac & ~ndi.binary_erosion(sac))[:, ::-1] * vol.spacing
    try:
        hull = pts[ConvexHull(pts).vertices]
    except Exception:
        hull = pts
    dd = np.sqrt(((hull[:, None, :] - hull[None, :, :]) ** 2).sum(-1))
    max_diam = float(dd.max())
    # interface voxels with the remainder of the vessel (approximate neck opening)
    rest = mask & ~sac
    iface = ndi.binary_dilation(sac, ndi.generate_binary_structure(3, 1)) & rest
    n_if = int(iface.sum())
    neck = None
    if n_if > 5:
        face_area = float(np.mean([vol.spacing[0] * vol.spacing[1], vol.spacing[1] * vol.spacing[2], vol.spacing[0] * vol.spacing[2]]))
        neck = 2.0 * float(np.sqrt(n_if * face_area / np.pi))
    info = {
        "method": "morphological opening (ball radius %.2f mm = %.2f x largest inscribed radius)" % (r, radius_fraction),
        "volume_mm3": round(n * voxel, 1),
        "volume_ml": round(n * voxel / 1000.0, 4),
        "max_inscribed_diameter_mm": round(2 * sac_edt_max, 2),
        "max_extent_mm": round(max_diam, 2),
        "neck_equivalent_diameter_mm_approx": None if neck is None else round(neck, 2),
        "neck_note": ("No connection to a parent vessel inside the ROI: neck not measurable." if neck is None else
                      "Crude estimate from the interface area with the rest of the vessel mask, not a clinical neck measurement."),
        "caveat": "Heuristic candidate. It is not a validated aneurysm label; dome height, aspect ratio and size ratio are not computed.",
    }
    return sac, info


def sac_vs_reference(vol: Volume, sac_mask, offset, stl_path, ref_item) -> dict:
    """Dice / IoU / surface distances between the sac candidate and a reference sac STL.
    Computed only when registration is supported and the two overlap (same structure)."""
    name = ref_item["name"]
    if not ref_item["registration"]["supported"]:
        return {"reference": name, "computed": False, "reason": ref_item["registration"]["reason"]}
    lo = np.array(offset)
    hi = lo + np.array(sac_mask.shape[::-1])
    v = read_stl_vertices(stl_path)
    idx = vol.physical_to_index(v)
    if (idx.min(0) < lo).any() or (idx.max(0) > hi - 1).any():
        return {"reference": name, "computed": False, "reason": "Reference lies partly outside the ROI."}
    ref = _voxelize_reference(vol, _read_stl_polydata(stl_path), lo, hi)
    inter = int((sac_mask & ref).sum())
    if inter == 0:
        return {"reference": name, "computed": False, "reason": "The sac candidate does not overlap this reference (different structure or seed not in this sac)."}
    sp = vol.spacing[::-1]
    def surf(m): return m & ~ndi.binary_erosion(m)
    sa, sr = surf(sac_mask), surf(ref)
    d_to_ref = ndi.distance_transform_edt(~sr, sampling=sp)[sa]
    d_to_sac = ndi.distance_transform_edt(~sa, sampling=sp)[sr]
    both = np.concatenate([d_to_ref, d_to_sac])
    union = int((sac_mask | ref).sum())
    return {
        "reference": name, "computed": True,
        "dice": round(2 * inter / (int(sac_mask.sum()) + int(ref.sum())), 4),
        "iou": round(inter / union, 4),
        "avg_surface_distance_mm": round(float(both.mean()), 3),
        "hausdorff_95_mm": round(float(np.percentile(both, 95)), 3),
        "hausdorff_max_mm": round(float(both.max()), 3),
        "voxel_size_mm": [round(float(x), 3) for x in vol.spacing],
        "note": "Voxel-grid surface distances; values below ~1 voxel are not meaningful. Reference was drawn on a different annotation basis (about 1 mm wider than a half-maximum boundary).",
    }


def reference_to_vtp(stl_path) -> bytes:
    import vtk
    poly = _read_stl_polydata(stl_path)
    path = Path(tempfile.mkdtemp(prefix="ref_")) / "ref.vtp"
    try:
        w = vtk.vtkXMLPolyDataWriter()
        w.SetFileName(str(path)); w.SetInputData(poly)
        w.SetDataModeToBinary(); w.SetCompressorTypeToNone(); w.SetHeaderTypeToUInt32()
        w.Write()
        return path.read_bytes()
    finally:
        shutil.rmtree(path.parent, ignore_errors=True)


# --------------------------------------------------------------------------
# Reference STL handling (registration check first, metrics only if valid)
# --------------------------------------------------------------------------

def read_stl_vertices(path) -> np.ndarray:
    """Binary or ASCII STL -> (N,3) float32 vertices."""
    data = Path(path).read_bytes()
    if len(data) >= 84:
        n = struct.unpack("<I", data[80:84])[0]
        if 84 + n * 50 == len(data):
            dt = np.dtype([("n", "<f4", (3,)), ("v", "<f4", (3, 3)), ("a", "<u2")])
            return np.frombuffer(data, dtype=dt, offset=84)["v"].reshape(-1, 3).copy()
    vals = re.findall(r"vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)",
                      data.decode("utf-8", errors="ignore"), flags=re.I)
    if not vals:
        raise PipelineError(f"Could not parse STL file {Path(path).name}.")
    return np.asarray(vals, dtype=np.float32)


def _read_stl_polydata(path):
    import vtk
    r = vtk.vtkSTLReader()
    r.SetFileName(str(path))
    r.Update()
    return r.GetOutput()


def _voxelize_reference(vol: Volume, poly, lo, hi):
    """Boolean mask (z,y,x) of voxels inside the closed STL surface, on the volume grid cropped to [lo,hi)."""
    import vtk
    from vtk.util import numpy_support
    size = (hi - lo).astype(int)
    img = vtk.vtkImageData()
    img.SetDimensions(int(size[0]), int(size[1]), int(size[2]))
    origin_local = vol.index_to_physical(lo)
    # Stencil works on axis-aligned grids; only valid for identity direction.
    img.SetSpacing(*vol.spacing)
    img.SetOrigin(*origin_local)
    img.AllocateScalars(vtk.VTK_UNSIGNED_CHAR, 1)
    img.GetPointData().GetScalars().Fill(1)
    st = vtk.vtkPolyDataToImageStencil()
    st.SetInputData(poly)
    st.SetOutputOrigin(*origin_local)
    st.SetOutputSpacing(*vol.spacing)
    st.SetOutputWholeExtent(img.GetExtent())
    st.Update()
    stencil = vtk.vtkImageStencil()
    stencil.SetInputData(img)
    stencil.SetStencilConnection(st.GetOutputPort())
    stencil.ReverseStencilOff()
    stencil.SetBackgroundValue(0)
    stencil.Update()
    arr = numpy_support.vtk_to_numpy(stencil.GetOutput().GetPointData().GetScalars())
    return arr.reshape(int(size[2]), int(size[1]), int(size[0])) > 0


def reference_info(vol: Volume, stl_paths) -> list[dict]:
    """Per-STL geometry + registration evidence. Registration is 'supported' only when
    the surface lies inside the volume AND the voxels enclosed by it have the bright
    intensity expected for contrast-filled lumen. A bounding-box overlap alone is not accepted."""
    out = []
    vmin, vmax = vol.bounds_physical()
    identity = not np.any(np.abs(vol.direction - np.eye(3)) > 1e-3)
    for p in stl_paths:
        v = read_stl_vertices(p)
        bmin, bmax = v.min(0), v.max(0)
        extent = bmax - bmin
        item = {
            "name": Path(p).name,
            "vertices": int(len(v)),
            "bbox_min_mm": [round(float(x), 2) for x in bmin],
            "bbox_max_mm": [round(float(x), 2) for x in bmax],
            "extent_mm": [round(float(x), 2) for x in extent],
            "centroid_index_xyz": [int(round(x)) for x in vol.physical_to_index(v.mean(0))],
            "units_plausible_mm": bool(1.0 < extent.max() < 100.0),
            "inside_volume": bool((bmin >= vmin).all() and (bmax <= vmax).all()),
        }
        reg = {"supported": False, "reason": ""}
        if not item["inside_volume"]:
            reg["reason"] = "Reference surface extends outside the DICOM volume."
        elif not identity:
            reg["reason"] = "Volume is oblique; stencil voxelisation not implemented for tilted grids."
        else:
            idx = vol.physical_to_index(v)
            lo = np.maximum(np.floor(idx.min(0)).astype(int) - 3, 0)
            hi = np.minimum(np.ceil(idx.max(0)).astype(int) + 4, np.array(vol.size_xyz))
            inner = _voxelize_reference(vol, _read_stl_polydata(p), lo, hi)
            n_in = int(inner.sum())
            if n_in < 20:
                reg["reason"] = "Reference encloses almost no voxels on the DICOM grid."
            else:
                sub = vol.array[lo[2]:hi[2], lo[1]:hi[1], lo[0]:hi[0]]
                core = ndi.binary_erosion(inner, iterations=1) if n_in > 200 else inner
                vals = sub[core] if core.any() else sub[inner]
                med = float(np.median(vals))
                bg_vals = sub[~ndi.binary_dilation(inner, iterations=4)]
                bg_med = float(np.median(bg_vals)) if bg_vals.size else float("nan")
                item["enclosed_voxels"] = n_in
                item["enclosed_median_intensity"] = med
                item["surrounding_median_intensity"] = bg_med
                bright = med > bg_med + 150
                reg["supported"] = bool(bright)
                reg["reason"] = (
                    "Enclosed voxels are much brighter than their surroundings (consistent with contrast-filled lumen)."
                    if bright else
                    "Enclosed voxels are not brighter than their surroundings; spatial correspondence is NOT supported."
                )
        item["registration"] = reg
        out.append(item)
    return out


def compare_with_reference(vol: Volume, result: SegmentationResult, stl_path, ref_item: dict) -> dict:
    """Overlap metrics between the segmentation and one reference STL.

    The reference STLs are aneurysm sacs only, while the segmentation is a vessel tree that
    contains the sac, so Dice/IoU against the whole tree would be misleading and are not computed.
    Reported instead: how much of the reference lies inside the segmentation (recall) and the
    distance from the reference surface to the segmentation surface.
    """
    name = ref_item["name"]
    if not ref_item["registration"]["supported"]:
        return {"reference": name, "computed": False, "reason": ref_item["registration"]["reason"]}

    v = read_stl_vertices(stl_path)
    idx = vol.physical_to_index(v)
    lo = np.array(result.offset)
    hi = lo + np.array(result.mask.shape[::-1])
    if (idx.min(0) < lo).any() or (idx.max(0) > hi - 1).any():
        return {"reference": name, "computed": False,
                "reason": "Reference lies partly outside the segmentation ROI. Enlarge the ROI or move the seed."}

    inner = _voxelize_reference(vol, _read_stl_polydata(stl_path), lo, hi)
    mask = result.mask
    ref_vox = int(inner.sum())
    covered = int((inner & mask).sum())
    recall = covered / max(ref_vox, 1)
    if covered == 0:
        return {"reference": name, "computed": False,
                "reason": "The segmentation does not reach this reference structure (no overlap). Place the seed in a vessel connected to it."}

    # distance (mm) from each reference vertex to the segmentation boundary
    sp = vol.spacing[::-1]
    d_out = ndi.distance_transform_edt(~mask, sampling=sp)          # outside -> mask
    d_in = ndi.distance_transform_edt(mask, sampling=sp)            # inside -> background
    signed = d_out - d_in
    loc = np.rint(idx - lo).astype(int)
    d = np.abs(signed[loc[:, 2], loc[:, 1], loc[:, 0]])
    return {
        "reference": name,
        "computed": True,
        "reference_voxels": ref_vox,
        "reference_recall": round(recall, 4),
        "reference_volume_mm3": round(ref_vox * float(np.prod(vol.spacing)), 1),
        "ref_to_seg_mean_mm": round(float(d.mean()), 3),
        "ref_to_seg_p95_mm": round(float(np.percentile(d, 95)), 3),
        "ref_to_seg_max_mm": round(float(d.max()), 3),
        "voxel_size_mm": [round(float(x), 3) for x in vol.spacing],
        "not_computed": "Dice/IoU/symmetric Hausdorff: the segmentation includes parent vessels that the sac-only reference does not.",
    }
