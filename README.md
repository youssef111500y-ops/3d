# Cerebral Aneurysm 3D Visualization System (research prototype)

React + Vite + VTK.js frontend, FastAPI + SimpleITK backend. Works in GitHub Codespaces.
Not a medical device. Not validated for clinical use. See `REPORT.md` for what was fixed, what was tested and the limits.

## Installing this update

This ZIP contains all code but not `data/dicom/008` (311 files, about 50 MB), which is already in your repository.
Unzip it over your project folder (`/workspaces/3d`) so that `data/dicom/008` stays where it is. Keep the
original: `git stash` or `cp -r /workspaces/3d /workspaces/3d_backup` first.

## Run (Codespaces or local)

Terminal 1, backend (port 8000):

    pip install -r requirements.txt
    uvicorn dicom_api:app --host 0.0.0.0 --port 8000

Terminal 2, frontend (port 5173, proxies /api to the backend):

    npm install
    npm run dev

Open port 5173. Fill the patient form, then in section "04 DICOM Processing":

1. Click "Load Research Dataset 008" (or load the DICOM files chosen in the registration form).
2. Look at the axial, coronal and sagittal views. Click inside a bright vessel in any view to place the seed
   (yellow cross). Seed coordinates, intensity and patient coordinates (mm) are shown. Use the window level/width
   sliders. The two buttons "an_008_x.stl" jump the seed to the reference aneurysms.
3. Adjust settings if needed (all adaptive by default) and click "Preview segmentation". The result is drawn as a red
   overlay on the original slices together with volume, thresholds, mesh size, warnings, the aneurysm sac candidate
   and the comparison with the reference STL files.
4. Click "Accept and send to 3D Viewer" (or "Save VTP on server", which writes to `data/output/`, or "Download VTP").
   Change settings and re-run as often as you like before accepting.
5. The "Anatomical model" panel shows vessels, aneurysm sac candidate and (optionally) the reference STLs as separate
   structures: visibility, colour, opacity, isolate, clipping plane, camera presets, distance measurement, point info.
   Clicking the surface moves the CT slices to that point.

The original viewer below (VTP upload, scalar/WSS visualisation, comparison of two VTP files) is unchanged. The
example model `/data/C0001.vtp` is not part of the repository; the viewer says so instead of failing silently.

## Tests

    python -m pytest -q tests      # 11 backend tests on the real Dataset 008
    npm run build                  # frontend build

## Layout

    dicom_api.py          HTTP routes only
    dicom_processing.py   loading, coordinates, segmentation, mesh, reference comparison
    src/DicomWorkspace.jsx  DICOM UI (3 planes, seed, settings, preview, accept)
    src/AnatomyViewer.jsx   multi-structure 3D viewer
    src/main.jsx            original viewer (small fixes only)
    tests/                  pytest
    data/dicom/008, data/annotations/008   research dataset and reference STLs

## Hemodynamics

No WSS, OSI, velocity or pressure values are created from DICOM data. The generated VTP contains geometry (and
surface normals for shading) only. CFD/PINN results must be loaded as VTP files with real arrays.

## ملخص بالعربي

شغّل الـ Backend بالأمر `uvicorn dicom_api:app --host 0.0.0.0 --port 8000` ثم الـ Frontend بالأمر `npm run dev`.
من قسم DICOM اضغط Load Research Dataset 008، اضغط على الوعاء المضيء في أي مقطع لتحديد الـ Seed، ثم Preview segmentation،
راجع الـ Overlay الأحمر على الصور الأصلية، ثم Accept لإرسال النموذج للـ 3D Viewer. التفاصيل والقيود في `REPORT.md`.
