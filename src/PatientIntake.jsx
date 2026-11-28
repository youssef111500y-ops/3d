
import React, { useState } from 'react'

const inputStyle = {
  width: '100%',
  boxSizing: 'border-box',
  padding: 12,
  borderRadius: 8,
  border: '1px solid #344963',
  background: '#0b1422',
  color: '#e5edf8',
  marginTop: 7
}

const labelStyle = {
  display: 'block',
  color: '#b8c8dc',
  fontSize: 13,
  fontWeight: 600
}

const panelStyle = {
  background: '#111d30',
  border: '1px solid #293b55',
  borderRadius: 12,
  padding: 22,
  marginTop: 20,
  color: '#e5edf8'
}

export default function PatientIntake({ onCreate }) {
  const [data, setData] = useState({
    patientId: '',
    imagingFiles: [],
    age: '',
    sex: '',
    hypertension: 'Unknown',
    smoking: 'Unknown',
    history: '',
    location: '',
    type: 'Saccular',
    maxDiameter: '',
    domeHeight: '',
    domeWidth: '',
    neckWidth: '',
    vesselDiameter: '',
    irregularity: 'Unknown',
    daughterSac: 'Unknown',
    notes: ''
  })

  function update(key, value) {
    setData(old => ({ ...old, [key]: value }))
  }

  function field(label, key, options = null, required = false) {
    return (
      <label style={labelStyle}>
        {label}{required ? ' *' : ''}
        {options ? (
          <select
            style={inputStyle}
            value={data[key]}
            required={required}
            onChange={e => update(key, e.target.value)}
          >
            {options.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        ) : (
          <input
            style={inputStyle}
            value={data[key]}
            required={required}
            type={['age','maxDiameter','domeHeight','domeWidth','neckWidth','vesselDiameter'].includes(key) ? 'number' : 'text'}
            min={['age','maxDiameter','domeHeight','domeWidth','neckWidth','vesselDiameter'].includes(key) ? 0 : undefined}
            step="any"
            onChange={e => update(key, e.target.value)}
          />
        )}
      </label>
    )
  }

  return (
    <main style={{
      minHeight: '100vh',
      background: '#0b1422',
      color: '#e5edf8',
      padding: '32px 18px'
    }}>
      <div style={{ maxWidth: 1000, margin: 'auto' }}>
        <span style={{ color: '#65c9dc', fontSize: 12, letterSpacing: 2 }}>
          CEREBRAL ANEURYSM RESEARCH PLATFORM
        </span>
        <h1 style={{ fontSize: 30, marginBottom: 8 }}>
          Create New Patient Case
        </h1>
        <p style={{ color: '#9db0c7' }}>
          Enter clinical and aneurysm information to create a research case.
        </p>

        <form onSubmit={e => {
          e.preventDefault()
          onCreate({ ...data, caseId: `CASE-${Date.now()}` })
        }}>
          <section style={panelStyle}>
            <h2>01 · Patient Information</h2>
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))',
              gap: 16,
              marginTop: 20
            }}>
              {field('Patient Research ID', 'patientId', null, true)}
              {field('Age (years)', 'age', null, true)}
              {field('Sex', 'sex', ['Female','Male','Not recorded'], true)}
              {field('Hypertension', 'hypertension', ['Unknown','Yes','No'])}
              {field('Smoking Status', 'smoking', ['Unknown','Never','Former','Current'])}
              {field('Medical History', 'history')}
            </div>
          </section>

          <section style={panelStyle}>
            <h2>02 · Aneurysm Characteristics</h2>
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))',
              gap: 16,
              marginTop: 20
            }}>
              {field('Aneurysm Location', 'location', null, true)}
              {field('Aneurysm Type', 'type', ['Saccular','Fusiform','Dissecting','Other','Unknown'])}
              {field('Maximum Diameter (mm)', 'maxDiameter')}
              {field('Dome Height (mm)', 'domeHeight')}
              {field('Dome Width (mm)', 'domeWidth')}
              {field('Neck Width (mm)', 'neckWidth')}
              {field('Parent Vessel Diameter (mm)', 'vesselDiameter')}
              {field('Irregular Shape', 'irregularity', ['Unknown','Yes','No'])}
              {field('Daughter Sac / Blebs', 'daughterSac', ['Unknown','Yes','No'])}
            </div>

            <label style={labelStyle}>
              Additional Clinical Notes
              <textarea
                rows={4}
                value={data.notes}
                onChange={e => update('notes', e.target.value)}
                style={{ ...inputStyle, resize: 'vertical' }}
              />
            </label>
            <p style={{ color: '#9db0c7', fontSize: 12, lineHeight: 1.6 }}>
              Leave unavailable measurements empty. Do not estimate missing clinical values.
            </p>
          </section>


          <section style={panelStyle}>
            <h2>03 · Medical Imaging</h2>
            <p style={{ color: '#9db0c7', lineHeight: 1.7 }}>
              Select the medical imaging files associated with this research case.
              DICOM series can contain multiple files.
            </p>

            <label style={labelStyle}>
              Imaging Modality
              <select
                style={inputStyle}
                value={data.imagingModality || 'CTA'}
                onChange={e => update('imagingModality', e.target.value)}
              >
                <option value="CTA">CTA</option>
                <option value="MRA">MRA</option>
                <option value="DSA">DSA</option>
                <option value="Other">Other / Not specified</option>
              </select>
            </label>

            <label style={{ ...labelStyle, marginTop: 18 }}>
              DICOM Files
              <input
                type="file"
                multiple
                accept=".dcm,.dicom,application/dicom,.zip"
                onChange={e => update('imagingFiles', Array.from(e.target.files || []))}
                style={{
                  ...inputStyle,
                  padding: 14,
                  cursor: 'pointer'
                }}
              />
            </label>

            {data.imagingFiles?.length > 0 && (
              <div style={{
                marginTop: 14,
                padding: 14,
                borderRadius: 8,
                background: '#1c2b40'
              }}>
                <strong>{data.imagingFiles.length} file(s) selected</strong>
                <ul style={{ color: '#b8c8dc', paddingLeft: 20 }}>
                  {data.imagingFiles.map((file, index) => (
                    <li key={`${file.name}-${index}`} style={{
                      marginTop: 7,
                      overflowWrap: 'anywhere'
                    }}>
                      {file.name}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p style={{ color: '#f2c879', fontSize: 12, lineHeight: 1.6 }}>
              File selection only: DICOM parsing, segmentation, and patient-specific
              3D reconstruction are not implemented yet.
            </p>
          </section>

          <section style={{ ...panelStyle, borderColor: '#287fa9' }}>
            <h3>Research Prototype Notice</h3>
            <p style={{ color: '#9db0c7', lineHeight: 1.7 }}>
              The current 3D viewer will display the existing example VTP dataset.
              It is not a patient-specific reconstruction from the entered measurements.
              Medical imaging reconstruction will be integrated in a later stage.
            </p>
            <button type="submit" style={{
              width: '100%',
              padding: 15,
              border: 0,
              borderRadius: 8,
              background: '#287fa9',
              color: 'white',
              fontWeight: 700,
              fontSize: 16,
              cursor: 'pointer'
            }}>
              Create Case & Open 3D Lab
            </button>
          </section>
        </form>
      </div>
    </main>
  )
}
