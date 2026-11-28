# Review report: Cerebral Aneurysm 3D Visualization System

Dataset used for every number below: Research Dataset 008 (CT angiography, 512 x 512 x 311, spacing
0.529 x 0.529 x 0.700 mm) and its two reference STL files. All results are from running the code on that data.

## 1. Problems found

1. **Segmentation leaks into bone.** Aneurysm 1 sits at the skull base. A plain threshold (for example 300-1200 HU)
   connected from a seed inside the sac grows into trabecular bone and soft tissue: about 22,000 mm3 (22 mL) in a 25 mm
   ROI against a reference sac of 2.15 mL. Bone marrow has vessel-like average intensity (median about 570 HU in the leaked
   region, sac lumen about 680 HU) but is textured: local standard deviation about 145 HU against about 15 HU in the lumen.
2. **Fixed intensity range.** Lumen intensity differs by location; the UI defaulted to 150-1000 HU for everything.
3. **Preview image flipped but clicks not.** The old preview was flipped vertically (`np.flipud`) while the frontend mapped
   the click straight to the Y index, so the seed Y coordinate was wrong whenever the user clicked.
4. **No mesh control.** Marching cubes output was written as is: no decimation, no largest-component filter, only a hard
   cap error. (The 455 MB / 10.5 M polygon case from your description could not be reproduced with the default ROI,
   but nothing prevented it.)
5. **Triangle winding.** Reversing the (z, y, x) axis order to (x, y, z) mirrors the mesh, so face winding was inverted.
6. **Whole 3D volume copied to disk (.nii.gz) per session, no expiry.** Temp folders were never removed.
7. **Reference comparison was not evidence.** It compared sampled vertex-to-vertex distances without checking registration
   and the check `not session.get(...) is not None` was always wrong.
8. Hard-coded `311` files / case `008` checks, no path validation on the case id.
9. The coordinate transform itself (voxel to physical with direction and origin) was correct in the old code.

## 2. What was implemented

Backend (`dicom_processing.py`, `dicom_api.py`):

- Volume loading with spacing, origin, direction; documented (x, y, z) vs (z, y, x) conventions; round-trip test.
- Adaptive segmentation: lumen intensity estimated at the seed, lower threshold half-way between background and lumen,
  bone exclusion (cortical shell removed with margin), homogeneity gate (local texture), morphological opening,
  connected component from the seed, boundary growth to restore the wall. ROI in millimetres.
- Validation with clear messages: seed outside volume, seed in soft tissue/air (not lumen), region fills the ROI, too small.
- Instability warning: re-runs with a slightly relaxed threshold/homogeneity and warns if the region grows more than 2.5x.
- Surface: marching cubes in physical coordinates, winding fixed, largest component, windowed-sinc smoothing,
  quadric decimation (default 120k triangles), inline-binary VTP (verified readable by VTK.js).
- Slices in axial, coronal, sagittal with window level/width and overlay; probe endpoint (intensity, patient mm).
- Sessions: in-memory, max 3, one hour expiry, temp folders deleted, explicit close.
- Reference STLs: geometry, units, bounding box and **registration evidence** (voxels enclosed by each STL are bright
  lumen: median 680 and 626 HU against 57 and 45 HU around them). Metrics are computed only when this holds.
- Aneurysm sac candidate: morphological opening (heuristic) with volume, max inscribed diameter, max extent and a crude
  neck estimate. Dice/IoU/average surface distance/HD95 against the reference sac only for the sac candidate, only when
  registration is supported and the structures overlap.
- Structures served as separate VTP files: vessel, aneurysm candidate, reference STLs (only if registration is supported).

Frontend:

- `DicomWorkspace.jsx` rewritten: three linked planes, slice sliders, window level/width, seed by click, seed intensity and
  coordinates, ROI/threshold/homogeneity/mesh settings, preview before accepting, warnings, comparison, save/download,
  send to viewer, re-run with other settings.
- `AnatomyViewer.jsx` (new): separate structures with visibility, colour, opacity, isolate, clipping plane along X/Y/Z,
  camera presets, reset, click-to-select with coordinates, two-point distance measurement, and linking: clicking the 3D
  surface moves the CT slices to that point.
- `main.jsx`: surface normals are no longer listed as a scalar field; the missing example model gives a clear message.

## 3. Results on Dataset 008 (default settings)

| | Reference sac volume | Result |
|---|---|---|
| Aneurysm 1, seed at sac centre | 2.15 mL | vessel mask 1.76 mL, 0.4 MB VTP, 6.8k triangles; sac candidate 1.63-1.74 mL |
| Aneurysm 2, seed at sac centre | 0.25 mL | vessel mask 0.37-0.45 mL, 0.1-0.2 MB VTP; sac candidate 0.17 mL |

Sac candidate against the reference sac (registration supported):
aneurysm 1 Dice 0.85-0.88, IoU 0.74-0.79, average surface distance 0.6-0.7 mm, HD95 1.0-1.2 mm;
aneurysm 2 Dice 0.75, IoU 0.60, average surface distance 0.63 mm, HD95 1.4 mm.
The reference surfaces lie about 1 mm outside a half-maximum boundary (reference sac recall inside the vessel mask 57-80%),
so some disagreement is annotation convention, not necessarily error. Two cases are not a validation.

## 4. Tests

Passed: 11 pytest tests (metadata, coordinate round trip, seed validation, registration check, segmentation + mesh size
+ VTP readable by VTK + mesh inside volume bounds + reference agreement, unregistered reference not scored, sac vs reference,
full API flow incl. slices, probe, structures, 404/400 paths); `npm run build`; VTK.js (Node) reads the generated VTP
files; headless Chrome end-to-end: load dataset, jump to reference, preview, comparison, accept, 3D model renders, structures
panel, 3D click moves the slices, clipping toggle.
Not done / not possible here: no real GPU, so rendering was checked with a software renderer; not tested in Codespaces
itself; no uploaded-DICOM test with a second patient (only Dataset 008 exists); no clinician review.

## 5. Remaining limitations and next steps

- Two aneurysms in one dataset. Parameters were tuned on them; expect to adjust homogeneity/threshold on other scans.
- Sensitive result: aneurysm 1 leaks again when homogeneity is raised from 0.12 to about 0.2. The app warns when the result
  is unstable, but a warning is not proof of correctness. Check the red overlay on the original slices every time.
- The vessel segmentation covers vessels connected to the seed inside the ROI. Small vessels (under about 2 voxels) are lost
  by design. Vessel branches, "surrounding structures" (skull, brain) and automatic labelling are not implemented.
- The aneurysm sac is a heuristic (opening). It needs the seed inside the sac, has no true neck plane, no dome/neck
  separation, no blebs, no aspect/size ratio. The neck figure is only a rough interface estimate.
- Real neck planes, branch labelling and surrounding-structure segmentation need labelled data or a trained model
  (for example nnU-Net with CTA annotations). That is the right next step; none is faked here.
- Oblique/tilted volumes: the mesh uses the full direction matrix, display planes follow the voxel grid, and STL voxelisation
  for registration checks is disabled (reported as unsupported).
- Viewer: no fused CT slices inside the 3D scene, no curved/arbitrary clipping, no angle/area measurements, no saved
  sessions. Slices are linked by clicking the 3D surface and by the seed.
- Hemodynamics (CFD, WSS, OSI, PINN) are not created. The architecture keeps them separate: results come as VTP arrays.
- Uploaded DICOM goes through the browser to the API as individual files (no ZIP). Large series work but are slow.
