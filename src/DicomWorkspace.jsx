import React, { useEffect, useMemo, useRef, useState } from 'react'
import AnatomyViewer from './AnatomyViewer.jsx'

// API calls go through the Vite dev-server proxy (/api -> http://127.0.0.1:8000).
const API = '/api'

const card = { background: '#1c2b40', borderRadius: 8, padding: 12 }
const field = {
  width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 7,
  border: '1px solid #344963', background: '#0b1422', color: '#e5edf8', marginTop: 5
}
const btn = (bg, disabled) => ({
  padding: '11px 16px', border: 0, borderRadius: 7, background: bg, color: 'white',
  fontWeight: 700, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1
})

async function api(path, options) {
  const res = await fetch(`${API}${path}`, options)
  if (!res.ok) {
    let msg = `Request failed (${res.status}).`
    try { msg = (await res.json()).detail || msg } catch { /* keep default */ }
    throw new Error(msg)
  }
  return res
}

// Maps a click on a displayed plane to voxel coordinates (see dicom_processing.extract_plane).
function clickToSeed(plane, col, row, seed, dims) {
  const [nx, ny, nz] = dims
  if (plane === 'axial') return [col, row, seed[2]]
  if (plane === 'coronal') return [col, seed[1], nz - 1 - row]
  return [seed[0], col, nz - 1 - row]
}

function seedToCross(plane, seed, dims) {
  const [nx, ny, nz] = dims
  if (plane === 'axial') return { col: seed[0] / nx, row: seed[1] / ny }
  if (plane === 'coronal') return { col: seed[0] / nx, row: (nz - 1 - seed[2]) / nz }
  return { col: seed[1] / ny, row: (nz - 1 - seed[2]) / nz }
}

function PlaneView({ plane, info, seed, setSeed, center, width, overlay, version }) {
  const dims = info.dimensions
  const index = plane === 'axial' ? seed[2] : plane === 'coronal' ? seed[1] : seed[0]
  const src = `${API}/slice/${info.token}?plane=${plane}&index=${index}&center=${center}&width=${width}` +
    `&overlay=${overlay ? 1 : 0}&v=${version}`
  const cross = seedToCross(plane, seed, dims)
  const aspect = info.plane_aspect[plane]

  function onClick(e) {
    const r = e.currentTarget.getBoundingClientRect()
    const nCols = plane === 'sagittal' ? dims[1] : dims[0]
    const nRows = plane === 'axial' ? dims[1] : dims[2]
    const col = Math.max(0, Math.min(nCols - 1, Math.floor((e.clientX - r.left) / r.width * nCols)))
    const row = Math.max(0, Math.min(nRows - 1, Math.floor((e.clientY - r.top) / r.height * nRows)))
    setSeed(clickToSeed(plane, col, row, seed, dims))
  }

  return (
    <div style={{ background: '#080d17', padding: 8, borderRadius: 9 }}>
      <div style={{ color: '#9db0c7', fontSize: 12, marginBottom: 4, textTransform: 'capitalize' }}>
        {plane} · slice {index}
      </div>
      <div onClick={onClick} style={{ position: 'relative', width: '100%', paddingTop: `${aspect * 100}%`, cursor: 'crosshair' }}>
        <img src={src} alt={`${plane} slice`} draggable={false}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', userSelect: 'none' }} />
        <div style={{ position: 'absolute', left: `${cross.col * 100}%`, top: 0, bottom: 0, width: 1, background: '#ffd84d', opacity: 0.8, pointerEvents: 'none' }} />
        <div style={{ position: 'absolute', top: `${cross.row * 100}%`, left: 0, right: 0, height: 1, background: '#ffd84d', opacity: 0.8, pointerEvents: 'none' }} />
      </div>
    </div>
  )
}

export default function DicomWorkspace({ patientCase, onModelReady }) {
  const [info, setInfo] = useState(null)
  const [seed, setSeed] = useState([0, 0, 0])
  const [probe, setProbe] = useState(null)
  const [wl, setWl] = useState({ center: 300, width: 1200 })
  const [settings, setSettings] = useState({
    roi_radius_mm: 25, threshold_fraction: 0.5, homogeneity: 0.12, boundary_grow_mm: 1.2,
    opening_radius_mm: 0.5, smoothing_sigma_mm: 0.4, exclude_bone: true, target_triangles: 120000,
    mesh_smooth_iterations: 15, lower: '', upper: ''
  })
  const [result, setResult] = useState(null)
  const [overlay, setOverlay] = useState(true)
  const [version, setVersion] = useState(0)
  const [refs, setRefs] = useState(null)
  const [compare, setCompare] = useState(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [debounced, setDebounced] = useState(wl)
  const [anatomyOpen, setAnatomyOpen] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setDebounced(wl), 200)
    return () => clearTimeout(t)
  }, [wl])

  // Seed coordinates + intensity are always shown (fetched after the user stops clicking).
  useEffect(() => {
    if (!info) return
    const t = setTimeout(async () => {
      try {
        const res = await api(`/probe/${info.token}?x=${seed[0]}&y=${seed[1]}&z=${seed[2]}`)
        setProbe(await res.json())
      } catch (e) { setProbe(null) }
    }, 150)
    return () => clearTimeout(t)
  }, [info, seed])

  useEffect(() => () => {
    // free the server-side volume when the component goes away
    if (info) fetch(`${API}/session/${info.token}`, { method: 'DELETE' }).catch(() => {})
  }, [info?.token])

  function resetState(summary) {
    setInfo(summary)
    setResult(null); setRefs(null); setCompare(null); setProbe(null)
    setSeed([Math.floor(summary.dimensions[0] / 2), Math.floor(summary.dimensions[1] / 2), summary.initial_slice])
    setWl(summary.default_window)
    setVersion(v => v + 1)
  }

  async function run(label, fn) {
    setError(''); setStatus(label); setBusy(true)
    try { await fn() } catch (e) { setError(e.message); setStatus('') } finally { setBusy(false) }
  }

  const loadLocal = () => run('Loading Research Dataset 008 (311 slices)...', async () => {
    const summary = await (await api('/inspect-local/008', { method: 'POST' })).json()
    resetState(summary)
    const r = await (await api(`/reference/008/info?token=${summary.token}`)).json()
    setRefs(r.references)
    setStatus(`Case 008 loaded: ${summary.file_count} slices. Click a vessel in any view to place the seed.`)
  })

  const loadUpload = () => run('Uploading and reading the DICOM series...', async () => {
    const files = patientCase?.imagingFiles || []
    if (!files.length) throw new Error('No DICOM files were selected in the registration form. Go back and choose the DICOM files, or load Dataset 008.')
    const form = new FormData()
    files.forEach(f => form.append('files', f))
    const summary = await (await api('/inspect', { method: 'POST', body: form })).json()
    resetState(summary)
    setStatus(`Series loaded: ${summary.dimensions.join(' x ')} voxels. Click a vessel to place the seed.`)
  })

  // 3D point (patient mm) -> voxel index -> slice views follow
  function pickFromModel(p) {
    if (!info) return
    const D = info.direction, o = info.origin, s = info.spacing
    const d = [p[0] - o[0], p[1] - o[1], p[2] - o[2]]
    const idx = [0, 1, 2].map(c => (D[c] * d[0] + D[3 + c] * d[1] + D[6 + c] * d[2]) / s[c])
    setSeed(idx.map((v, i) => Math.max(0, Math.min(info.dimensions[i] - 1, Math.round(v)))))
    setStatus('Slices moved to the point picked on the 3D model.')
  }

  function body() {
    const s = settings
    const out = { token: info.token, seed, ...s }
    out.lower = s.lower === '' ? null : Number(s.lower)
    out.upper = s.upper === '' ? null : Number(s.upper)
    ;['roi_radius_mm', 'threshold_fraction', 'homogeneity', 'boundary_grow_mm', 'opening_radius_mm',
      'smoothing_sigma_mm', 'target_triangles', 'mesh_smooth_iterations'].forEach(k => { out[k] = Number(s[k]) })
    return out
  }

  const doSegment = () => run('Segmenting and building the surface (a few seconds)...', async () => {
    setCompare(null)
    const res = await (await api('/segment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body())
    })).json()
    setResult(res); setOverlay(true); setVersion(v => v + 1); setAnatomyOpen(true)
    setStatus('Preview ready. Check the red overlay on the original slices before accepting the model.')
    if (info.case_id) {
      try {
        setCompare(await (await api(`/compare-reference/${info.case_id}?token=${info.token}`)).json())
      } catch { /* reference comparison is optional */ }
    }
  })

  const accept = () => run('Sending the model to the 3D Viewer...', async () => {
    const blob = await (await api(`/segment/${info.token}/mesh.vtp`)).blob()
    const file = new File([blob], `${patientCase?.patientId || info.case_id || 'case'}_segmented.vtp`, { type: 'application/vnd.vtk.vtp' })
    onModelReady(file)
    setStatus('Model sent to the 3D Viewer below.')
  })

  const saveServer = () => run('Saving VTP...', async () => {
    const r = await (await api(`/segment/${info.token}/save?name=${encodeURIComponent(patientCase?.patientId || info.case_id || 'segmentation')}`, { method: 'POST' })).json()
    setStatus(`Saved ${(r.size_bytes / 1e6).toFixed(2)} MB to ${r.saved_to} on the server.`)
  })

  const set = (k) => (e) => setSettings(s => ({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }))
  const num = (label, k, min, max, step, hint) => (
    <label style={{ color: '#b8c8dc', fontSize: 12 }} title={hint}>
      {label}
      <input type="number" min={min} max={max} step={step} value={settings[k]} onChange={set(k)} style={field} />
    </label>
  )
  const seedOk = info && info.dimensions.every((d, i) => seed[i] >= 0 && seed[i] < d)

  return (
    <section style={{ background: '#111d30', border: '1px solid #287fa9', borderRadius: 12, padding: 22, margin: '20px 0', color: '#e5edf8' }}>
      <h2>04 · DICOM Processing & 3D Reconstruction</h2>
      <p style={{ color: '#9db0c7', lineHeight: 1.7, fontSize: 14 }}>
        Load a CT angiography series, click inside a bright vessel to set the seed, preview the segmentation on the
        original slices, then accept it to send the surface to the 3D Viewer.
      </p>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button disabled={busy} onClick={loadLocal} style={btn('#173d55', busy)}>Load Research Dataset 008</button>
        <button disabled={busy} onClick={loadUpload} style={btn('#287fa9', busy)}>Load DICOM from registration form</button>
      </div>

      {info && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10, marginTop: 18 }}>
            {[
              ['Volume', info.dimensions.join(' × ')],
              ['Spacing (mm)', info.spacing.map(v => v.toFixed(3)).join(' × ')],
              ['Modality', info.modality || 'unknown'],
              ['Intensity range', info.intensity_range.join(' to ')],
              ['Slices', info.file_count]
            ].map(([l, v]) => (
              <div key={l} style={card}><small style={{ color: '#9db0c7' }}>{l}</small><div style={{ fontWeight: 700, marginTop: 4 }}>{v}</div></div>
            ))}
          </div>

          <h3 style={{ marginTop: 22 }}>1. Review slices and place the seed</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(260px,1fr))', gap: 12 }}>
            {['axial', 'coronal', 'sagittal'].map(p => (
              <PlaneView key={p} plane={p} info={info} seed={seed} setSeed={setSeed}
                center={Math.round(debounced.center)} width={Math.round(debounced.width)}
                overlay={overlay && !!result} version={version} />
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 12, marginTop: 14 }}>
            {['X', 'Y', 'Z'].map((l, i) => (
              <label key={l} style={{ color: '#b8c8dc', fontSize: 12 }}>
                Seed {l} (slice index)
                <input type="number" min="0" max={info.dimensions[i] - 1} value={seed[i]} style={field}
                  onChange={e => { const n = [...seed]; n[i] = Number(e.target.value); setSeed(n) }} />
                <input type="range" min="0" max={info.dimensions[i] - 1} value={Math.min(seed[i], info.dimensions[i] - 1)}
                  onChange={e => { const n = [...seed]; n[i] = Number(e.target.value); setSeed(n) }} style={{ width: '100%' }} />
              </label>
            ))}
            <label style={{ color: '#b8c8dc', fontSize: 12 }}>
              Window level
              <input type="range" min="-500" max="2000" value={wl.center} onChange={e => setWl({ ...wl, center: Number(e.target.value) })} style={{ width: '100%' }} />
              <span>{Math.round(wl.center)}</span>
            </label>
            <label style={{ color: '#b8c8dc', fontSize: 12 }}>
              Window width
              <input type="range" min="50" max="4000" value={wl.width} onChange={e => setWl({ ...wl, width: Number(e.target.value) })} style={{ width: '100%' }} />
              <span>{Math.round(wl.width)}</span>
            </label>
          </div>

          <div style={{ ...card, marginTop: 12, fontSize: 13 }}>
            {!seedOk && <span style={{ color: '#ff8585' }}>Seed is outside the volume.</span>}
            {seedOk && probe && (
              <>
                Seed voxel [{probe.seed.join(', ')}] · intensity <b>{probe.intensity}</b> (local median {probe.local_median}) ·
                patient coordinates (mm) [{probe.physical_mm.join(', ')}]
                {probe.looks_like_contrast_lumen === false && (
                  <div style={{ color: '#f2c879', marginTop: 6 }}>
                    This point does not look like contrast-filled vessel (it is dark for a CT angiogram). Click inside a bright vessel.
                  </div>
                )}
                {probe.looks_like_contrast_lumen === true && (
                  <div style={{ color: '#80d8a5', marginTop: 6 }}>Bright enough to be vessel lumen.</div>
                )}
              </>
            )}
            {refs && (
              <div style={{ marginTop: 8 }}>
                Reference aneurysm locations in this dataset:{' '}
                {refs.map(r => (
                  <button key={r.name} onClick={() => { setSeed(r.centroid_index_xyz); setResult(null) }}
                    style={{ ...btn('#2e4a6a', false), padding: '5px 10px', marginRight: 6, fontSize: 12 }}>
                    {r.name} ({r.registration.supported ? 'registration supported' : 'registration NOT supported'})
                  </button>
                ))}
              </div>
            )}
          </div>

          <h3 style={{ marginTop: 22 }}>2. Segmentation settings</h3>
          <p style={{ color: '#f2c879', fontSize: 12 }}>
            Thresholds are computed from the seed (half-way between background and the local lumen intensity), not fixed.
            Leave Lower/Upper empty for adaptive mode. These are research settings, not validated clinical values.
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 12 }}>
            {num('ROI radius (mm)', 'roi_radius_mm', 8, 60, 1, 'Region around the seed that is processed.')}
            {num('Threshold fraction', 'threshold_fraction', 0.2, 0.8, 0.05, 'Lower threshold = background + fraction x (lumen - background).')}
            {num('Homogeneity', 'homogeneity', 0.03, 0.3, 0.01, 'Max local texture. Lower = stricter, less leakage into bone.')}
            {num('Boundary growth (mm)', 'boundary_grow_mm', 0, 3, 0.1, 'Restores the vessel wall after the homogeneity gate.')}
            {num('Opening radius (mm)', 'opening_radius_mm', 0, 2, 0.1, 'Cuts thin bridges to other structures.')}
            {num('Smoothing sigma (mm)', 'smoothing_sigma_mm', 0, 1.5, 0.1)}
            {num('Target triangles', 'target_triangles', 5000, 1000000, 5000, 'Mesh decimation target.')}
            {num('Mesh smoothing iterations', 'mesh_smooth_iterations', 0, 60, 1)}
            <label style={{ color: '#b8c8dc', fontSize: 12 }}>Manual lower (optional)
              <input type="number" value={settings.lower} onChange={set('lower')} style={field} placeholder="adaptive" /></label>
            <label style={{ color: '#b8c8dc', fontSize: 12 }}>Manual upper (optional)
              <input type="number" value={settings.upper} onChange={set('upper')} style={field} placeholder="none" /></label>
            <label style={{ color: '#b8c8dc', fontSize: 12, alignSelf: 'end' }}>
              <input type="checkbox" checked={settings.exclude_bone} onChange={set('exclude_bone')} /> Exclude bone (CT)
            </label>
          </div>

          <button disabled={busy || !seedOk} onClick={doSegment} style={{ ...btn('#23865d', busy || !seedOk), marginTop: 16, width: '100%' }}>
            {result ? 'Re-run segmentation with these settings' : '3. Preview segmentation'}
          </button>

          {result && (
            <div style={{ ...card, marginTop: 16 }}>
              <h3 style={{ marginTop: 0 }}>Preview result</h3>
              <label style={{ fontSize: 13 }}>
                <input type="checkbox" checked={overlay} onChange={e => setOverlay(e.target.checked)} /> Show red overlay on slices
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 8, margin: '10px 0', fontSize: 13 }}>
                <div>Volume: <b>{result.volume_ml} mL</b></div>
                <div>Lower threshold: <b>{Math.round(result.lower_threshold)}</b> ({result.threshold_mode.split(' ')[0]})</div>
                <div>Lumen estimate: <b>{Math.round(result.lumen_intensity_estimate)}</b></div>
                <div>Mesh: <b>{result.mesh_triangles.toLocaleString()}</b> triangles</div>
                <div>File size: <b>{result.mesh_size_mb} MB</b></div>
                <div>Time: <b>{result.processing_seconds}s</b></div>
              </div>
              {result.warnings.map((w, i) => (
                <p key={i} style={{ color: '#f2c879', fontSize: 13, margin: '6px 0' }}>⚠ {w}</p>
              ))}
              <p style={{ color: '#9db0c7', fontSize: 12 }}>{result.disclaimer}</p>

              {result.aneurysm_candidate && (
                <div style={{ marginTop: 10, fontSize: 13 }}>
                  <b>Aneurysm sac candidate</b>{' '}
                  {result.aneurysm_candidate.found ? (
                    <>
                      <div>Volume <b>{result.aneurysm_candidate.volume_ml} mL</b> · max inscribed diameter <b>{result.aneurysm_candidate.max_inscribed_diameter_mm} mm</b> · max extent <b>{result.aneurysm_candidate.max_extent_mm} mm</b>
                        {result.aneurysm_candidate.neck_equivalent_diameter_mm_approx != null && <> · neck (crude) ≈ {result.aneurysm_candidate.neck_equivalent_diameter_mm_approx} mm</>}</div>
                      <small style={{ color: '#f2c879' }}>{result.aneurysm_candidate.caveat}</small>
                    </>
                  ) : <span style={{ color: '#f2c879' }}>not found: {result.aneurysm_candidate.reason}</span>}
                </div>
              )}

              {compare && compare.sac_candidate_vs_reference && compare.sac_candidate_vs_reference.some(r => r.computed) && (
                <div style={{ marginTop: 10, fontSize: 13 }}>
                  <b>Sac candidate vs reference sac (same structure, registration supported)</b>
                  {compare.sac_candidate_vs_reference.filter(r => r.computed).map(r => (
                    <div key={r.reference}>{r.reference}: Dice <b>{r.dice}</b> · IoU <b>{r.iou}</b> · avg surface distance {r.avg_surface_distance_mm} mm · HD95 {r.hausdorff_95_mm} mm · max {r.hausdorff_max_mm} mm</div>
                  ))}
                </div>
              )}

              {compare && (
                <div style={{ marginTop: 10, fontSize: 13 }}>
                  <b>Comparison with reference STL files</b>
                  {compare.results.map(r => (
                    <div key={r.reference} style={{ marginTop: 6 }}>
                      {r.reference}:{' '}
                      {r.computed
                        ? <>reference sac inside segmentation <b>{(r.reference_recall * 100).toFixed(0)}%</b> · surface distance mean {r.ref_to_seg_mean_mm} mm, 95th pct {r.ref_to_seg_p95_mm} mm, max {r.ref_to_seg_max_mm} mm (voxel {r.voxel_size_mm[0]} mm)</>
                        : <span style={{ color: '#f2c879' }}>not computed: {r.reason}</span>}
                    </div>
                  ))}
                  <small style={{ color: '#9db0c7' }}>{compare.warning} Dice/IoU are not shown because the reference contains only the sacs.</small>
                </div>
              )}

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 14 }}>
                <button disabled={busy} onClick={accept} style={btn('#23865d', busy)}>4. Accept and send to 3D Viewer</button>
                <button disabled={busy} onClick={saveServer} style={btn('#2e4a6a', busy)}>Save VTP on server (data/output)</button>
                <a href={`${API}/segment/${info.token}/mesh.vtp`} download="segmented_surface.vtp"
                  style={{ ...btn('#2e4a6a', false), textDecoration: 'none' }}>Download VTP</a>
              </div>
            </div>
          )}
          {result && anatomyOpen && (
            <AnatomyViewer token={info.token} names={result.structures || ['vessel']} version={version} onPickPoint={pickFromModel} />
          )}
        </>
      )}

      {status && <p style={{ color: '#80d8a5', marginTop: 15 }}>{status}</p>}
      {error && <p style={{ color: '#ff8585', marginTop: 15 }}>{error}</p>}

      <p style={{ color: '#9db0c7', fontSize: 12, lineHeight: 1.6, marginTop: 18 }}>
        Research prototype, not a medical device. The surface is an intensity-based lumen segmentation of the vessels
        connected to the seed. It does not label the aneurysm neck or dome, and it contains geometry only: no CFD,
        WSS or OSI values are created from DICOM data.
      </p>
    </section>
  )
}
