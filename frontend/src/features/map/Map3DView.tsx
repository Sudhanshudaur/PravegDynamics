import { useEffect, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import type { CustomLayerInterface } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import * as THREE from 'three'
import { Play, Square, RotateCcw } from 'lucide-react'
import type { PredictResponse } from '../../api/types'
import { usePlannerStore } from '../../store/plannerStore'
import { useUiStore } from '../../store/uiStore'

interface Map3DViewProps {
  result: PredictResponse | null
}

/** Compute perpendicular side-view bearing & distance-aware zoom for a 3D flight. */
function computeSideViewCamera(
  launchLat: number,
  launchLon: number,
  landingLat: number,
  landingLon: number
) {
  const midLat = (launchLat + landingLat) / 2
  const cosLat = Math.cos((midLat * Math.PI) / 180)
  const dEast = (landingLon - launchLon) * 111_320 * cosLat
  const dNorth = (landingLat - launchLat) * 111_320
  const distM = Math.hypot(dEast, dNorth)
  const flightBearingDeg = (Math.atan2(dEast, dNorth) * 180) / Math.PI
  // View from ~75 deg off the flight axis so 3D altitude and drop-lines stand out
  const sideBearing = flightBearingDeg + 75
  // Fit zoom to flight distance (short flights zoom closer, long flights zoom out)
  const zoom =
    distM < 400 ? 15.2 :
    distM < 1000 ? 14.2 :
    distM < 2500 ? 13.2 :
    distM < 6000 ? 12.2 : 11.4
  return {
    center: [(launchLon + landingLon) / 2, midLat] as [number, number],
    zoom,
    pitch: 72,
    bearing: sideBearing,
    distM,
  }
}

/**
 * Interactive 3D Map + 3D Glide Trajectory viewer using MapLibre GL JS
 * (free OSM tiles + free Terrarium 3D terrain) and a Three.js CustomLayer
 * that renders the glide path at true altitude above the 3D terrain.
 */
export function Map3DView({ result }: Map3DViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const gliderMeshRef = useRef<THREE.Object3D | null>(null)
  const pathCoordsRef = useRef<THREE.Vector3[]>([])
  const playIdxRef = useRef(0)
  const playingRef = useRef(false)
  const lastFlyKeyRef = useRef('')
  const styleReadyRef = useRef(false)

  const { launchLat, launchLon, landingLat, landingLon } = usePlannerStore()
  const { theme } = useUiStore()
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    playingRef.current = playing
    if (playing) {
      mapRef.current?.triggerRepaint()
    }
  }, [playing])

  // Initialize MapLibre 3D map
  useEffect(() => {
    if (!containerRef.current) return
    const cam = computeSideViewCamera(launchLat, launchLon, landingLat, landingLon)

    const map = new maplibregl.Map({
      container: containerRef.current,
      center: cam.center,
      zoom: cam.zoom,
      pitch: cam.pitch,
      bearing: cam.bearing,
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            attribution: '&copy; OpenStreetMap contributors',
          },
          terrarium: {
            type: 'raster-dem',
            tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
            tileSize: 256,
            encoding: 'terrarium',
            maxzoom: 15,
          },
        },
        layers: [
          {
            id: 'osm-tiles',
            type: 'raster',
            source: 'osm',
            paint: {
              'raster-brightness-max': theme === 'dark' ? 0.65 : 1.0,
              'raster-saturation': theme === 'dark' ? -0.2 : 0.0,
            },
          },
        ],
        terrain: {
          source: 'terrarium',
          exaggeration: 1.0,
        },
      },
    })

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right')
    styleReadyRef.current = false
    map.on('style.load', () => {
      styleReadyRef.current = true
    })
    map.on('load', () => {
      styleReadyRef.current = true
    })
    mapRef.current = map

    return () => {
      styleReadyRef.current = false
      map.remove()
      mapRef.current = null
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Update dark/light tile brightness dynamically
  useEffect(() => {
    const map = mapRef.current
    if (!map || !map.isStyleLoaded()) return
    if (map.getLayer('osm-tiles')) {
      map.setPaintProperty('osm-tiles', 'raster-brightness-max', theme === 'dark' ? 0.65 : 1.0)
      map.setPaintProperty('osm-tiles', 'raster-saturation', theme === 'dark' ? -0.2 : 0.0)
    }
  }, [theme])

  // Render 3D trajectory layer whenever result changes
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    const layerId = 'glide-3d-trajectory'
    const trackSourceId = 'glide-ground-track-src'
    const trackLayerId = 'glide-ground-track-line'
    const pointsSourceId = 'glide-endpoints-src'
    const pointsLayerId = 'glide-endpoints-circles'

    const attachLayer = () => {
      if (map.getLayer(layerId)) map.removeLayer(layerId)
      if (map.getLayer(trackLayerId)) map.removeLayer(trackLayerId)
      if (map.getSource(trackSourceId)) map.removeSource(trackSourceId)
      if (map.getLayer(pointsLayerId)) map.removeLayer(pointsLayerId)
      if (map.getSource(pointsSourceId)) map.removeSource(pointsSourceId)

      const pts = result?.path
      const pathColorHex =
        result?.verdict === 'NOT_REACHABLE'
          ? '#E5604F'
          : result?.verdict === 'REACHABLE_TIGHT'
            ? '#E0A526'
            : '#2FB38A'

      // Native MapLibre endpoints + ground track so trajectory is always visible on terrain
      map.addSource(pointsSourceId, {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { color: '#2FB38A' },
              geometry: { type: 'Point', coordinates: [launchLon, launchLat] },
            },
            {
              type: 'Feature',
              properties: { color: '#E0A526' },
              geometry: { type: 'Point', coordinates: [landingLon, landingLat] },
            },
          ],
        },
      })
      map.addLayer({
        id: pointsLayerId,
        type: 'circle',
        source: pointsSourceId,
        paint: {
          'circle-radius': 7,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#E8F1F5',
        },
      })

      if (!pts || pts.length < 2) {
        pathCoordsRef.current = []
        return
      }

      map.addSource(trackSourceId, {
        type: 'geojson',
        data: {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: pts.map((p) => [p.lon, p.lat]),
          },
        },
      })
      map.addLayer({
        id: trackLayerId,
        type: 'line',
        source: trackSourceId,
        paint: {
          'line-color': pathColorHex,
          'line-width': 3,
          'line-opacity': 0.55,
          'line-dasharray': [2, 2],
        },
      })

      const origin = maplibregl.MercatorCoordinate.fromLngLat(
        [pts[0].lon, pts[0].lat],
        pts[0].heightM
      )
      const scale = origin.meterInMercatorCoordinateUnits()

      const toLocal = (lon: number, lat: number, altM: number) => {
        const mc = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], altM)
        return new THREE.Vector3(
          (mc.x - origin.x) / scale,
          (mc.y - origin.y) / scale,
          ((mc.z ?? 0) - (origin.z ?? 0)) / scale
        )
      }

      const rawAirVecs = pts.map((p) => toLocal(p.lon, p.lat, p.heightM))
      const spanM = Math.max(50, rawAirVecs[0].distanceTo(rawAirVecs[rawAirVecs.length - 1]))
      const startH = pts[0].heightM
      const endH = pts[pts.length - 1].heightM
      // Smooth S-curve descent from high mountain launch down to valley landing
      const airVecs = pts.map((p, i) => {
        const t = pts.length > 1 ? i / (pts.length - 1) : 0
        const smoothT = t * t * (3 - 2 * t)
        const blendedT = 0.35 * t + 0.65 * smoothT
        const curvedH = startH + (endH - startH) * blendedT
        const safeH = i === 0 || i === pts.length - 1 ? p.heightM : Math.max(p.groundM + 8, curvedH)
        return toLocal(p.lon, p.lat, safeH)
      })
      const groundVecs = pts.map((p) => toLocal(p.lon, p.lat, p.groundM))
      pathCoordsRef.current = airVecs

      let camera: THREE.Camera
      let scene: THREE.Scene
      let renderer: THREE.WebGLRenderer

      const customLayer: CustomLayerInterface = {
        id: layerId,
        type: 'custom',
        renderingMode: '3d',
        onAdd(_m, gl) {
          camera = new THREE.Camera()
          scene = new THREE.Scene()

          const ambient = new THREE.AmbientLight(0xffffff, 0.9)
          scene.add(ambient)

          const tubeRadius = Math.max(4, Math.min(14, spanM * 0.0035))
          const markerRadius = Math.max(8, Math.min(28, spanM * 0.007))

          // 3D elevated glide trajectory (deduplicate consecutive points so TubeGeometry never gets NaN tangents)
          const uniqueAirVecs: THREE.Vector3[] = []
          for (const v of airVecs) {
            if (uniqueAirVecs.length === 0 || v.distanceTo(uniqueAirVecs[uniqueAirVecs.length - 1]) > 0.5) {
              uniqueAirVecs.push(v)
            }
          }
          const pathColorHexNum =
            result?.verdict === 'NOT_REACHABLE' ? 0xe5604f : result?.verdict === 'REACHABLE_TIGHT' ? 0xe0a526 : 0x2fb38a

          if (uniqueAirVecs.length >= 2) {
            const curve = new THREE.CatmullRomCurve3(uniqueAirVecs)
            const tubeGeo = new THREE.TubeGeometry(curve, Math.min(240, uniqueAirVecs.length * 3), tubeRadius, 12, false)
            const tubeMat = new THREE.MeshBasicMaterial({
              color: pathColorHexNum,
              side: THREE.DoubleSide,
            })
            const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat)
            tubeMesh.frustumCulled = false
            scene.add(tubeMesh)
          }

          const airLineGeo = new THREE.BufferGeometry().setFromPoints(airVecs)
          const airLineMat = new THREE.LineBasicMaterial({ color: pathColorHexNum })
          const airLine = new THREE.Line(airLineGeo, airLineMat)
          airLine.frustumCulled = false
          scene.add(airLine)

          // Ground shadow track
          const groundGeo = new THREE.BufferGeometry().setFromPoints(groundVecs)
          const groundMat = new THREE.LineBasicMaterial({ color: 0x0b1b26, transparent: true, opacity: 0.75 })
          const groundLine = new THREE.Line(groundGeo, groundMat)
          groundLine.frustumCulled = false
          scene.add(groundLine)

          // Vertical clearance drop-lines every N points
          const dropVerts: THREE.Vector3[] = []
          const stride = Math.max(1, Math.floor(airVecs.length / 18))
          for (let i = 0; i < airVecs.length; i += stride) {
            dropVerts.push(airVecs[i], groundVecs[i])
          }
          const dropGeo = new THREE.BufferGeometry().setFromPoints(dropVerts)
          const dropMat = new THREE.LineBasicMaterial({ color: 0xb4d3e2, transparent: true, opacity: 0.5 })
          const dropLines = new THREE.LineSegments(dropGeo, dropMat)
          dropLines.frustumCulled = false
          scene.add(dropLines)

          // Launch & Landing 3D markers
          const markerGeo = new THREE.SphereGeometry(markerRadius, 16, 16)
          const launchMesh = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: 0x2fb38a, side: THREE.DoubleSide }))
          launchMesh.position.copy(airVecs[0])
          launchMesh.frustumCulled = false
          scene.add(launchMesh)

          const endMesh = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: 0xe0a526, side: THREE.DoubleSide }))
          endMesh.position.copy(airVecs[airVecs.length - 1])
          endMesh.frustumCulled = false
          scene.add(endMesh)

          // Animated 3D glider marker
          const gliderMesh = new THREE.Mesh(
            new THREE.SphereGeometry(markerRadius * 1.35, 16, 16),
            new THREE.MeshBasicMaterial({ color: 0xe8f1f5, side: THREE.DoubleSide })
          )
          gliderMesh.position.copy(airVecs[0])
          gliderMesh.visible = false
          gliderMesh.frustumCulled = false
          scene.add(gliderMesh)
          gliderMeshRef.current = gliderMesh

          renderer = new THREE.WebGLRenderer({
            canvas: map.getCanvas(),
            context: gl,
            antialias: true,
          })
          renderer.autoClear = false
        },
        onRemove() {
          scene?.traverse((obj) => {
            if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
              obj.geometry?.dispose()
              if (Array.isArray(obj.material)) {
                obj.material.forEach((m) => m.dispose())
              } else {
                obj.material?.dispose()
              }
            }
          })
          renderer?.dispose()
        },
        render(_gl, args) {
          const mainMatrix = args.defaultProjectionData?.mainMatrix
          if (!mainMatrix) return
          const modelMatrix = new THREE.Matrix4()
            .makeTranslation(origin.x, origin.y, origin.z ?? 0)
            .scale(new THREE.Vector3(scale, scale, scale))

          const projection = new THREE.Matrix4().fromArray(
            mainMatrix as number[]
          )
          camera.projectionMatrix = projection.multiply(modelMatrix)
          renderer.resetState()
          renderer.render(scene, camera)
          if (playingRef.current) {
            map.triggerRepaint()
          }
        },
      }

      map.addLayer(customLayer)
      map.triggerRepaint()
      const flyKey = `${launchLat.toFixed(4)},${launchLon.toFixed(4)},${landingLat.toFixed(4)},${landingLon.toFixed(4)}`
      if (lastFlyKeyRef.current !== flyKey) {
        lastFlyKeyRef.current = flyKey
        const cam = computeSideViewCamera(launchLat, launchLon, landingLat, landingLon)
        map.flyTo({
          center: cam.center,
          zoom: cam.zoom,
          pitch: cam.pitch,
          bearing: cam.bearing,
          duration: 900,
        })
      }
    }

    if (styleReadyRef.current || map.isStyleLoaded()) {
      attachLayer()
      return undefined
    }
    const onReady = () => {
      styleReadyRef.current = true
      attachLayer()
    }
    map.once('style.load', onReady)
    return () => {
      map.off('style.load', onReady)
    }
  }, [result, launchLat, launchLon, landingLat, landingLon])

  // Animate glider along 3D path
  useEffect(() => {
    const mesh = gliderMeshRef.current
    const coords = pathCoordsRef.current
    if (!playing || !mesh || coords.length === 0) {
      if (mesh) mesh.visible = false
      return
    }

    mesh.visible = true
    const timer = window.setInterval(() => {
      playIdxRef.current += 1
      if (playIdxRef.current >= coords.length) {
        playIdxRef.current = 0
        setPlaying(false)
        mesh.visible = false
        return
      }
      mesh.position.copy(coords[playIdxRef.current])
    }, 45)

    return () => window.clearInterval(timer)
  }, [playing])

  const resetCamera = () => {
    const cam = computeSideViewCamera(launchLat, launchLon, landingLat, landingLon)
    mapRef.current?.flyTo({
      center: cam.center,
      zoom: cam.zoom,
      pitch: cam.pitch,
      bearing: cam.bearing,
      duration: 700,
    })
  }

  return (
    <div className="relative w-full h-full" aria-label="3D glide trajectory map">
      <div ref={containerRef} className="w-full h-full" />

      <div className="absolute top-20 right-16 z-[400] flex items-center gap-2">
        <button
          type="button"
          onClick={resetCamera}
          className="panel px-3 py-2 flex items-center gap-1.5 text-xs font-medium text-primary hover:border-[var(--border-hover)] transition-base"
          aria-label="Reset 3D camera"
        >
          <RotateCcw size={13} />
          <span>Reset 3D</span>
        </button>

        {result?.path && result.path.length > 1 && (
          <button
            type="button"
            onClick={() => {
              playIdxRef.current = 0
              setPlaying((p) => !p)
            }}
            className="panel px-3.5 py-2 flex items-center gap-2 text-xs font-medium text-primary hover:border-[var(--border-hover)] transition-base"
            aria-label={playing ? 'Stop 3D glide animation' : 'Play 3D glide animation'}
          >
            {playing ? <Square size={13} /> : <Play size={13} />}
            <span>{playing ? 'Stop' : 'Play 3D flight'}</span>
          </button>
        )}
      </div>
    </div>
  )
}
