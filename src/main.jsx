
import React, { useEffect, useRef, useState } from 'react'
import PatientIntake from './PatientIntake.jsx'
import DicomWorkspace from './DicomWorkspace.jsx'
import { createRoot } from 'react-dom/client'

import '@kitware/vtk.js/Rendering/Profiles/Geometry'
import vtkGenericRenderWindow from '@kitware/vtk.js/Rendering/Misc/GenericRenderWindow'
import vtkXMLPolyDataReader from '@kitware/vtk.js/IO/XML/XMLPolyDataReader'
import vtkMapper from '@kitware/vtk.js/Rendering/Core/Mapper'
import vtkActor from '@kitware/vtk.js/Rendering/Core/Actor'
import vtkColorTransferFunction from '@kitware/vtk.js/Rendering/Core/ColorTransferFunction'
import vtkCellPicker from '@kitware/vtk.js/Rendering/Core/CellPicker'
import vtkSphereSource from '@kitware/vtk.js/Filters/Sources/SphereSource'
import vtkPolyData from '@kitware/vtk.js/Common/DataModel/PolyData.js'
import vtkPoints from '@kitware/vtk.js/Common/Core/Points.js'
import vtkCellArray from '@kitware/vtk.js/Common/Core/CellArray.js'

import './style.css'

function VisualizationLab({ patientCase, onNewCase }) {
  const containerRef = useRef(null)
  const comparisonContainerRef = useRef(null)
  const comparisonVtkRef = useRef(null)
  const comparisonMapperRef = useRef(null)
  const comparisonLutRef = useRef(null)
  const vtkRef = useRef(null)
  const mapperRef = useRef(null)
  const polyDataRef = useRef(null)
  const lutRef = useRef(null)
  const pickerRef = useRef(null)
  const markerRef = useRef(null)
  const markerSourceRef = useRef(null)
  const comparisonPolyDataRef = useRef(null)
  const mainVectorActorRef = useRef(null)
  const comparisonVectorActorRef = useRef(null)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [fileName, setFileName] = useState('C0001.vtp')
  const [availableFiles, setAvailableFiles] = useState([])
  const [comparisonFileName, setComparisonFileName] = useState('')
  const [comparisonArrays, setComparisonArrays] = useState([])
  const [comparisonAssociation, setComparisonAssociation] = useState('Cell')
  const [comparisonSelectedArray, setComparisonSelectedArray] = useState('')
  const [comparisonLoading, setComparisonLoading] = useState(false)
  const [comparisonError, setComparisonError] = useState('')
  const [comparisonDetails, setComparisonDetails] = useState(null)
  const [sharedScale, setSharedScale] = useState(false)
  const [details, setDetails] = useState(null)
  const [arrays, setArrays] = useState([])
  const [selectedArray, setSelectedArray] = useState('')
  const [association, setAssociation] = useState('Cell')
  const [range, setRange] = useState(null)
  const [selection, setSelection] = useState(null)
  const [vectorVisible, setVectorVisible] = useState(false)
  const [vectorField, setVectorField] = useState('WSS_average')
  const [vectorDensity, setVectorDensity] = useState(500)
  const [vectorScale, setVectorScale] = useState(1)

  useEffect(() => {
    const view = vtkGenericRenderWindow.newInstance({
      background: [0.035, 0.055, 0.09]
    })

    view.setContainer(containerRef.current)
    view.resize()

    vtkRef.current = view

    const picker = vtkCellPicker.newInstance()
    picker.setTolerance(0.005)
    pickerRef.current = picker

    const container = containerRef.current


    function handleModelClick(event) {
      if (!polyDataRef.current || !vtkRef.current) return

      const canvas = container.querySelector('canvas')
      if (!canvas) {
        setError('3D canvas was not found.')
        return
      }

      const rect = canvas.getBoundingClientRect()

      const x = (event.clientX - rect.left) * canvas.width / rect.width
      const y = (rect.bottom - event.clientY) * canvas.height / rect.height

      const renderer = view.getRenderer()

      try {
        picker.pick([x, y, 0], renderer)

        const cellId = picker.getCellId()

        if (cellId < 0) {
          setSelection(null)
          setError('No surface cell selected. Click directly on the vessel surface.')
          return
        }

        const position = picker.getPickPosition()
        const polydata = polyDataRef.current
        const points = polydata.getPoints().getData()

        let nearestPointId = -1
        let nearestDistance = Infinity

        for (let i = 0; i < points.length; i += 3) {
          const dx = points[i] - position[0]
          const dy = points[i + 1] - position[1]
          const dz = points[i + 2] - position[2]
          const distance = dx * dx + dy * dy + dz * dz

          if (distance < nearestDistance) {
            nearestDistance = distance
            nearestPointId = i / 3
          }
        }

        if (nearestPointId < 0) {
          setError('Could not identify the nearest mesh point.')
          return
        }

        setError('')

        setSelection({
          cellId,
          pointId: nearestPointId,
          position: [...position]
        })

        if (markerRef.current) {
          markerRef.current.setPosition(...position)
          markerRef.current.setVisibility(true)
        }

        view.getRenderWindow().render()

        console.log('VTP PICK SUCCESS', {
          cellId,
          pointId: nearestPointId,
          position
        })
      } catch (err) {
        console.error('Picking failed:', err)
        setError('Picking error: ' + err.message)
      }
    }

    container.addEventListener('click', handleModelClick)


    return () => {
      container.removeEventListener('click', handleModelClick)
      view.delete()
      vtkRef.current = null
      pickerRef.current = null
    }
  }, [])


  useEffect(() => {
    const view = vtkGenericRenderWindow.newInstance({
      background: [0.035, 0.055, 0.09]
    })

    view.setContainer(comparisonContainerRef.current)
    view.resize()
    comparisonVtkRef.current = view

    return () => {
      view.delete()
      comparisonVtkRef.current = null
    }
  }, [])

  function getArrays(data, type) {
    const result = []

    for (let i = 0; i < data.getNumberOfArrays(); i++) {
      const array = data.getArrayByIndex(i)
      if (!array) continue
      // Surface normals are geometry, not a measured field: keep them for shading, do not offer them as a scalar.
      if (array.getName() === 'Normals') continue

      const values = array.getData()
      if (!values || !values.length) continue

      let min = Infinity
      let max = -Infinity

      for (let j = 0; j < values.length; j++) {
        const value = values[j]

        if (Number.isFinite(value)) {
          min = Math.min(min, value)
          max = Math.max(max, value)
        }
      }

      if (!Number.isFinite(min) || !Number.isFinite(max)) continue

      result.push({
        name: array.getName() || `${type} Array ${i}`,
        association: type,
        components: array.getNumberOfComponents(),
        tuples: array.getNumberOfTuples(),
        min,
        max
      })
    }

    return result
  }

  function applyColorMap(name, type, availableArrays) {
    const mapper = mapperRef.current
    if (!mapper) return

    const selected = availableArrays.find(
      item => item.name === name && item.association === type
    )

    if (!selected) {
      mapper.setScalarVisibility(false)
      vtkRef.current.getRenderWindow().render()
      setRange(null)
      return
    }

    const lut = lutRef.current
    lut.removeAllPoints()

    const counterpart = sharedScale
      ? comparisonArrays.find(
          item => item.name === name && item.association === type
        )
      : null

    const min = counterpart
      ? Math.min(selected.min, counterpart.min)
      : selected.min

    const max = counterpart
      ? Math.max(selected.max, counterpart.max)
      : selected.max

    const span = max - min || 1

    lut.addRGBPoint(min, 0.08, 0.18, 0.65)
    lut.addRGBPoint(min + span * 0.25, 0.0, 0.75, 0.95)
    lut.addRGBPoint(min + span * 0.5, 0.1, 0.8, 0.35)
    lut.addRGBPoint(min + span * 0.75, 1.0, 0.85, 0.05)
    lut.addRGBPoint(max, 0.85, 0.08, 0.08)

    if (type === 'Cell') {
      mapper.setScalarModeToUseCellFieldData()
    } else {
      mapper.setScalarModeToUsePointFieldData()
    }

    mapper.setColorByArrayName(name)
    mapper.setLookupTable(lut)
    mapper.setUseLookupTableScalarRange(true)
    mapper.setScalarRange(min, max)
    mapper.setColorModeToMapScalars()
    mapper.setScalarVisibility(true)

    mapper.update()
    vtkRef.current.getRenderWindow().render()

    setRange({ min, max })
  }


  function applyComparisonColorMap(name, type, availableArrays) {
    const mapper = comparisonMapperRef.current
    const view = comparisonVtkRef.current
    const lut = comparisonLutRef.current

    if (!mapper || !view || !lut) return

    const selected = availableArrays.find(
      item => item.name === name && item.association === type
    )
    if (!selected) return

    const counterpart = sharedScale
      ? arrays.find(
          item => item.name === name && item.association === type
        )
      : null

    const min = counterpart
      ? Math.min(selected.min, counterpart.min)
      : selected.min

    const max = counterpart
      ? Math.max(selected.max, counterpart.max)
      : selected.max

    const span = max - min || 1

    lut.removeAllPoints()
    lut.addRGBPoint(min, 0.08, 0.18, 0.65)
    lut.addRGBPoint(min + span * 0.25, 0.0, 0.75, 0.95)
    lut.addRGBPoint(min + span * 0.5, 0.1, 0.8, 0.35)
    lut.addRGBPoint(min + span * 0.75, 1.0, 0.85, 0.05)
    lut.addRGBPoint(max, 0.85, 0.08, 0.08)

    if (type === 'Cell') mapper.setScalarModeToUseCellFieldData()
    else mapper.setScalarModeToUsePointFieldData()

    mapper.setColorByArrayName(name)
    mapper.setLookupTable(lut)
    mapper.setUseLookupTableScalarRange(true)
    mapper.setScalarRange(min, max)
    mapper.setColorModeToMapScalars()
    mapper.setScalarVisibility(true)
    mapper.update()

    view.getRenderWindow().render()
  }


  function removeVectorOverlay(which) {
    const isMain = which === 'main'
    const view = isMain ? vtkRef.current : comparisonVtkRef.current
    const actorRef = isMain ? mainVectorActorRef : comparisonVectorActorRef

    if (view && actorRef.current) {
      view.getRenderer().removeActor(actorRef.current)
      view.getRenderWindow().render()
    }

    actorRef.current = null
  }

  function createWssVectorActor(polydata) {
    if (!polydata) return null

    const cellData = polydata.getCellData()
    let vectorArray = null

    for (let i = 0; i < cellData.getNumberOfArrays(); i++) {
      const candidate = cellData.getArrayByIndex(i)
      if (candidate && candidate.getName() === vectorField) {
        vectorArray = candidate
        break
      }
    }

    if (!vectorArray || vectorArray.getNumberOfComponents() !== 3) {
      throw new Error(`${vectorField} is not available as a 3-component Cell Data array.`)
    }

    const polys = polydata.getPolys()
    const connectivity = polys?.getData()
    const sourcePoints = polydata.getPoints()?.getData()

    if (!connectivity?.length || !sourcePoints?.length) {
      throw new Error('The selected VTP model has no polygon surface data.')
    }

    const bounds = polydata.getBounds()
    const dx = bounds[1] - bounds[0]
    const dy = bounds[3] - bounds[2]
    const dz = bounds[5] - bounds[4]
    const diagonal = Math.sqrt(dx * dx + dy * dy + dz * dz)

    if (!Number.isFinite(diagonal) || diagonal <= 0) {
      throw new Error('Could not calculate model dimensions.')
    }

    const vertsCount = polydata.getVerts()?.getNumberOfCells?.() || 0
    const linesCount = polydata.getLines()?.getNumberOfCells?.() || 0
    const cellOffset = vertsCount + linesCount

    const numberOfPolyCells = polys.getNumberOfCells()
    const tuples = vectorArray.getNumberOfTuples()
    const stride = Math.max(1, Math.ceil(numberOfPolyCells / vectorDensity))

    const vectors = []
    let maxMagnitude = 0

    for (let localCellId = 0; localCellId < numberOfPolyCells; localCellId += stride) {
      const cellId = cellOffset + localCellId
      if (cellId >= tuples) continue

      const offset = cellId * 3
      const vx = vectorArray.getData()[offset]
      const vy = vectorArray.getData()[offset + 1]
      const vz = vectorArray.getData()[offset + 2]

      const magnitude = Math.sqrt(vx * vx + vy * vy + vz * vz)
      if (!Number.isFinite(magnitude) || magnitude === 0) continue

      // Find the polygon and calculate its geometric center.
      let cursor = 0
      let currentCell = 0
      let centerX = 0
      let centerY = 0
      let centerZ = 0
      let found = false

      while (cursor < connectivity.length) {
        const count = connectivity[cursor++]
        if (currentCell === localCellId) {
          for (let j = 0; j < count; j++) {
            const pointId = connectivity[cursor + j]
            centerX += sourcePoints[pointId * 3]
            centerY += sourcePoints[pointId * 3 + 1]
            centerZ += sourcePoints[pointId * 3 + 2]
          }

          if (count > 0) {
            centerX /= count
            centerY /= count
            centerZ /= count
            found = true
          }
          break
        }

        cursor += count
        currentCell++
      }

      if (!found) continue

      vectors.push({
        x: centerX, y: centerY, z: centerZ,
        vx, vy, vz, magnitude
      })

      maxMagnitude = Math.max(maxMagnitude, magnitude)
    }

    if (!vectors.length || maxMagnitude === 0) {
      throw new Error(`No usable vectors found in ${vectorField}.`)
    }

    const coordinates = []
    const lineValues = []
    let pointId = 0

    const addLine = (a, b) => {
      coordinates.push(...a, ...b)
      lineValues.push(2, pointId, pointId + 1)
      pointId += 2
    }

    const maxLength = diagonal * 0.045 * vectorScale

    for (const v of vectors) {
      const magnitudeRatio = v.magnitude / maxMagnitude
      const length = maxLength * (0.25 + 0.75 * magnitudeRatio)

      const inv = 1 / v.magnitude
      const ux = v.vx * inv
      const uy = v.vy * inv
      const uz = v.vz * inv

      // Build a perpendicular basis for the arrow head.
      let rx = Math.abs(ux) < 0.8 ? 1 : 0
      let ry = Math.abs(ux) < 0.8 ? 0 : 1
      let rz = 0

      let sx = uy * rz - uz * ry
      let sy = uz * rx - ux * rz
      let sz = ux * ry - uy * rx
      const sideLength = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1

      sx /= sideLength
      sy /= sideLength
      sz /= sideLength

      const start = [v.x, v.y, v.z]
      const end = [
        v.x + ux * length,
        v.y + uy * length,
        v.z + uz * length
      ]

      const headLength = length * 0.28
      const headWidth = length * 0.13

      const base = [
        end[0] - ux * headLength,
        end[1] - uy * headLength,
        end[2] - uz * headLength
      ]

      const left = [
        base[0] + sx * headWidth,
        base[1] + sy * headWidth,
        base[2] + sz * headWidth
      ]

      const right = [
        base[0] - sx * headWidth,
        base[1] - sy * headWidth,
        base[2] - sz * headWidth
      ]

      addLine(start, end)
      addLine(end, left)
      addLine(end, right)
    }

    const arrowPolyData = vtkPolyData.newInstance()
    const arrowPoints = vtkPoints.newInstance()
    arrowPoints.setData(new Float32Array(coordinates), 3)

    const arrowLines = vtkCellArray.newInstance()
    arrowLines.setData(new Uint32Array(lineValues))

    arrowPolyData.setPoints(arrowPoints)
    arrowPolyData.setLines(arrowLines)

    const arrowMapper = vtkMapper.newInstance()
    arrowMapper.setInputData(arrowPolyData)
    arrowMapper.setScalarVisibility(false)

    const arrowActor = vtkActor.newInstance()
    arrowActor.setMapper(arrowMapper)
    arrowActor.getProperty().setColor(1, 0.72, 0.12)
    arrowActor.getProperty().setLineWidth(2.5)
    arrowActor.getProperty().setLighting(false)

    return arrowActor
  }

  function refreshVectorOverlays() {
    removeVectorOverlay('main')
    removeVectorOverlay('comparison')

    if (!vectorVisible) return

    try {
      if (polyDataRef.current && vtkRef.current) {
        const actor = createWssVectorActor(polyDataRef.current)
        if (actor) {
          vtkRef.current.getRenderer().addActor(actor)
          mainVectorActorRef.current = actor
          vtkRef.current.getRenderWindow().render()
        }
      }

      if (comparisonPolyDataRef.current && comparisonVtkRef.current) {
        const actor = createWssVectorActor(comparisonPolyDataRef.current)
        if (actor) {
          comparisonVtkRef.current.getRenderer().addActor(actor)
          comparisonVectorActorRef.current = actor
          comparisonVtkRef.current.getRenderWindow().render()
        }
      }

      setError('')
      setComparisonError('')
    } catch (err) {
      console.error('WSS vector visualization error:', err)
      setError(`WSS Vectors: ${err.message}`)
    }
  }

  useEffect(() => {
    refreshVectorOverlays()
  }, [vectorVisible, vectorField, vectorDensity, vectorScale, details, comparisonDetails])

  async function loadComparisonFile(file) {
    if (!file || !comparisonVtkRef.current) return

    setComparisonLoading(true)
    setComparisonError('')
    setComparisonFileName(file.name)
    setComparisonArrays([])
    setComparisonDetails(null)

    try {
      const reader = vtkXMLPolyDataReader.newInstance()
      const buffer = await file.arrayBuffer()
      reader.parseAsArrayBuffer(buffer)

      const polydata = reader.getOutputData(0)
      if (!polydata) throw new Error('Could not read comparison VTP file.')
      comparisonPolyDataRef.current = polydata

      const pointArrays = getArrays(polydata.getPointData(), 'Point')
      const cellArrays = getArrays(polydata.getCellData(), 'Cell')
      const allArrays = [...cellArrays, ...pointArrays]

      setComparisonDetails({
        points: polydata.getNumberOfPoints(),
        cells: polydata.getNumberOfCells()
      })

      const renderer = comparisonVtkRef.current.getRenderer()
      renderer.removeAllViewProps()

      const mapper = vtkMapper.newInstance()
      mapper.setInputData(polydata)
      comparisonMapperRef.current = mapper

      const actor = vtkActor.newInstance()
      actor.setMapper(mapper)
      actor.getProperty().setColor(0.25, 0.72, 0.88)
      actor.getProperty().setAmbient(0.25)
      actor.getProperty().setDiffuse(0.75)
      actor.getProperty().setSpecular(0.35)
      actor.getProperty().setSpecularPower(25)

      renderer.addActor(actor)
      renderer.resetCamera()

      comparisonLutRef.current = vtkColorTransferFunction.newInstance()
      setComparisonArrays(allArrays)

      const initial = allArrays.find(
        item => item.name === selectedArray &&
                item.association === association
      ) || allArrays.find(item => item.association === 'Cell')
        || allArrays[0]

      if (initial) {
        setComparisonAssociation(initial.association)
        setComparisonSelectedArray(initial.name)
        applyComparisonColorMap(
          initial.name,
          initial.association,
          allArrays
        )
      } else {
        mapper.setScalarVisibility(false)
        comparisonVtkRef.current.getRenderWindow().render()
      }

      reader.delete()
    } catch (err) {
      console.error(err)
      setComparisonError(err.message || 'Failed to load comparison model.')
      setComparisonFileName('')
    } finally {
      setComparisonLoading(false)
    }
  }

  function handleComparisonArrayChange(name) {
    setComparisonSelectedArray(name)
    applyComparisonColorMap(name, comparisonAssociation, comparisonArrays)
  }

  function handleComparisonAssociationChange(type) {
    const available = comparisonArrays.filter(
      item => item.association === type
    )
    if (!available.length) return

    setComparisonAssociation(type)
    setComparisonSelectedArray(available[0].name)
    applyComparisonColorMap(available[0].name, type, comparisonArrays)
  }

  async function loadFile(file) {
    if (!file || !vtkRef.current) return

    setLoading(true)
    setError('')
    setDetails(null)
    setArrays([])
    setSelectedArray('')
    setSelection(null)
    setRange(null)
    setFileName(file.name)

    try {
      const reader = vtkXMLPolyDataReader.newInstance()
      const buffer = await file.arrayBuffer()

      reader.parseAsArrayBuffer(buffer)

      const polydata = reader.getOutputData(0)

      if (!polydata) {
        throw new Error('Could not read VTP PolyData.')
      }

      const pointArrays = getArrays(polydata.getPointData(), 'Point')
      const cellArrays = getArrays(polydata.getCellData(), 'Cell')
      const allArrays = [...cellArrays, ...pointArrays]

      polyDataRef.current = polydata

      const renderer = vtkRef.current.getRenderer()
      renderer.removeAllViewProps()

      const mapper = vtkMapper.newInstance()
      mapper.setInputData(polydata)
      mapperRef.current = mapper

      const actor = vtkActor.newInstance()
      actor.setMapper(mapper)

      actor.getProperty().setColor(0.25, 0.72, 0.88)
      actor.getProperty().setAmbient(0.25)
      actor.getProperty().setDiffuse(0.75)
      actor.getProperty().setSpecular(0.35)
      actor.getProperty().setSpecularPower(25)

      renderer.addActor(actor)

      // Create a marker for the selected surface location.
      const bounds = polydata.getBounds()

      const dx = bounds[1] - bounds[0]
      const dy = bounds[3] - bounds[2]
      const dz = bounds[5] - bounds[4]

      const diagonal = Math.sqrt(dx * dx + dy * dy + dz * dz)
      const markerRadius = Math.max(diagonal * 0.009, 0.01)

      const sphere = vtkSphereSource.newInstance({
        radius: markerRadius,
        thetaResolution: 20,
        phiResolution: 20
      })

      const markerMapper = vtkMapper.newInstance()
      markerMapper.setInputConnection(sphere.getOutputPort())

      const markerActor = vtkActor.newInstance()
      markerActor.setMapper(markerMapper)
      markerActor.getProperty().setColor(1, 0.25, 0.12)
      markerActor.getProperty().setAmbient(0.5)
      markerActor.getProperty().setDiffuse(0.5)
      markerActor.setVisibility(false)

      renderer.addActor(markerActor)

      markerRef.current = markerActor
      markerSourceRef.current = sphere

      renderer.resetCamera()

      const preferred = [
        'TAWSS',
        'WSS_average',
        'OSI',
        'PSWSS',
        'TAWSSG'
      ]

      const initial = preferred
        .map(name => allArrays.find(
          item => item.name === name && item.association === 'Cell'
        ))
        .find(Boolean) || allArrays[0]

      setArrays(allArrays)

      setDetails({
        points: polydata.getNumberOfPoints(),
        cells: polydata.getNumberOfCells(),
        pointArrays,
        cellArrays,
        bounds
      })

      lutRef.current = vtkColorTransferFunction.newInstance()

      if (initial) {
        setSelectedArray(initial.name)
        setAssociation(initial.association)
        applyColorMap(initial.name, initial.association, allArrays)
      } else {
        mapper.setScalarVisibility(false)
        vtkRef.current.getRenderWindow().render()
      }

      reader.delete()
    } catch (err) {
      console.error(err)
      setError(err.message || 'Failed to load VTP file.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetch('/data/C0001.vtp')
      .then(response => {
        if (!response.ok) {
          throw new Error('The example model /data/C0001.vtp is not included in this project. Reconstruct a model in section 04 or use Upload VTP.')
        }

        return response.blob()
      })
      .then(blob => loadFile(new File([blob], 'C0001.vtp')))
      .catch(err => {
        setError(err.message)
        setLoading(false)
      })
  }, [])

  function handleArrayChange(name) {
    const selected = arrays.find(
      item => item.name === name && item.association === association
    )

    if (!selected) return

    setSelectedArray(name)
    applyColorMap(name, association, arrays)
  }

  function handleAssociationChange(type) {
    const available = arrays.filter(item => item.association === type)

    if (!available.length) return

    setAssociation(type)
    setSelectedArray(available[0].name)
    applyColorMap(available[0].name, type, arrays)
  }

  function clearSelection() {
    setSelection(null)

    if (markerRef.current) {
      markerRef.current.setVisibility(false)
    }

    vtkRef.current?.getRenderWindow().render()
  }

  function getSelectedValue() {
    if (!selection || !polyDataRef.current) return null

    const polydata = polyDataRef.current

    const dataAttributes = association === 'Cell'
      ? polydata.getCellData()
      : polydata.getPointData()

    let array = null

    for (let i = 0; i < dataAttributes.getNumberOfArrays(); i++) {
      const current = dataAttributes.getArrayByIndex(i)

      if (current && current.getName() === selectedArray) {
        array = current
        break
      }
    }

    if (!array) return null

    const id = association === 'Cell'
      ? selection.cellId
      : selection.pointId

    if (id < 0 || id >= array.getNumberOfTuples()) return null

    const components = array.getNumberOfComponents()
    const values = []

    for (let c = 0; c < components; c++) {
      values.push(array.getComponent(id, c))
    }

    return {
      id,
      values
    }
  }


  useEffect(() => {
    if (arrays.length && selectedArray) {
      applyColorMap(selectedArray, association, arrays)
    }

    if (comparisonArrays.length && comparisonSelectedArray) {
      applyComparisonColorMap(
        comparisonSelectedArray,
        comparisonAssociation,
        comparisonArrays
      )
    }
  }, [
    sharedScale,
    arrays,
    comparisonArrays,
    selectedArray,
    association,
    comparisonSelectedArray,
    comparisonAssociation
  ])


  async function handleExportComparison() {
    if (!details || !comparisonDetails) {
      alert('Load both models before exporting the comparison report.')
      return
    }

    const mainImages = await Promise.all(
      vtkRef.current.getRenderWindow().captureImages('image/png')
    )

    const comparisonImages = await Promise.all(
      comparisonVtkRef.current.getRenderWindow().captureImages('image/png')
    )

    const mainImage = mainImages?.[0] || ''
    const comparisonImage = comparisonImages?.[0] || ''

    if (!mainImage || !comparisonImage) {
      throw new Error('Could not capture both 3D models.')
    }

    const mainRange = range
      ? { min: range.min, max: range.max }
      : null

    const comparisonField = comparisonArrays.find(
      item => item.name === comparisonSelectedArray &&
              item.association === comparisonAssociation
    )

    const comparisonRange = comparisonField
      ? { min: comparisonField.min, max: comparisonField.max }
      : null

    const report = {
      title: 'Cerebral Aneurysm Model Comparison Report',
      generatedAt: new Date().toLocaleString(),
      sharedColorScale: sharedScale,
      mainModel: {
        file: fileName,
        points: details.points,
        cells: details.cells,
        variable: selectedArray,
        association,
        range: mainRange,
        image: mainImage
      },
      comparisonModel: {
        file: comparisonFileName,
        points: comparisonDetails.points,
        cells: comparisonDetails.cells,
        variable: comparisonSelectedArray,
        association: comparisonAssociation,
        range: comparisonRange,
        image: comparisonImage
      }
    }

    const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[char])

    const formatRange = r => r
      ? `${r.min.toExponential(5)} – ${r.max.toExponential(5)}`
      : 'Not available'

    const imageSection = (title, image) => image
      ? `<section><h3>${title}</h3><img src="${image}" alt="${title}"></section>`
      : `<section><h3>${title}</h3><p>Image unavailable</p></section>`

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(report.title)}</title>
<style>
body {
  font-family: Arial, sans-serif;
  background: #f3f6fa;
  color: #1c2c42;
  margin: 0;
  padding: 32px;
}
main { max-width: 1100px; margin: auto; }
h1 { color: #173d60; }
h2 { border-bottom: 2px solid #d5e1ed; padding-bottom: 10px; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit,minmax(280px,1fr));
  gap: 18px;
}
.card {
  background: white;
  border: 1px solid #dce5ee;
  border-radius: 10px;
  padding: 20px;
}
.metric { margin: 10px 0; }
.label { color: #64758a; }
img {
  width: 100%;
  background: #080d17;
  border-radius: 8px;
}
footer { margin-top: 30px; color: #718096; font-size: 12px; }
@media print {
  body { background: white; padding: 10px; }
  .card { break-inside: avoid; }
}
</style>
</head>
<body>
<main>
<h1>${esc(report.title)}</h1>
<p>Generated: ${esc(report.generatedAt)}</p>
<p>Shared Color Scale: <strong>${sharedScale ? 'Enabled' : 'Disabled'}</strong></p>

<h2>Model Statistics</h2>
<div class="grid">
<div class="card">
<h3>Main Model: ${esc(fileName)}</h3>
<div class="metric">Points: ${details.points.toLocaleString()}</div>
<div class="metric">Cells: ${details.cells.toLocaleString()}</div>
<div class="metric">Variable: ${esc(selectedArray)}</div>
<div class="metric">Association: ${esc(association)} Data</div>
<div class="metric">Range: ${esc(formatRange(mainRange))}</div>
</div>
<div class="card">
<h3>Comparison Model: ${esc(comparisonFileName)}</h3>
<div class="metric">Points: ${comparisonDetails.points.toLocaleString()}</div>
<div class="metric">Cells: ${comparisonDetails.cells.toLocaleString()}</div>
<div class="metric">Variable: ${esc(comparisonSelectedArray)}</div>
<div class="metric">Association: ${esc(comparisonAssociation)} Data</div>
<div class="metric">Range: ${esc(formatRange(comparisonRange))}</div>
</div>
</div>

<h2>3D Visualization Snapshots</h2>
<div class="grid">
${imageSection('Main Model', mainImage)}
${imageSection('Comparison Model', comparisonImage)}
</div>

<footer>
Source: Aneurisk CFD Dataset. This report summarizes the selected files and displayed fields.
It does not constitute a clinical risk assessment.
</footer>
</main>
</body>
</html>`

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'aneurysm_comparison_report.html'
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  }

  const currentArrays = arrays.filter(
    item => item.association === association
  )

  const selectedValue = getSelectedValue()

  return (
    <main>
      {patientCase && (
        <section style={{
          background: '#111d30',
          border: '1px solid #287fa9',
          borderRadius: 12,
          padding: 20,
          marginBottom: 20,
          color: '#e5edf8'
        }}>
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap'
          }}>
            <div>
              <span style={{ color: '#65c9dc', fontSize: 12 }}>ACTIVE RESEARCH CASE</span>
              <h2 style={{ margin: '6px 0' }}>Patient {patientCase.patientId}</h2>
              <span style={{ color: '#9db0c7', fontSize: 12 }}>{patientCase.caseId}</span>
            </div>
            <button onClick={onNewCase} style={{
              background: '#287fa9',
              color: 'white',
              border: 0,
              borderRadius: 7,
              padding: '11px 16px',
              cursor: 'pointer'
            }}>Create Another Case</button>
          </div>
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))',
            gap: 12,
            marginTop: 18
          }}>
            {[
              ['Age / Sex', `${patientCase.age} / ${patientCase.sex}`],
              ['Location', patientCase.location],
              ['Type', patientCase.type],
              ['Maximum Diameter', patientCase.maxDiameter ? `${patientCase.maxDiameter} mm` : 'Not provided'],
              ['Dome Height', patientCase.domeHeight ? `${patientCase.domeHeight} mm` : 'Not provided'],
              ['Neck Width', patientCase.neckWidth ? `${patientCase.neckWidth} mm` : 'Not provided'],
              ['Hypertension', patientCase.hypertension],
              ['Smoking', patientCase.smoking]
            ].map(([label, value]) => (
              <div key={label} style={{
                background: '#1c2b40',
                borderRadius: 8,
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 7
              }}>
                <span style={{ color: '#8fa6bf', fontSize: 12 }}>{label}</span>
                <strong style={{ overflowWrap: 'anywhere' }}>{value}</strong>
              </div>
            ))}
          </div>

          <div style={{
            marginTop: 20,
            padding: 16,
            background: '#0b1422',
            border: '1px solid #293b55',
            borderRadius: 9
          }}>
            <h3 style={{ marginTop: 0 }}>Clinical & Morphological Details</h3>
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))',
              gap: 14
            }}>
              {[
                ['Sex', patientCase.sex],
                ['Medical History', patientCase.history],
                ['Dome Width', patientCase.domeWidth ? `${patientCase.domeWidth} mm` : 'Not provided'],
                ['Parent Vessel Diameter', patientCase.vesselDiameter ? `${patientCase.vesselDiameter} mm` : 'Not provided'],
                ['Irregular Shape', patientCase.irregularity],
                ['Daughter Sac / Blebs', patientCase.daughterSac],
                ['Smoking', patientCase.smoking],
                ['Aneurysm Notes', patientCase.notes]
              ].map(([label, value]) => (
                <div key={label}>
                  <div style={{ color: '#8fa6bf', fontSize: 12 }}>{label}</div>
                  <div style={{
                    color: '#e5edf8',
                    marginTop: 5,
                    overflowWrap: 'anywhere'
                  }}>{value || 'Not provided'}</div>
                </div>
              ))}
            </div>

            <div style={{
              borderTop: '1px solid #293b55',
              marginTop: 18,
              paddingTop: 16
            }}>
              <h3>Medical Imaging Files</h3>
              <p style={{ color: '#9db0c7' }}>
                Modality: {patientCase.imagingModality || 'Not specified'}
              </p>
              {patientCase.imagingFiles?.length ? (
                <ul style={{ color: '#b8c8dc', paddingLeft: 20 }}>
                  {patientCase.imagingFiles.map((file, index) => (
                    <li key={`${file.name}-${index}`} style={{ marginTop: 6 }}>
                      {file.name}
                    </li>
                  ))}
                </ul>
              ) : (
                <p style={{ color: '#9db0c7' }}>No imaging files selected.</p>
              )}
              <p style={{ color: '#f2c879', fontSize: 12 }}>
                Selected files are not yet processed or used to generate this 3D model.
              </p>
            </div>
          </div>

          <p style={{ color: '#f2c879', fontSize: 12, marginTop: 14 }}>
            The displayed VTP model is an example dataset, not a reconstruction of this patient.
          </p>
        </section>
      )}
      <DicomWorkspace
        patientCase={patientCase}
        onModelReady={(file) => loadFile(file)}
      />
      <header>
        <div>
          <span className="eyebrow">MEDICAL 3D VISUALIZATION</span>
          <h1>Cerebral Aneurysm Viewer</h1>
          <p>3D vascular geometry and hemodynamic data inspection</p>
        </div>

        <label className="upload">
          Upload VTP
          <input
            type="file"
            accept=".vtp"
            multiple
            onChange={e => {
              const selected = Array.from(e.target.files || [])
              setAvailableFiles(selected)
              if (selected.length) loadFile(selected[0])
              e.target.value = ''
            }}
          />
        </label>

        {availableFiles.length > 1 && (
          <label className="upload">
            Select Case
            <select
              value={fileName}
              onChange={e => {
                const selected = availableFiles.find(
                  file => file.name === e.target.value
                )
                if (selected) loadFile(selected)
              }}
            >
              {availableFiles.map(file => (
                <option key={file.name} value={file.name}>
                  {file.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="upload">
          Compare VTP
          <input
            type="file"
            accept=".vtp"
            onChange={e => {
              const file = e.target.files?.[0]
              if (file) loadComparisonFile(file)
              e.target.value = ''
            }}
          />
        </label>

      </header>

      <section className="viewer">
        <div className="viewer-label">
          <span>{fileName}</span>
          <span>3D VIEW</span>
        </div>

        <div style={{
          display: 'flex',
          gap: '10px',
          padding: '12px 16px',
          background: '#111e30',
          flexWrap: 'wrap'
        }}>
          <button onClick={() => {
            const renderer = vtkRef.current?.getRenderer()
            if (!renderer) return
            renderer.resetCamera()
            vtkRef.current.getRenderWindow().render()
          }}>Reset View</button>

          <button onClick={() => {
            const renderer = vtkRef.current?.getRenderer()
            if (!renderer) return
            renderer.getActiveCamera().zoom(1.25)
            vtkRef.current.getRenderWindow().render()
          }}>Zoom In +</button>

          <button onClick={() => {
            const renderer = vtkRef.current?.getRenderer()
            if (!renderer) return
            renderer.getActiveCamera().zoom(0.8)
            vtkRef.current.getRenderWindow().render()
          }}>Zoom Out −</button>
        </div>

        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: '14px'
        }}>
          <div>
            <div style={{padding: '8px 12px', color: '#9db4cc'}}>
              Main Model · {fileName}
            </div>
            <div className="canvas" ref={containerRef}>
              {loading && <div className="overlay">Loading 3D model...</div>}
              {error && <div className="overlay error">{error}</div>}
            </div>
          </div>

          <div>
            <div style={{padding: '8px 12px', color: '#9db4cc'}}>
              Comparison Model · {comparisonFileName || 'Not selected'}
            </div>
            <div className="canvas" ref={comparisonContainerRef}>
              {comparisonLoading && (
                <div className="overlay">Loading comparison model...</div>
              )}
              {comparisonError && (
                <div className="overlay error">{comparisonError}</div>
              )}
              {!comparisonFileName && !comparisonLoading && (
                <div className="overlay">
                  Upload a second VTP file using Compare VTP.
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="hint">
          Drag to rotate · Scroll to zoom · Right-click to pan · Click model to inspect
        </div>
      </section>

      {comparisonArrays.length > 0 && (
        <section className="controls">
          <h2>Comparison Model Visualization</h2>
          <p>Choose an independent data field for the comparison model.</p>
          <div style={{
            margin: '14px 0',
            padding: '12px',
            background: '#1c2c42',
            borderRadius: '8px'
          }}>
            <label style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              color: '#e5edf8',
              cursor: 'pointer'
            }}>
              <input
                type="checkbox"
                checked={sharedScale}
                onChange={e => setSharedScale(e.target.checked)}
              />
              <strong>Use Shared Color Scale</strong>
            </label>
            <p style={{margin: '8px 0 0', fontSize: '12px'}}>
              When both models use the same variable and data association,
              they share identical minimum and maximum color limits.
            </p>
            {sharedScale && (
              <p style={{margin: '6px 0 0', fontSize: '12px', color: '#80d8a5'}}>
                Shared scale enabled. Matching fields use a common range.
              </p>
            )}
          </div>

          <div className="control-row">
            <label>
              Data Association
              <select
                value={comparisonAssociation}
                onChange={e => handleComparisonAssociationChange(e.target.value)}
              >
                <option value="Cell">Cell Data</option>
                <option value="Point">Point Data</option>
              </select>
            </label>

            <label>
              Variable
              <select
                value={comparisonSelectedArray}
                onChange={e => handleComparisonArrayChange(e.target.value)}
              >
                {comparisonArrays
                  .filter(item => item.association === comparisonAssociation)
                  .map(item => (
                    <option key={item.name} value={item.name}>
                      {item.name}
                    </option>
                  ))}
              </select>
            </label>
          </div>
        </section>
      )}

      {details && comparisonDetails && (
        <section className="data-panel">
          <h2>Model Comparison Statistics</h2>
          <p>Geometry and selected-field ranges for both models.</p>
          <button
            onClick={handleExportComparison}
            style={{marginTop: '12px'}}
          >
            Export Comparison Report
          </button>

          <div className="array-list" style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '12px'
          }}>
            <div className="array-item">
              <strong>Main Model · {fileName}</strong>
              <span>Points: {details.points.toLocaleString()}</span>
              <span>Cells: {details.cells.toLocaleString()}</span>
              <span>Variable: {selectedArray || 'None'}</span>
              <small>
                Association: {association} Data
              </small>
              <small>
                Range: {range
                  ? `${range.min.toExponential(3)} – ${range.max.toExponential(3)}`
                  : 'Not available'}
              </small>
            </div>

            <div className="array-item">
              <strong>Comparison Model · {comparisonFileName}</strong>
              <span>Points: {comparisonDetails.points.toLocaleString()}</span>
              <span>Cells: {comparisonDetails.cells.toLocaleString()}</span>
              <span>Variable: {comparisonSelectedArray || 'None'}</span>
              <small>
                Association: {comparisonAssociation} Data
              </small>
              <small>
                Range: {(() => {
                  const item = comparisonArrays.find(
                    a => a.name === comparisonSelectedArray &&
                         a.association === comparisonAssociation
                  )
                  return item
                    ? `${item.min.toExponential(3)} – ${item.max.toExponential(3)}`
                    : 'Not available'
                })()}
              </small>
            </div>
          </div>
        </section>
      )}

      <section className="controls">
        <h2>Hemodynamic Visualization</h2>
        <p>
          Select a numerical field to visualize its distribution on the vascular surface.
        </p>

        <div className="control-row">
          <label>
            Data Association
            <select
              value={association}
              onChange={e => handleAssociationChange(e.target.value)}
            >
              <option value="Cell">Cell Data</option>
              <option value="Point">Point Data</option>
            </select>
          </label>

          <label>
            Variable
            <select
              value={selectedArray}
              onChange={e => handleArrayChange(e.target.value)}
            >
              {currentArrays.map(item => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {range && (
          <div className="legend">
            <div className="legend-title">
              <strong>{selectedArray}</strong>
              <span>Value range</span>
            </div>

            <div className="gradient"></div>

            <div className="legend-values">
              <span>{range.min.toExponential(3)}</span>
              <span>{range.max.toExponential(3)}</span>
            </div>
          </div>
        )}
      </section>

      <section style={panelStyle}>
        <div style={panelHeaderStyle}>
          <div>
            <h2 style={{ margin: 0 }}>Point Inspection</h2>
            <p style={{ color: '#9caec4', marginBottom: 0 }}>
              Click any location on the 3D vascular model to inspect its data.
            </p>
          </div>

          <button onClick={clearSelection} style={buttonStyle}>
            Clear Selection
          </button>
        </div>

        {selection && selectedValue ? (
          <div style={gridStyle}>
            <InfoItem
              label="Data Association"
              value={`${association} Data`}
            />

            <InfoItem
              label={association === 'Cell' ? 'Cell ID' : 'Point ID'}
              value={selectedValue.id.toLocaleString()}
            />

            <InfoItem
              label="Variable"
              value={selectedArray}
            />

            <InfoItem
              label="Selected Value"
              value={selectedValue.values.map(v =>
                Number(v).toExponential(6)
              ).join(' , ')}
            />

            <InfoItem
              label="X Coordinate"
              value={selection.position[0].toFixed(6)}
            />

            <InfoItem
              label="Y Coordinate"
              value={selection.position[1].toFixed(6)}
            />

            <InfoItem
              label="Z Coordinate"
              value={selection.position[2].toFixed(6)}
            />
          </div>
        ) : (
          <p style={{ color: '#9caec4', marginTop: 20 }}>
            No location selected. Click the vascular surface to inspect a value.
          </p>
        )}
      </section>

      {details && (
        <section className="data-panel">
          <h2>Model Information</h2>

          <div className="stats">
            <div>
              <strong>{details.points.toLocaleString()}</strong>
              <span>Points</span>
            </div>

            <div>
              <strong>{details.cells.toLocaleString()}</strong>
              <span>Cells</span>
            </div>
          </div>

          <h3>Point Data Arrays</h3>
          <ArrayList arrays={details.pointArrays} />

          <h3>Cell Data Arrays</h3>
          <ArrayList arrays={details.cellArrays} />
        </section>
      )}

      <section style={panelStyle}>
        <div style={panelHeaderStyle}>
          <div>
            <h2>WSS Vector Visualization</h2>
            <p style={{ color: '#9db0c7' }}>
              Surface wall-shear-stress vector directions
            </p>
          </div>

          <label style={{ display: 'flex', gap: 9, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={vectorVisible}
              onChange={e => setVectorVisible(e.target.checked)}
            />
            Show WSS Vectors
          </label>
        </div>

        <div style={gridStyle}>
          <InfoItem
            label="Vector Field"
            value={
              <select
                value={vectorField}
                onChange={e => setVectorField(e.target.value)}
                style={{ padding: 9, borderRadius: 6, width: '100%' }}
              >
                <option value="WSS_average">WSS_average</option>
                <option value="PSWSS">PSWSS</option>
              </select>
            }
          />

          <InfoItem
            label={`Vector Density: ${vectorDensity}`}
            value={
              <input
                type="range"
                min="100"
                max="2500"
                step="100"
                value={vectorDensity}
                onChange={e => setVectorDensity(Number(e.target.value))}
                style={{ width: '100%' }}
              />
            }
          />

          <InfoItem
            label={`Vector Scale: ${vectorScale.toFixed(1)}x`}
            value={
              <input
                type="range"
                min="0.3"
                max="3"
                step="0.1"
                value={vectorScale}
                onChange={e => setVectorScale(Number(e.target.value))}
                style={{ width: '100%' }}
              />
            }
          />
        </div>

        <p style={{ color: '#9db0c7', fontSize: 13, marginTop: 15 }}>
          Arrows represent wall shear stress vectors on the vessel surface.
          They do not represent blood velocity inside the vessel.
          Load a comparison VTP to display vectors on both models.
        </p>
      </section>

      <footer>
        Aneurisk CFD Dataset · Source data is not modified
      </footer>
    </main>
  )
}

function InfoItem({ label, value }) {
  return (
    <div style={infoItemStyle}>
      <span style={{ color: '#8fa6bf', fontSize: 13 }}>
        {label}
      </span>

      <strong style={{ color: '#e5edf8', overflowWrap: 'anywhere' }}>
        {value}
      </strong>
    </div>
  )
}

function ArrayList({ arrays }) {
  return (
    <div className="array-list">
      {arrays.map((array, index) => (
        <div className="array-item" key={index}>
          <strong>{array.name}</strong>

          <span>
            {array.components} components · {array.tuples.toLocaleString()} tuples
          </span>

          <small>
            Min: {array.min.toExponential(3)} · Max: {array.max.toExponential(3)}
          </small>
        </div>
      ))}
    </div>
  )
}

const panelStyle = {
  background: '#111d30',
  border: '1px solid #293b55',
  borderRadius: 12,
  padding: 22,
  marginTop: 22,
  color: '#e5edf8'
}

const panelHeaderStyle = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: 15,
  flexWrap: 'wrap'
}

const buttonStyle = {
  background: '#287fa9',
  color: 'white',
  border: 'none',
  borderRadius: 7,
  padding: '11px 17px',
  cursor: 'pointer',
  fontWeight: 600
}

const gridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
  gap: 12,
  marginTop: 22
}

const infoItemStyle = {
  background: '#1c2b40',
  borderRadius: 8,
  padding: 15,
  display: 'flex',
  flexDirection: 'column',
  gap: 9,
  minWidth: 0
}


function ResearchPortal() {
  const [patientCase, setPatientCase] = useState(null)

  if (!patientCase) {
    return <PatientIntake onCreate={setPatientCase} />
  }

  return (
    <VisualizationLab
      patientCase={patientCase}
      onNewCase={() => setPatientCase(null)}
    />
  )
}

createRoot(document.getElementById('root')).render(<ResearchPortal />)

