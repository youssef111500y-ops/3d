import React, { useState } from 'react'

// Route API calls through the Vite dev-server proxy. This keeps the browser
// on the same origin and avoids Codespaces port-visibility/CORS issues.
const apiBase = () => '/api'

const fieldStyle = {
  width: '100%',
  boxSizing: 'border-box',
  padding: 10,
  borderRadius: 7,
  border: '1px solid #344963',
  background: '#0b1422',
  color: '#e5edf8',
  marginTop: 7
}

export default function DicomWorkspace({ patientCase, onModelReady }) {
  const [token, setToken] = useState('')
  const [dimensions, setDimensions] = useState(null)
  const [spacing, setSpacing] = useState(null)
  const [preview, setPreview] = useState('')
  const [seed, setSeed] = useState([0, 0, 0])
  const [lower, setLower] = useState(150)
  const [upper, setUpper] = useState(1000)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function inspectDicom() {
    setError('')
    setStatus('')
    setToken('')
    setPreview('')
    setDimensions(null)

    const files = patientCase?.imagingFiles || []
    if (!files.length) {
      setError('No DICOM files were selected in the registration form.')
      return
    }

    const form = new FormData()
    files.forEach(file => form.append('files', file))

    setBusy(true)
    setStatus('Uploading and reading DICOM series...')

    try {
      const response = await fetch(`${apiBase()}/inspect`, {
        method: 'POST',
        body: form
      })
      const result = await response.json()

      if (!response.ok) throw new Error(result.detail || 'DICOM inspection failed.')

      setToken(result.token)
      setDimensions(result.dimensions)
      setSpacing(result.spacing)
      setSeed([
        Math.floor(result.dimensions[0] / 2),
        Math.floor(result.dimensions[1] / 2),
        result.preview_slice
      ])
      setPreview(`data:image/png;base64,${result.preview}`)
      setStatus('DICOM volume loaded. Click the axial image to select a seed point.')
    } catch (e) {
      setError(e.message)
      setStatus('')
    } finally {
      setBusy(false)
    }
  }


  async function inspectLocalCase() {
    setError('')
    setStatus('')
    setToken('')
    setPreview('')
    setDimensions(null)
    setBusy(true)
    setStatus('Loading local research Dataset 008...')

    try {
      const response = await fetch(`${apiBase()}/inspect-local/008`, {
        method: 'POST'
      })
      const result = await response.json()

      if (!response.ok) {
        throw new Error(result.detail || 'Could not load Dataset 008.')
      }

      setToken(result.token)
      setDimensions(result.dimensions)
      setSpacing(result.spacing)
      setSeed([
        Math.floor(result.dimensions[0] / 2),
        Math.floor(result.dimensions[1] / 2),
        result.preview_slice
      ])
      setPreview(`data:image/png;base64,${result.preview}`)

      const annotationNames = (result.annotations || [])
        .map(item => item.name)
        .join(', ')

      setStatus(
        `Case ${result.case_id} loaded: ${result.dicom_file_count} DICOM files. ` +
        `Reference STL files detected: ${annotationNames}.`
      )
    } catch (e) {
      setError(e.message)
      setStatus('')
    } finally {
      setBusy(false)
    }
  }

  function selectSeed(event) {
    if (!dimensions) return
    const rect = event.currentTarget.getBoundingClientRect()
    const x = Math.max(0, Math.min(
      dimensions[0] - 1,
      Math.floor((event.clientX - rect.left) / rect.width * dimensions[0])
    ))
    const y = Math.max(0, Math.min(
      dimensions[1] - 1,
      Math.floor((event.clientY - rect.top) / rect.height * dimensions[1])
    ))
    setSeed([x, y, seed[2]])
  }

  async function generateSurface() {
    if (!token) return
    setError('')
    setBusy(true)
    setStatus('Running seed-based segmentation and generating VTP surface...')

    try {
      const response = await fetch(`${apiBase()}/segment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          seed,
          lower: Number(lower),
          upper: Number(upper)
        })
      })

      if (!response.ok) {
        let message = 'Segmentation failed.'
        try {
          const data = await response.json()
          message = data.detail || message
        } catch {}
        throw new Error(message)
      }

      const blob = await response.blob()
      const file = new File(
        [blob],
        `${patientCase.patientId || 'case'}_segmented.vtp`,
        { type: 'application/vnd.vtk.vtp' }
      )

      onModelReady(file)
      setStatus('VTP surface generated and sent to the existing 3D Viewer.')
    } catch (e) {
      setError(e.message)
      setStatus('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section style={{
      background: '#111d30',
      border: '1px solid #287fa9',
      borderRadius: 12,
      padding: 22,
      margin: '20px 0',
      color: '#e5edf8'
    }}>
      <h2>04 · DICOM Processing & 3D Reconstruction</h2>
      <p style={{ color: '#9db0c7', lineHeight: 1.7 }}>
        Process the selected DICOM series, inspect an axial slice, choose a
        seed voxel inside the vessel, and generate an initial surface mesh.
      </p>

      <button
        disabled={busy}
        onClick={inspectLocalCase}
        style={{
          marginRight: 10,
          marginBottom: 12,
          padding: '12px 18px',
          border: '1px solid #55b8d4',
          borderRadius: 7,
          background: '#173d55',
          color: 'white',
          cursor: busy ? 'wait' : 'pointer',
          fontWeight: 700
        }}
      >
        Load Research Dataset 008
      </button>

      <button
        disabled={busy}
        onClick={inspectDicom}
        style={{
          padding: '12px 18px',
          border: 0,
          borderRadius: 7,
          background: '#287fa9',
          color: 'white',
          cursor: busy ? 'wait' : 'pointer',
          fontWeight: 700
        }}
      >
        {busy ? 'Processing...' : '1. Load DICOM Series'}
      </button>

      {dimensions && (
        <>
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))',
            gap: 10,
            marginTop: 18
          }}>
            {[
              ['Volume dimensions', dimensions.join(' × ')],
              ['Voxel spacing (mm)', spacing.map(v => Number(v).toFixed(3)).join(' × ')],
              ['Axial slice', seed[2]]
            ].map(([label, value]) => (
              <div key={label} style={{
                background: '#1c2b40',
                borderRadius: 8,
                padding: 12
              }}>
                <small style={{ color: '#9db0c7' }}>{label}</small>
                <div style={{ fontWeight: 700, marginTop: 5 }}>{value}</div>
              </div>
            ))}
          </div>

          <h3 style={{ marginTop: 22 }}>2. Select Vessel Seed Point</h3>
          <p style={{ color: '#9db0c7', fontSize: 13 }}>
            Click inside the vessel lumen on the axial image. The current
            implementation uses the middle axial slice; change the Z index
            below to inspect another slice.
          </p>

          {preview && (
            <div style={{
              maxWidth: 520,
              background: '#080d17',
              padding: 10,
              borderRadius: 9
            }}>
              <img
                src={preview}
                alt="DICOM axial preview"
                onClick={selectSeed}
                style={{
                  display: 'block',
                  width: '100%',
                  cursor: 'crosshair',
                  imageRendering: 'auto'
                }}
              />
              <small style={{ color: '#9db0c7' }}>
                Click image to set X and Y seed coordinates.
              </small>
            </div>
          )}

          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))',
            gap: 12,
            marginTop: 15
          }}>
            {['X seed', 'Y seed', 'Z slice'].map((label, i) => (
              <label key={label} style={{ color: '#b8c8dc', fontSize: 13 }}>
                {label}
                <input
                  type="number"
                  min="0"
                  max={dimensions[i] - 1}
                  value={seed[i]}
                  onChange={e => {
                    const next = [...seed]
                    next[i] = Number(e.target.value)
                    setSeed(next)
                  }}
                  style={fieldStyle}
                />
              </label>
            ))}
          </div>

          <h3 style={{ marginTop: 22 }}>3. Segmentation Intensity Range</h3>
          <p style={{ color: '#f2c879', fontSize: 12 }}>
            Thresholds depend on modality and acquisition. These are editable
            starting values, not validated clinical thresholds.
          </p>

          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))',
            gap: 12
          }}>
            <label style={{ color: '#b8c8dc', fontSize: 13 }}>
              Lower intensity
              <input type="number" value={lower}
                onChange={e => setLower(e.target.value)}
                style={fieldStyle} />
            </label>
            <label style={{ color: '#b8c8dc', fontSize: 13 }}>
              Upper intensity
              <input type="number" value={upper}
                onChange={e => setUpper(e.target.value)}
                style={fieldStyle} />
            </label>
          </div>

          <button
            disabled={busy || !token || lower === '' || upper === '' || Number(lower) >= Number(upper)}
            onClick={generateSurface}
            style={{
              marginTop: 18,
              width: '100%',
              padding: 14,
              border: 0,
              borderRadius: 7,
              background: '#23865d',
              color: 'white',
              fontWeight: 700,
              cursor: busy ? 'wait' : 'pointer'
            }}
          >
            4. Segment & Generate VTP
          </button>
        </>
      )}

      {status && <p style={{ color: '#80d8a5', marginTop: 15 }}>{status}</p>}
      {error && <p style={{ color: '#ff8585', marginTop: 15 }}>{error}</p>}

      <p style={{ color: '#9db0c7', fontSize: 12, lineHeight: 1.6, marginTop: 18 }}>
        Research prototype only. Connected-threshold segmentation extracts
        voxels connected to the selected seed within the chosen intensity
        range. It does not identify the aneurysm neck or isolate the aneurysm
        sac automatically. Review the generated surface before research use.
        The generated VTP contains geometry only, not CFD hemodynamic fields.
      </p>
    </section>
  )
}
