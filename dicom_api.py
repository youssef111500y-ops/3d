"""FastAPI routes for the Cerebral Aneurysm DICOM research pipeline.

All processing lives in dicom_processing.py. Run with:
    uvicorn dicom_api:app --host 0.0.0.0 --port 8000
"""
import atexit
import base64
import re
import shutil
import time
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

import dicom_processing as dp

PROJECT_ROOT = Path(__file__).resolve().parent
OUTPUT_DIR = PROJECT_ROOT / "data" / "output"
MAX_FILES = 3000
MAX_FILE_BYTES = 150 * 1024 * 1024
MAX_TOTAL_BYTES = 2 * 1024 ** 3
CASE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

app = FastAPI(title="Cerebral Aneurysm DICOM Research Pipeline", version="2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_origin_regex=r"https://.*\.app\.github\.dev",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

SESSIONS = dp.SessionStore(ttl_seconds=3600, max_sessions=3)
atexit.register(SESSIONS.clear)


@app.exception_handler(dp.PipelineError)
async def pipeline_error_handler(_, exc: dp.PipelineError):
    return JSONResponse(status_code=exc.status, content={"detail": exc.message})


def _volume_summary(session: dp.Session) -> dict:
    v = session.volume
    center, width = dp.default_window(v)
    nx, ny, nz = v.size_xyz
    lo, hi = v.bounds_physical()
    return {
        "token": session.token,
        "case_id": session.case_id,
        "dimensions": [nx, ny, nz],
        "spacing": [float(s) for s in v.spacing],
        "origin": [float(s) for s in v.origin],
        "direction": [float(s) for s in v.direction.ravel()],
        "modality": v.modality,
        "series_uid": v.series_uid,
        "series_description": v.description,
        "file_count": v.file_count,
        "intensity_range": [float(v.array.min()), float(v.array.max())],
        "bounds_mm": {"min": [float(x) for x in lo], "max": [float(x) for x in hi]},
        "default_window": {"center": center, "width": width},
        "plane_counts": {p: dp.plane_count(v, p) for p in dp.PLANES},
        "plane_aspect": {p: dp.plane_aspect(v, p) for p in dp.PLANES},
        "initial_slice": nz // 2,
    }


@app.get("/health")
def health():
    return {"status": "ok", "service": "DICOM research pipeline", "version": app.version}


@app.post("/inspect")
async def inspect_dicom(files: list[UploadFile] = File(...)):
    if not files:
        raise HTTPException(400, "No DICOM files received.")
    if len(files) > MAX_FILES:
        raise HTTPException(413, f"Too many files in one series (max {MAX_FILES}).")
    folder = dp.new_temp_folder()
    try:
        total = 0
        for i, upload in enumerate(files):
            name = Path(upload.filename or f"slice_{i}.dcm").name
            if name.lower().endswith((".zip", ".7z", ".rar", ".tar", ".gz")):
                raise HTTPException(400, "Select the individual DICOM files, not an archive.")
            content = await upload.read()
            total += len(content)
            if len(content) > MAX_FILE_BYTES:
                raise HTTPException(413, "A single DICOM file exceeds 150 MB.")
            if total > MAX_TOTAL_BYTES:
                raise HTTPException(413, "The upload exceeds 2 GB.")
            (Path(folder) / f"{i:06d}.dcm").write_bytes(content)
        volume = dp.read_series_folder(folder)
        session = SESSIONS.add(volume, folder=folder)
        return _volume_summary(session)
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise


def _case_dirs(case_id: str):
    if not CASE_ID_RE.match(case_id):
        raise HTTPException(400, "Invalid case id.")
    study = PROJECT_ROOT / "data" / "dicom" / case_id
    ann = PROJECT_ROOT / "data" / "annotations" / case_id
    if not study.is_dir():
        raise HTTPException(404, f"No local dataset folder for case '{case_id}'.")
    return study, ann


@app.post("/inspect-local/{case_id}")
def inspect_local_case(case_id: str):
    study, ann = _case_dirs(case_id)
    if not list(study.glob("*.dcm")):
        raise HTTPException(404, "The local dataset folder has no .dcm files.")
    volume = dp.read_series_folder(str(study))
    session = SESSIONS.add(volume, case_id=case_id)
    summary = _volume_summary(session)
    summary["annotations"] = [
        {"name": p.name, "size_bytes": p.stat().st_size} for p in sorted(ann.glob("*.stl"))
    ] if ann.is_dir() else []
    return summary


@app.get("/slice/{token}")
def get_slice(token: str, plane: str = "axial", index: int = 0,
              center: Optional[float] = None, width: Optional[float] = None,
              overlay: bool = False):
    session = SESSIONS.get(token)
    v = session.volume
    if center is None or width is None:
        center, width = dp.default_window(v)
    mask = offset = None
    if overlay and session.result is not None:
        mask, offset = session.result.mask, session.result.offset
    png = dp.render_plane_png(v, plane, index, center, width, mask, offset)
    return Response(content=png, media_type="image/png", headers={"Cache-Control": "no-store"})


@app.get("/probe/{token}")
def probe_voxel(token: str, x: int, y: int, z: int):
    return dp.probe(SESSIONS.get(token).volume, (x, y, z))


class SegmentRequest(BaseModel):
    token: str
    seed: list[int]
    roi_radius_mm: float = 25.0
    threshold_fraction: float = 0.5
    homogeneity: float = 0.12
    boundary_grow_mm: float = 1.2
    lower: Optional[float] = None
    upper: Optional[float] = None
    smoothing_sigma_mm: float = 0.4
    opening_radius_mm: float = 0.5
    exclude_bone: bool = True
    target_triangles: int = 120_000
    mesh_smooth_iterations: int = 15


@app.post("/segment")
def segment(req: SegmentRequest):
    """Segment + mesh. Returns JSON statistics. The mesh is fetched from /segment/{token}/mesh.vtp
    only after the user has reviewed the preview."""
    session = SESSIONS.get(req.token)
    settings = dp.SegmentSettings(
        roi_radius_mm=req.roi_radius_mm, threshold_fraction=req.threshold_fraction, homogeneity=req.homogeneity,
        boundary_grow_mm=req.boundary_grow_mm,
        lower=req.lower, upper=req.upper, smoothing_sigma_mm=req.smoothing_sigma_mm,
        opening_radius_mm=req.opening_radius_mm, exclude_bone=req.exclude_bone,
        target_triangles=req.target_triangles, mesh_smooth_iterations=req.mesh_smooth_iterations,
    )
    t0 = time.time()
    result = dp.segment(session.volume, req.seed, settings)
    result.mesh_bytes = dp.build_mesh(session.volume, result, settings)
    structures = ["vessel"]
    sac, sac_info = dp.isolate_sac(session.volume, result, req.seed)
    if sac is None:
        result.stats["aneurysm_candidate"] = {"found": False, "reason": sac_info}
    else:
        sac_settings = dp.SegmentSettings(target_triangles=60_000, mesh_smooth_iterations=15)
        result.sac_mask, result.sac_info = sac, sac_info
        result.sac_bytes = dp.mask_to_vtp(session.volume, sac, result.offset, sac_settings)[0]
        result.stats["aneurysm_candidate"] = {"found": True, **sac_info}
        structures.append("aneurysm")
    result.stats["structures"] = structures
    result.stats["processing_seconds"] = round(time.time() - t0, 2)
    session.result = result
    return result.stats


@app.get("/segment/{token}/mesh.vtp")
def download_mesh(token: str):
    session = SESSIONS.get(token)
    if session.result is None or session.result.mesh_bytes is None:
        raise HTTPException(400, "Run a segmentation first.")
    return Response(
        content=session.result.mesh_bytes,
        media_type="application/vnd.vtk.vtp",
        headers={"Content-Disposition": 'attachment; filename="segmented_surface.vtp"'},
    )


@app.get("/segment/{token}/mesh/{name}.vtp")
def download_structure(token: str, name: str):
    """Individual anatomical structures: vessel, aneurysm (candidate), reference_1, reference_2 ..."""
    session = SESSIONS.get(token)
    r = session.result
    if r is None:
        raise HTTPException(400, "Run a segmentation first.")
    data = None
    if name == "vessel":
        data = r.mesh_bytes
    elif name == "aneurysm":
        data = r.sac_bytes
    elif name.startswith("reference_") and session.case_id:
        paths = _reference_paths(session.case_id)
        infos = dp.reference_info(session.volume, paths)
        try:
            n = int(name.split("_")[1]) - 1
            if 0 <= n < len(paths) and infos[n]["registration"]["supported"]:
                data = dp.reference_to_vtp(paths[n])
        except ValueError:
            pass
    if data is None:
        raise HTTPException(404, f"Structure '{name}' is not available for this result.")
    return Response(content=data, media_type="application/vnd.vtk.vtp")


@app.post("/segment/{token}/save")
def save_mesh(token: str, name: str = "segmentation"):
    session = SESSIONS.get(token)
    if session.result is None or session.result.mesh_bytes is None:
        raise HTTPException(400, "Run a segmentation first.")
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", name)[:40] or "segmentation"
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    path = OUTPUT_DIR / f"{safe}_{time.strftime('%Y%m%d_%H%M%S')}.vtp"
    path.write_bytes(session.result.mesh_bytes)
    return {"saved_to": str(path.relative_to(PROJECT_ROOT)), "size_bytes": path.stat().st_size}


@app.delete("/session/{token}")
def end_session(token: str):
    SESSIONS.drop(token)
    return {"status": "closed"}


def _reference_paths(case_id: str):
    _, ann = _case_dirs(case_id)
    paths = sorted(ann.glob("*.stl")) if ann.is_dir() else []
    if not paths:
        raise HTTPException(404, "No reference STL files for this case.")
    return paths


@app.get("/reference/{case_id}/info")
def reference_info(case_id: str, token: str):
    """Geometry and registration evidence for each reference STL (no overlap metrics)."""
    session = SESSIONS.get(token)
    return {"case_id": case_id, "references": dp.reference_info(session.volume, _reference_paths(case_id))}


@app.get("/compare-reference/{case_id}")
def compare_reference(case_id: str, token: str):
    """Overlap metrics against each reference STL, only where registration is supported."""
    session = SESSIONS.get(token)
    if session.result is None:
        raise HTTPException(400, "Generate a segmentation before comparing with reference STL files.")
    paths = _reference_paths(case_id)
    infos = dp.reference_info(session.volume, paths)
    results = [dp.compare_with_reference(session.volume, session.result, p, i) for p, i in zip(paths, infos)]
    sac_results = []
    if session.result.sac_mask is not None:
        sac_results = [dp.sac_vs_reference(session.volume, session.result.sac_mask, session.result.offset, p, i)
                       for p, i in zip(paths, infos)]
    return {
        "case_id": case_id,
        "references": infos,
        "results": results,
        "sac_candidate_vs_reference": sac_results,
        "warning": "Reference STL files are sacs only. Metrics describe agreement with those sacs, not clinical validity.",
    }
