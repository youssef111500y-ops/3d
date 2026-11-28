import os, uuid, tempfile, shutil, base64, struct, re, struct
from pathlib import Path

import numpy as np
import SimpleITK as sitk
from PIL import Image
from io import BytesIO
from skimage.measure import marching_cubes
from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

app = FastAPI(title="Cerebral Aneurysm DICOM Research Pipeline")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_origin_regex=r"https://.*\.app\.github\.dev",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

SESSIONS = {}

@app.get("/health")
def health():
    return {"status": "ok", "service": "DICOM research pipeline"}

@app.post("/inspect")
async def inspect_dicom(files: list[UploadFile] = File(...)):
    if not files:
        raise HTTPException(400, "No DICOM files received.")
    if len(files) > 3000:
        raise HTTPException(413, "Too many files in one series.")

    folder = Path(tempfile.mkdtemp(prefix="aneurysm_dicom_"))
    try:
        saved = []
        for i, upload in enumerate(files):
            name = Path(upload.filename or f"slice_{i}.dcm").name
            if name.lower().endswith((".zip", ".7z", ".rar")):
                raise HTTPException(400, "Upload individual DICOM files, not an archive.")
            target = folder / f"{i:06d}_{name}"
            content = await upload.read()
            if len(content) > 150 * 1024 * 1024:
                raise HTTPException(413, "A single DICOM file exceeds 150 MB.")
            target.write_bytes(content)
            saved.append(str(target))

        series_ids = sitk.ImageSeriesReader.GetGDCMSeriesIDs(str(folder))
        if not series_ids:
            raise HTTPException(400, "No readable DICOM series found in the selected files.")

        candidates = []
        for series_id in series_ids:
            names = sitk.ImageSeriesReader.GetGDCMSeriesFileNames(str(folder), series_id)
            candidates.append((len(names), names, series_id))
        _, filenames, chosen_series = max(candidates, key=lambda x: x[0])

        reader = sitk.ImageSeriesReader()
        reader.SetFileNames(filenames)
        reader.MetaDataDictionaryArrayUpdateOn()
        image = reader.Execute()

        if image.GetDimension() != 3:
            raise HTTPException(400, "The selected DICOM series is not a 3D volume.")

        array = sitk.GetArrayFromImage(image)
        if array.ndim != 3 or min(array.shape) < 2:
            raise HTTPException(400, "The DICOM volume dimensions are invalid.")

        zmid = array.shape[0] // 2
        slice2d = array[zmid].astype(np.float32)
        finite = slice2d[np.isfinite(slice2d)]
        if finite.size == 0:
            raise HTTPException(400, "The selected DICOM slice contains no valid pixels.")

        lo, hi = np.percentile(finite, [1, 99])
        if hi <= lo:
            hi = lo + 1
        display = np.clip((slice2d - lo) * 255.0 / (hi - lo), 0, 255).astype(np.uint8)
        display = np.flipud(display)
        buffer = BytesIO()
        Image.fromarray(display).save(buffer, format="PNG")

        token = str(uuid.uuid4())
        volume_path = folder / "volume.nii.gz"
        sitk.WriteImage(image, str(volume_path))
        SESSIONS[token] = {
            "folder": str(folder),
            "volume": str(volume_path),
            "series": chosen_series
        }

        size = image.GetSize()
        spacing = image.GetSpacing()

        return {
            "token": token,
            "dimensions": [int(size[0]), int(size[1]), int(size[2])],
            "spacing": [float(v) for v in spacing],
            "preview_slice": int(zmid),
            "preview": base64.b64encode(buffer.getvalue()).decode("ascii")
        }

    except HTTPException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    except Exception as exc:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(400, f"DICOM loading failed: {str(exc)}")


@app.post("/inspect-local/{case_id}")
def inspect_local_case(case_id: str):
    if case_id != "008":
        raise HTTPException(404, "Only research Case 008 is currently available.")

    project_root = Path(__file__).resolve().parent
    study_dir = project_root / "data" / "dicom" / case_id
    annotation_dir = project_root / "data" / "annotations" / case_id

    if not study_dir.is_dir():
        raise HTTPException(404, "Local DICOM dataset folder was not found.")

    dicom_files = list(study_dir.glob("*.dcm"))
    if len(dicom_files) != 311:
        raise HTTPException(
            400,
            f"Expected 311 DICOM files, found {len(dicom_files)}."
        )

    annotations = sorted(annotation_dir.glob("*.stl"))
    if len(annotations) != 2:
        raise HTTPException(
            400,
            f"Expected 2 STL reference files, found {len(annotations)}."
        )

    folder = Path(tempfile.mkdtemp(prefix="aneurysm_case008_"))

    try:
        series_ids = sitk.ImageSeriesReader.GetGDCMSeriesIDs(str(study_dir))
        if not series_ids:
            raise HTTPException(400, "No readable DICOM series found in Case 008.")

        candidates = []
        for series_id in series_ids:
            filenames = sitk.ImageSeriesReader.GetGDCMSeriesFileNames(
                str(study_dir), series_id
            )
            candidates.append((len(filenames), filenames, series_id))

        _, filenames, chosen_series = max(candidates, key=lambda item: item[0])

        reader = sitk.ImageSeriesReader()
        reader.SetFileNames(filenames)
        reader.MetaDataDictionaryArrayUpdateOn()
        image = reader.Execute()

        array = sitk.GetArrayFromImage(image)
        if array.ndim != 3 or min(array.shape) < 2:
            raise HTTPException(400, "Case 008 did not produce a valid 3D volume.")

        zmid = array.shape[0] // 2
        slice2d = array[zmid].astype(np.float32)
        finite = slice2d[np.isfinite(slice2d)]

        if finite.size == 0:
            raise HTTPException(400, "The preview slice contains no valid pixels.")

        lo, hi = np.percentile(finite, [1, 99])
        if hi <= lo:
            hi = lo + 1

        display = np.clip(
            (slice2d - lo) * 255.0 / (hi - lo), 0, 255
        ).astype(np.uint8)

        display = np.flipud(display)
        buffer = BytesIO()
        Image.fromarray(display).save(buffer, format="PNG")

        volume_path = folder / "volume.nii.gz"
        sitk.WriteImage(image, str(volume_path))

        token = str(uuid.uuid4())
        SESSIONS[token] = {
            "folder": str(folder),
            "volume": str(volume_path),
            "series": chosen_series,
            "case_id": case_id
        }

        size = image.GetSize()
        spacing = image.GetSpacing()

        return {
            "token": token,
            "case_id": case_id,
            "dimensions": [int(v) for v in size],
            "spacing": [float(v) for v in spacing],
            "preview_slice": int(zmid),
            "preview": base64.b64encode(buffer.getvalue()).decode("ascii"),
            "annotations": [
                {
                    "name": item.name,
                    "size_bytes": item.stat().st_size
                }
                for item in annotations
            ],
            "dicom_file_count": len(filenames)
        }

    except HTTPException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    except Exception as exc:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(400, f"Case 008 loading failed: {str(exc)}")


class SegmentRequest(BaseModel):
    token: str
    seed: list[int]
    lower: float
    upper: float
    roi_radius: int = 48
    smoothing_sigma: float = 1.0
    mesh_step: int = 2


def write_vtp(path, points, faces):
    """Write compact inline-binary VTK XML PolyData."""
    from xml.etree.ElementTree import Element, SubElement, ElementTree

    points = np.asarray(points, dtype="<f4")
    faces = np.asarray(faces, dtype="<i4").reshape(-1, 3)

    def add_array(parent, vtk_type, name, components, array):
        raw = np.ascontiguousarray(array).tobytes()
        payload = base64.b64encode(
            struct.pack("<I", len(raw)) + raw
        ).decode("ascii")

        attrs = {
            "type": vtk_type,
            "format": "binary",
            "NumberOfComponents": str(components)
        }
        if name:
            attrs["Name"] = name

        element = SubElement(parent, "DataArray", attrs)
        element.text = payload

    vtk = Element("VTKFile", {
        "type": "PolyData",
        "version": "1.0",
        "byte_order": "LittleEndian",
        "header_type": "UInt32"
    })

    poly = SubElement(vtk, "PolyData")
    piece = SubElement(poly, "Piece", {
        "NumberOfPoints": str(len(points)),
        "NumberOfVerts": "0",
        "NumberOfLines": "0",
        "NumberOfStrips": "0",
        "NumberOfPolys": str(len(faces))
    })

    pts = SubElement(piece, "Points")
    add_array(pts, "Float32", None, 3, points)

    polys = SubElement(piece, "Polys")
    add_array(
        polys, "Int32", "connectivity", 1,
        faces.reshape(-1).astype("<i4")
    )
    add_array(
        polys, "Int32", "offsets", 1,
        np.arange(1, len(faces) + 1, dtype="<i4") * 3
    )

    ElementTree(vtk).write(
        path, encoding="utf-8", xml_declaration=True
    )


@app.post("/segment")
def segment(request: SegmentRequest):
    session = SESSIONS.get(request.token)
    if not session:
        raise HTTPException(404, "DICOM session expired. Load the series again.")

    if len(request.seed) != 3:
        raise HTTPException(400, "Seed must contain X, Y and Z voxel indices.")

    if request.lower >= request.upper:
        raise HTTPException(400, "Lower intensity must be below upper intensity.")

    if not 8 <= request.roi_radius <= 100:
        raise HTTPException(400, "ROI radius must be between 8 and 100 voxels.")

    if not 1 <= request.mesh_step <= 4:
        raise HTTPException(400, "Mesh step must be between 1 and 4.")

    if not 0 <= request.smoothing_sigma <= 2.5:
        raise HTTPException(400, "Smoothing sigma must be between 0 and 2.5.")

    try:
        from scipy.ndimage import gaussian_filter

        original = sitk.ReadImage(session["volume"])
        original_size = original.GetSize()

        x, y, z = [int(v) for v in request.seed]

        if not (
            0 <= x < original_size[0]
            and 0 <= y < original_size[1]
            and 0 <= z < original_size[2]
        ):
            raise HTTPException(
                400, f"Seed is outside volume dimensions {original_size}."
            )

        seed_value = float(original[x, y, z])
        if not request.lower <= seed_value <= request.upper:
            raise HTTPException(
                400,
                f"Seed intensity is {seed_value:.3f}, outside the selected threshold range."
            )

        # Crop a local ROI around the seed, not the entire head volume.
        radius = int(request.roi_radius)
        start = [
            max(0, x - radius),
            max(0, y - radius),
            max(0, z - radius)
        ]
        end = [
            min(original_size[0], x + radius + 1),
            min(original_size[1], y + radius + 1),
            min(original_size[2], z + radius + 1)
        ]
        roi_size = [end[i] - start[i] for i in range(3)]

        if min(roi_size) < 3:
            raise HTTPException(400, "ROI is too small around the selected seed.")

        roi = sitk.RegionOfInterest(
            original,
            size=roi_size,
            index=start
        )

        local_seed = [
            x - start[0],
            y - start[1],
            z - start[2]
        ]

        # Reduce memory and computation while preserving physical spacing.
        shrink_factors = [2, 2, 2]
        image = sitk.Shrink(roi, shrink_factors)

        shrunk_size = image.GetSize()
        local_seed = [
            int(round(local_seed[i] / shrink_factors[i]))
            for i in range(3)
        ]
        local_seed = [
            min(shrunk_size[i] - 1, max(0, local_seed[i]))
            for i in range(3)
        ]

        if min(shrunk_size) < 3:
            raise HTTPException(400, "Downsampled ROI is too small.")

        shrunk_seed_value = float(
            image[local_seed[0], local_seed[1], local_seed[2]]
        )

        if not request.lower <= shrunk_seed_value <= request.upper:
            raise HTTPException(
                400,
                "The downsampled seed intensity is outside the threshold range. "
                "Choose another seed or adjust the range."
            )

        mask_image = sitk.ConnectedThreshold(
            image,
            seedList=[tuple(local_seed)],
            lower=float(request.lower),
            upper=float(request.upper),
            replaceValue=1
        )

        mask = sitk.GetArrayFromImage(mask_image) > 0
        voxel_count = int(mask.sum())

        if voxel_count < 20:
            raise HTTPException(
                400, "Segmentation is too small. Check the seed and threshold."
            )

        if voxel_count > 800_000:
            raise HTTPException(
                413,
                f"ROI segmentation is too large ({voxel_count:,} voxels). "
                "Use a smaller ROI or a more specific seed."
            )

        # Smooth the binary mask before surface extraction.
        if request.smoothing_sigma > 0:
            smooth = gaussian_filter(
                mask.astype(np.float32),
                sigma=float(request.smoothing_sigma)
            )
            mask = smooth >= 0.5

        if int(mask.sum()) < 20:
            raise HTTPException(
                400, "Smoothing removed too much of the segmented region."
            )

        # Marching Cubes with a configurable surface sampling step.
        verts_zyx, faces, _, _ = marching_cubes(
            mask.astype(np.uint8),
            level=0.5,
            spacing=(
                image.GetSpacing()[2],
                image.GetSpacing()[1],
                image.GetSpacing()[0]
            ),
            step_size=int(request.mesh_step),
            allow_degenerate=False
        )

        if len(faces) == 0 or len(verts_zyx) == 0:
            raise HTTPException(400, "No valid surface was generated.")

        if len(faces) > 2_000_000:
            raise HTTPException(
                413, "Generated mesh is too large. Increase mesh_step."
            )

        # Convert local (z,y,x) coordinates to DICOM physical coordinates.
        xyz = verts_zyx[:, ::-1]
        direction = np.asarray(
            image.GetDirection(), dtype=float
        ).reshape(3, 3)
        origin = np.asarray(image.GetOrigin(), dtype=float)
        physical = (xyz @ direction.T) + origin

        if not np.isfinite(physical).all():
            raise HTTPException(
                400, "Generated surface contains invalid coordinates."
            )

        output = Path(session["folder"]) / "segmented_surface.vtp"
        temp_output = output.with_suffix(".tmp.vtp")

        write_vtp(
            str(temp_output),
            physical.astype(np.float32),
            faces.astype(np.int32)
        )
        temp_output.replace(output)

        # Keep a sampled copy in this in-memory session for STL comparison.
        session["latest_mesh_points"] = physical.astype(np.float32)
        session["latest_mesh_path"] = str(output)

        return Response(
            content=output.read_bytes(),
            media_type="application/vnd.vtk.vtp",
            headers={
                "Content-Disposition": 'attachment; filename="segmented_surface.vtp"',
                "X-Segmented-Voxels": str(voxel_count),
                "X-Mesh-Points": str(len(physical)),
                "X-Mesh-Triangles": str(len(faces)),
                "X-Mesh-Size-Bytes": str(output.stat().st_size),
                "X-ROI-Size": "x".join(map(str, roi_size)),
                "X-Downsample-Factor": "2",
                "X-Marching-Cubes-Step": str(request.mesh_step),
                "X-Smoothing-Sigma": str(request.smoothing_sigma)
            }
        )

    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            400, f"Segmentation or mesh generation failed: {str(exc)}"
        )


def read_stl_vertices(path):
    """Read binary or ASCII STL vertices without an additional package."""
    data = Path(path).read_bytes()

    if len(data) >= 84:
        triangle_count = struct.unpack("<I", data[80:84])[0]
        if 84 + triangle_count * 50 == len(data):
            dtype = np.dtype([
                ("normal", "<f4", (3,)),
                ("vertices", "<f4", (3, 3)),
                ("attribute", "<u2")
            ])
            records = np.frombuffer(data, dtype=dtype, offset=84)
            return records["vertices"].reshape(-1, 3).copy()

    text = data.decode("utf-8", errors="ignore")
    values = re.findall(
        r"vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)",
        text,
        flags=re.IGNORECASE
    )
    if not values:
        raise ValueError(f"Could not parse STL file: {Path(path).name}")

    return np.asarray(values, dtype=np.float32)


@app.get("/compare-reference/{case_id}")
def compare_reference(case_id: str, token: str):
    """Approximate sampled vertex-distance comparison against reference STL files."""
    session = SESSIONS.get(token)
    if not session or not session.get("latest_mesh_points") is not None:
        raise HTTPException(
            400, "Generate a segmented surface before comparing reference STL files."
        )

    if case_id != "008":
        raise HTTPException(404, "Only research Case 008 is available.")

    annotation_dir = Path(__file__).resolve().parent / "data" / "annotations" / case_id
    references = sorted(annotation_dir.glob("*.stl"))

    if not references:
        raise HTTPException(404, "No reference STL files were found.")

    try:
        from scipy.spatial import cKDTree

        generated = np.asarray(
            session["latest_mesh_points"], dtype=np.float32
        )

        # Deterministic sampling keeps comparison memory bounded.
        def sample(points, limit=30000):
            if len(points) <= limit:
                return points
            indices = np.linspace(
                0, len(points) - 1, limit, dtype=np.int64
            )
            return points[indices]

        generated_sample = sample(generated)
        results = []

        for reference in references:
            ref_points = read_stl_vertices(reference)
            if len(ref_points) == 0:
                continue

            ref_sample = sample(ref_points)

            generated_to_ref = cKDTree(ref_sample).query(
                generated_sample, k=1
            )[0]
            ref_to_generated = cKDTree(generated_sample).query(
                ref_sample, k=1
            )[0]

            symmetric = np.concatenate([
                generated_to_ref,
                ref_to_generated
            ])

            results.append({
                "reference": reference.name,
                "reference_vertices": int(len(ref_points)),
                "generated_sample_points": int(len(generated_sample)),
                "reference_sample_points": int(len(ref_sample)),
                "approx_mean_distance_mm": float(np.mean(symmetric)),
                "approx_median_distance_mm": float(np.median(symmetric)),
                "approx_p95_distance_mm": float(np.percentile(symmetric, 95)),
                "approx_max_distance_mm": float(np.max(symmetric)),
                "method": "symmetric sampled vertex-to-nearest-vertex distance"
            })

        if not results:
            raise HTTPException(400, "Reference STL files could not be read.")

        return {
            "case_id": case_id,
            "generated_mesh_points": int(len(generated)),
            "results": results,
            "warning": (
                "Approximate sampled vertex distances only. "
                "This is not a surface Hausdorff metric, clinical validation, "
                "or proof of anatomical correspondence."
            )
        }

    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            400, f"Reference comparison failed: {str(exc)}"
        )

