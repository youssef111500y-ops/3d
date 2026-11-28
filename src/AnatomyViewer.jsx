import React, { useEffect, useRef, useState } from 'react'
import '@kitware/vtk.js/Rendering/Profiles/Geometry'
import vtkGenericRenderWindow from '@kitware/vtk.js/Rendering/Misc/GenericRenderWindow'
import vtkXMLPolyDataReader from '@kitware/vtk.js/IO/XML/XMLPolyDataReader'
import vtkMapper from '@kitware/vtk.js/Rendering/Core/Mapper'
import vtkActor from '@kitware/vtk.js/Rendering/Core/Actor'
import vtkCellPicker from '@kitware/vtk.js/Rendering/Core/CellPicker'
import vtkSphereSource from '@kitware/vtk.js/Filters/Sources/SphereSource'
import vtkPlane from '@kitware/vtk.js/Common/DataModel/Plane'

const API = '/api'

const STRUCTURES = {
  vessel: { label: 'Vessels (segmentation)', color: '#d9534f', opacity: 0.55 },
  aneurysm: { label: 'Aneurysm sac (heuristic candidate)', color: '#f5c542', opacity: 1.0 },
  reference_1: { label: 'Reference STL 1 (annotation)', color: '#4aa3ff', opacity: 0.5 },
  reference_2: { label: 'Reference STL 2 (annotation)', color: '#7be0a0', opacity: 0.5 }
}

const hex = (c) => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255)
const btn = { padding: '6px 10px', border: '1px solid #3b5878', borderRadius: 6, background: '#173d55', color: '#e5edf8', cursor: 'pointer', fontSize: 12 }

/**
 * Multi-structure anatomical viewer.
 * props: token, names (available structure names), onPickPoint(physical_mm) to link slices.
 */
export default function AnatomyViewer({ token, names, onPickPoint, version }) {
  const containerRef = useRef(null)
  const viewRef = useRef(null)
  const actorsRef = useRef({})
  const markersRef = useRef([])
  const planeRef = useRef(vtkPlane.newInstance())
  const boundsRef = useRef([0, 1, 0, 1, 0, 1])
  const pickerRef = useRef(null)
  const measureRef = useRef(false)
  const pointsRef = useRef([])

  const [state, setState] = useState({})
  const [loadError, setLoadError] = useState('')
  const [clip, setClip] = useState({ on: false, axis: 2, pos: 0.5, flip: false })
  const [measureMode, setMeasureMode] = useState(false)
  const [measures, setMeasures] = useState([])
  const [picked, setPicked] = useState(null)

  useEffect(() => { measureRef.current = measureMode }, [measureMode])

  // create render window once
  useEffect(() => {
    const view = vtkGenericRenderWindow.newInstance({ background: [0.035, 0.055, 0.09] })
    view.setContainer(containerRef.current)
    view.resize()
    viewRef.current = view
    const picker = vtkCellPicker.newInstance()
    picker.setTolerance(0.005)
    pickerRef.current = picker
    const onResize = () => view.resize()
    window.addEventListener('resize', onResize)
    return () => { window.removeEventListener('resize', onResize); view.delete() }
  }, [])

  // (re)load structures whenever a new result is accepted
  useEffect(() => {
    let cancelled = false
    async function load() {
      const view = viewRef.current
      if (!view || !token) return
      const renderer = view.getRenderer()
      renderer.removeAllViewProps()
      actorsRef.current = {}
      markersRef.current = []
      pointsRef.current = []
      setMeasures([])
      setLoadError('')
      const next = {}
      const all = [0, 0, 0, 0, 0, 0].map(() => Infinity)
      let b = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity]
      const wanted = [...names, 'reference_1', 'reference_2'].filter((n, i, a) => a.indexOf(n) === i)
      for (const name of wanted) {
        try {
          const res = await fetch(`${API}/segment/${token}/mesh/${name}.vtp`)
          if (!res.ok) continue
          const reader = vtkXMLPolyDataReader.newInstance()
          reader.parseAsArrayBuffer(await res.arrayBuffer())
          const pd = reader.getOutputData(0)
          const mapper = vtkMapper.newInstance()
          mapper.setInputData(pd)
          mapper.setScalarVisibility(false)
          mapper.addClippingPlane(planeRef.current)
          if (name === 'aneurysm') {
            // the sac shares its surface with the vessel mesh: avoid z-fighting
            mapper.setResolveCoincidentTopologyToPolygonOffset()
            mapper.setRelativeCoincidentTopologyPolygonOffsetParameters(-2, -2)
          }
          const actor = vtkActor.newInstance()
          actor.setMapper(mapper)
          const cfg = STRUCTURES[name] || { color: '#cccccc', opacity: 1 }
          const rgb = hex(cfg.color)
          actor.getProperty().setColor(...rgb)
          actor.getProperty().setOpacity(cfg.opacity)
          actor.getProperty().setSpecular(0.3)
          // references are off by default; they are annotations, not reconstruction output
          const visible = !name.startsWith('reference_')
          actor.setVisibility(visible)
          renderer.addActor(actor)
          actorsRef.current[name] = actor
          const pb = pd.getBounds()
          if (visible) b = [Math.min(b[0], pb[0]), Math.max(b[1], pb[1]), Math.min(b[2], pb[2]), Math.max(b[3], pb[3]), Math.min(b[4], pb[4]), Math.max(b[5], pb[5])]
          next[name] = { visible, color: cfg.color, opacity: cfg.opacity, triangles: pd.getPolys().getNumberOfValues() / 4 }
        } catch (e) { /* structure unavailable */ }
      }
      if (cancelled) return
      if (!Number.isFinite(b[0])) { setLoadError('No structures could be loaded.'); return }
      boundsRef.current = b
      setState(next)
      renderer.resetCamera()
      view.getRenderWindow().render()
    }
    load()
    return () => { cancelled = true }
  }, [token, version])

  // appearance / clipping updates
  useEffect(() => {
    Object.entries(state).forEach(([name, s]) => {
      const a = actorsRef.current[name]
      if (!a) return
      a.setVisibility(s.visible)
      a.getProperty().setColor(...hex(s.color))
      a.getProperty().setOpacity(s.opacity)
    })
    viewRef.current?.getRenderWindow().render()
  }, [state])

  useEffect(() => {
    const b = boundsRef.current
    const lo = b[clip.axis * 2], hi = b[clip.axis * 2 + 1]
    const pos = lo + (hi - lo) * clip.pos
    const normal = [0, 0, 0]
    normal[clip.axis] = clip.flip ? -1 : 1
    const origin = [0, 0, 0]
    origin[clip.axis] = pos
    const plane = planeRef.current
    plane.setNormal(normal)
    plane.setOrigin(origin)
    Object.values(actorsRef.current).forEach(a => {
      const m = a.getMapper()
      m.removeAllClippingPlanes()
      if (clip.on) m.addClippingPlane(plane)
    })
    viewRef.current?.getRenderWindow().render()
  }, [clip, state])

  function setCamera(dir, up) {
    const view = viewRef.current
    if (!view) return
    const b = boundsRef.current
    const c = [(b[0] + b[1]) / 2, (b[2] + b[3]) / 2, (b[4] + b[5]) / 2]
    const size = Math.max(b[1] - b[0], b[3] - b[2], b[5] - b[4]) * 3 + 10
    const cam = view.getRenderer().getActiveCamera()
    cam.setFocalPoint(...c)
    cam.setPosition(c[0] + dir[0] * size, c[1] + dir[1] * size, c[2] + dir[2] * size)
    cam.setViewUp(...up)
    view.getRenderer().resetCameraClippingRange()
    view.getRenderer().resetCamera()
    view.getRenderWindow().render()
  }

  // click vs drag: only treat a press-release with almost no movement as a click
  const downRef = useRef(null)
  function onDown(e) { downRef.current = [e.clientX, e.clientY] }
  function onUp(e) {
    const d = downRef.current
    downRef.current = null
    if (!d || Math.hypot(e.clientX - d[0], e.clientY - d[1]) > 4 || e.button !== 0) return
    const view = viewRef.current
    const canvas = containerRef.current.querySelector('canvas')
    if (!view || !canvas) return
    const rect = canvas.getBoundingClientRect()
    const x = (e.clientX - rect.left) * canvas.width / rect.width
    const y = (rect.bottom - e.clientY) * canvas.height / rect.height
    const picker = pickerRef.current
    picker.pick([x, y, 0], view.getRenderer())
    if (picker.getCellId() < 0) return
    const pos = [...picker.getPickPosition()]
    const actor = (picker.getActors() || [])[0]
    const name = Object.entries(actorsRef.current).find(([, a]) => a === actor)?.[0]
    setPicked({ pos, name })
    addMarker(pos)
    if (measureRef.current) {
      pointsRef.current.push(pos)
      if (pointsRef.current.length === 2) {
        const [p, q] = pointsRef.current
        const dist = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
        setMeasures(m => [...m, { from: p, to: q, mm: dist }])
        pointsRef.current = []
      }
    } else if (onPickPoint) {
      onPickPoint(pos)   // links the 2D slice views to this 3D point
    }
  }

  function addMarker(pos) {
    const view = viewRef.current
    const b = boundsRef.current
    const radius = Math.max(b[1] - b[0], b[3] - b[2], b[5] - b[4]) * 0.012
    const src = vtkSphereSource.newInstance({ center: pos, radius, thetaResolution: 16, phiResolution: 16 })
    const m = vtkMapper.newInstance(); m.setInputConnection(src.getOutputPort())
    const a = vtkActor.newInstance(); a.setMapper(m); a.getProperty().setColor(1, 1, 1)
    view.getRenderer().addActor(a)
    markersRef.current.push(a)
    view.getRenderWindow().render()
  }

  function clearMarkers() {
    const r = viewRef.current.getRenderer()
    markersRef.current.forEach(a => r.removeActor(a))
    markersRef.current = []
    pointsRef.current = []
    setMeasures([])
    setPicked(null)
    viewRef.current.getRenderWindow().render()
  }

  function isolate(name) {
    setState(s => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, { ...v, visible: k === name }])))
  }
  const showAll = () => setState(s => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, { ...v, visible: !k.startsWith('reference_') }])))
  const upd = (name, patch) => setState(s => ({ ...s, [name]: { ...s[name], ...patch } }))

  return (
    <div style={{ marginTop: 20, background: '#0f1a2b', border: '1px solid #2f5f86', borderRadius: 10, padding: 14 }}>
      <h3 style={{ marginTop: 0 }}>Anatomical model</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(300px,2fr) minmax(260px,1fr)', gap: 14 }}>
        <div>
          <div ref={containerRef} onMouseDown={onDown} onMouseUp={onUp}
            style={{ height: 480, width: '100%', borderRadius: 8, overflow: 'hidden', cursor: measureMode ? 'crosshair' : 'grab', background: '#090e17' }} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
            <button style={btn} onClick={() => { viewRef.current.getRenderer().resetCamera(); viewRef.current.getRenderWindow().render() }}>Reset camera</button>
            <button style={btn} onClick={() => setCamera([0, -1, 0], [0, 0, 1])}>Anterior</button>
            <button style={btn} onClick={() => setCamera([0, 1, 0], [0, 0, 1])}>Posterior</button>
            <button style={btn} onClick={() => setCamera([-1, 0, 0], [0, 0, 1])}>Right</button>
            <button style={btn} onClick={() => setCamera([1, 0, 0], [0, 0, 1])}>Left</button>
            <button style={btn} onClick={() => setCamera([0, 0, 1], [0, 1, 0])}>Superior</button>
            <button style={btn} onClick={() => setCamera([0, 0, -1], [0, 1, 0])}>Inferior</button>
          </div>
          <small style={{ color: '#9db0c7' }}>
            Drag = rotate · wheel = zoom · right-drag = pan. Click the surface to place a marker
            {onPickPoint ? ' and jump the CT slices to that point' : ''}. Camera labels assume standard patient (LPS) coordinates.
          </small>
        </div>

        <div style={{ fontSize: 13 }}>
          <b>Structures</b>
          {Object.entries(state).map(([name, s]) => (
            <div key={name} style={{ background: '#1c2b40', borderRadius: 7, padding: 8, marginTop: 6 }}>
              <label>
                <input type="checkbox" checked={s.visible} onChange={e => upd(name, { visible: e.target.checked })} />{' '}
                {(STRUCTURES[name] || {}).label || name}
              </label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 }}>
                <input type="color" value={s.color} onChange={e => upd(name, { color: e.target.value })} />
                <input type="range" min="0.1" max="1" step="0.05" value={s.opacity} style={{ flex: 1 }}
                  onChange={e => upd(name, { opacity: Number(e.target.value) })} />
                <button style={btn} onClick={() => isolate(name)}>Isolate</button>
              </div>
              <small style={{ color: '#9db0c7' }}>{Math.round(s.triangles).toLocaleString()} triangles</small>
            </div>
          ))}
          <button style={{ ...btn, marginTop: 8 }} onClick={showAll}>Show reconstruction (hide references)</button>
          {loadError && <p style={{ color: '#ff8585' }}>{loadError}</p>}

          <div style={{ marginTop: 14 }}>
            <b>Clipping plane</b>
            <div>
              <label><input type="checkbox" checked={clip.on} onChange={e => setClip({ ...clip, on: e.target.checked })} /> Enable</label>
              {' '}
              <select value={clip.axis} onChange={e => setClip({ ...clip, axis: Number(e.target.value) })}
                style={{ background: '#0b1422', color: '#e5edf8', border: '1px solid #344963', borderRadius: 5 }}>
                <option value={0}>X (left-right)</option><option value={1}>Y (front-back)</option><option value={2}>Z (up-down)</option>
              </select>
              {' '}
              <label><input type="checkbox" checked={clip.flip} onChange={e => setClip({ ...clip, flip: e.target.checked })} /> Flip side</label>
            </div>
            <input type="range" min="0" max="1" step="0.005" value={clip.pos} style={{ width: '100%' }}
              onChange={e => setClip({ ...clip, pos: Number(e.target.value), on: true })} />
          </div>

          <div style={{ marginTop: 14 }}>
            <b>Measurement</b>
            <div>
              <label><input type="checkbox" checked={measureMode} onChange={e => { setMeasureMode(e.target.checked); pointsRef.current = [] }} /> Distance mode (click two surface points)</label>
            </div>
            {measures.map((m, i) => <div key={i}>#{i + 1}: <b>{m.mm.toFixed(2)} mm</b> (straight line)</div>)}
            <button style={{ ...btn, marginTop: 6 }} onClick={clearMarkers}>Clear markers</button>
          </div>

          {picked && (
            <div style={{ marginTop: 14, background: '#1c2b40', borderRadius: 7, padding: 8 }}>
              <b>Selected point</b><br />
              {picked.name ? (STRUCTURES[picked.name] || {}).label || picked.name : 'surface'}<br />
              patient coordinates (mm): [{picked.pos.map(v => v.toFixed(2)).join(', ')}]
            </div>
          )}
        </div>
      </div>
      <p style={{ color: '#9db0c7', fontSize: 12, marginBottom: 0 }}>
        Straight-line distances are measured on the reconstructed surface in millimetres and inherit its error
        (about one voxel, 0.5 to 0.7 mm in Dataset 008). Research use only.
      </p>
    </div>
  )
}
