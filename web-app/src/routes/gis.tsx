/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute } from '@tanstack/react-router'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDownToLine, Eye, EyeOff, FileJson, FileUp, Layers3, Map,
  Minus, Plus, Save, Table2, Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'

export const Route = createFileRoute('/gis' as any)({ component: GISWorkspace })

type Position = [number, number, ...number[]]
type Feature = { type: 'Feature'; geometry: any; properties: Record<string, unknown>; id?: string | number }
type Layer = { id: string; name: string; color: string; visible: boolean; opacity: number; features: Feature[]; source: string; renderer: 'single' | 'categorized'; field: string }
type Bounds = { minX: number; minY: number; maxX: number; maxY: number }

const PALETTE = ['#2563eb', '#dc6b38', '#159b78', '#8b5cf6', '#c18b20', '#db4c86']
const EMPTY_BOUNDS: Bounds = { minX: -180, minY: -90, maxX: 180, maxY: 90 }

function csvRows(source: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], cell = '', quoted = false
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (char === '"' && quoted && source[i + 1] === '"') { cell += '"'; i++ }
    else if (char === '"') quoted = !quoted
    else if (char === ',' && !quoted) { row.push(cell); cell = '' }
    else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && source[i + 1] === '\n') i++
      row.push(cell); if (row.some((v) => v.trim())) rows.push(row)
      row = []; cell = ''
    } else cell += char
  }
  row.push(cell); if (row.some((v) => v.trim())) rows.push(row)
  return rows
}

function parseKml(source: string): Feature[] {
  const doc = new DOMParser().parseFromString(source, 'text/xml')
  return Array.from(doc.getElementsByTagName('Placemark')).flatMap((place, index) => {
    const name = place.getElementsByTagName('name')[0]?.textContent || `Feature ${index + 1}`
    const point = place.getElementsByTagName('Point')[0]?.getElementsByTagName('coordinates')[0]?.textContent
    const line = place.getElementsByTagName('LineString')[0]?.getElementsByTagName('coordinates')[0]?.textContent
    const polygon = place.getElementsByTagName('Polygon')[0]?.getElementsByTagName('outerBoundaryIs')[0]?.getElementsByTagName('coordinates')[0]?.textContent
    const coordinates = (text: string) => text.trim().split(/\s+/).map((pair) => pair.split(',').map(Number)).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
    const geometry = point ? { type: 'Point', coordinates: coordinates(point)[0] }
      : line ? { type: 'LineString', coordinates: coordinates(line) }
      : polygon ? { type: 'Polygon', coordinates: [coordinates(polygon)] } : null
    return geometry ? [{ type: 'Feature' as const, geometry, properties: { name } }] : []
  })
}

function readFeatures(fileName: string, source: string): Feature[] {
  const ext = fileName.toLowerCase().split('.').pop()
  if (ext === 'kml') return parseKml(source)
  if (ext === 'csv') {
    const rows = csvRows(source)
    if (rows.length < 2) throw new Error('CSV needs a header and at least one data row.')
    const headers = rows[0].map((h) => h.trim())
    const find = (names: string[]) => headers.findIndex((h) => names.includes(h.toLowerCase()))
    const lonIndex = find(['longitude', 'lon', 'long', 'x'])
    const latIndex = find(['latitude', 'lat', 'y'])
    if (lonIndex < 0 || latIndex < 0) throw new Error('CSV must contain longitude/latitude columns (or X/Y).')
    return rows.slice(1).flatMap((row, index) => {
      const coordinates: Position = [Number(row[lonIndex]), Number(row[latIndex])]
      if (!coordinates.every(Number.isFinite)) return []
      return [{ type: 'Feature' as const, geometry: { type: 'Point', coordinates }, properties: Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ''])), id: index + 1 }]
    })
  }
  const parsed = JSON.parse(source)
  if (parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)) return parsed.features
  if (parsed.type === 'Feature') return [parsed]
  if (parsed.type && parsed.coordinates) return [{ type: 'Feature', geometry: parsed, properties: {} }]
  throw new Error('Unsupported GeoJSON structure.')
}

function positions(value: any): Position[] {
  if (!Array.isArray(value)) return []
  if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') return [value as Position]
  return value.flatMap(positions)
}

function geometryBounds(features: Feature[]): Bounds | null {
  const points = features.flatMap((f) => positions(f.geometry?.coordinates))
  if (!points.length) return null
  return {
    minX: Math.min(...points.map((p) => p[0])), minY: Math.min(...points.map((p) => p[1])),
    maxX: Math.max(...points.map((p) => p[0])), maxY: Math.max(...points.map((p) => p[1])),
  }
}

function GISWorkspace() {
  const [layers, setLayers] = useState<Layer[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [selected, setSelected] = useState<Feature | null>(null)
  const [notice, setNotice] = useState('Import GeoJSON, KML or a CSV with longitude/latitude columns to begin.')
  const [zoom, setZoom] = useState(1)
  const [showTable, setShowTable] = useState(false)
  const [layoutTitle, setLayoutTitle] = useState('Untitled map')
  const inputRef = useRef<HTMLInputElement>(null)
  const projectRef = useRef<HTMLInputElement>(null)
  const active = layers.find((layer) => layer.id === activeId) ?? layers[0] ?? null
  const visibleLayers = layers.filter((layer) => layer.visible)
  const bounds = useMemo(() => {
    const all = visibleLayers.flatMap((layer) => layer.features)
    return geometryBounds(all) ?? EMPTY_BOUNDS
  }, [visibleLayers])
  const spanX = Math.max(bounds.maxX - bounds.minX, 0.00001)
  const spanY = Math.max(bounds.maxY - bounds.minY, 0.00001)
  const pad = 34
  const scale = Math.min((1000 - pad * 2) / spanX, (700 - pad * 2) / spanY) * zoom
  const project = (p: Position) => ({
    x: 500 + (p[0] - (bounds.minX + bounds.maxX) / 2) * scale,
    y: 350 - (p[1] - (bounds.minY + bounds.maxY) / 2) * scale,
  })
  const linePath = (coords: Position[], close = false) => coords.map((p, i) => {
    const q = project(p); return `${i ? 'L' : 'M'} ${q.x.toFixed(2)} ${q.y.toFixed(2)}`
  }).join(' ') + (close ? ' Z' : '')
  const renderGeometry = (geometry: any, layer: Layer, feature: Feature, key: string): ReactNode => {
    if (!geometry) return null
    const fieldValues = [...new Set(layer.features.map((item) => String(item.properties?.[layer.field] ?? 'Null')))].sort()
    const category = String(feature.properties?.[layer.field] ?? 'Null')
    const symbol = layer.renderer === 'categorized' ? PALETTE[fieldValues.indexOf(category) % PALETTE.length] : layer.color
    const type = geometry.type
    const c = geometry.coordinates
    if (type === 'Point') { const p = project(c as Position); return <circle key={key} cx={p.x} cy={p.y} r={5} fill={symbol} stroke="#fff" strokeWidth={1.5} onClick={() => setSelected(feature)} /> }
    if (type === 'MultiPoint') return (c as Position[]).map((p, i) => { const q = project(p); return <circle key={key + i} cx={q.x} cy={q.y} r={4} fill={symbol} stroke="#fff" onClick={() => setSelected(feature)} /> })
    if (type === 'LineString') return <path key={key} d={linePath(c as Position[])} fill="none" stroke={symbol} strokeWidth={2.2} strokeLinejoin="round" onClick={() => setSelected(feature)} />
    if (type === 'MultiLineString') return (c as Position[][]).map((line, i) => <path key={key + i} d={linePath(line)} fill="none" stroke={symbol} strokeWidth={2.2} onClick={() => setSelected(feature)} />)
    if (type === 'Polygon') return <path key={key} d={(c as Position[][]).map((ring) => linePath(ring, true)).join(' ')} fill={symbol} fillOpacity={layer.opacity / 100} stroke={symbol} strokeWidth={1.5} fillRule="evenodd" onClick={() => setSelected(feature)} />
    if (type === 'MultiPolygon') return (c as Position[][][]).map((poly, i) => <path key={key + i} d={poly.map((ring) => linePath(ring, true)).join(' ')} fill={symbol} fillOpacity={layer.opacity / 100} stroke={symbol} strokeWidth={1.5} fillRule="evenodd" onClick={() => setSelected(feature)} />)
    if (type === 'GeometryCollection') return geometry.geometries?.map((g: any, i: number) => renderGeometry(g, layer, feature, key + i))
    return null
  }
  const importFiles = async (files: FileList | null) => {
    if (!files?.length) return
    for (const file of Array.from(files)) {
      try {
        const features = readFeatures(file.name, await file.text())
        if (!features.length) throw new Error('No supported features found in this file.')
        const layer: Layer = { id: crypto.randomUUID(), name: file.name.replace(/\.[^.]+$/, ''), color: PALETTE[layers.length % PALETTE.length], visible: true, opacity: 28, features, source: file.name, renderer: 'single', field: Object.keys(features[0].properties ?? {})[0] ?? '' }
        setLayers((previous) => [...previous, layer]); setActiveId(layer.id)
        setNotice(`Loaded ${features.length.toLocaleString()} features from ${file.name}.`)
      } catch (error) { setNotice(`Could not load ${file.name}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (inputRef.current) inputRef.current.value = ''
  }
  const saveProject = () => {
    const blob = new Blob([JSON.stringify({ format: 'JanGISProject', version: 1, title: layoutTitle, layers }, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${layoutTitle.replace(/[^a-z0-9-_]+/gi, '_')}.jangis.json`; a.click(); URL.revokeObjectURL(url)
  }
  const openProject = async (file?: File) => {
    if (!file) return
    try {
      const data = JSON.parse(await file.text())
      if (data.format !== 'JanGISProject' || !Array.isArray(data.layers)) throw new Error('Not a Jan GIS project file.')
      setLayers(data.layers); setActiveId(data.layers[0]?.id ?? null); setLayoutTitle(data.title ?? 'Untitled map'); setNotice(`Project opened: ${data.layers.length} layers.`)
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)) }
    if (projectRef.current) projectRef.current.value = ''
  }
  const exportSvg = () => {
    const svg = document.getElementById('jan-gis-map')
    if (!svg) return
    const clone = svg.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('width', '1600'); clone.setAttribute('height', '1120')
    const blob = new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' })
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${layoutTitle.replace(/[^a-z0-9-_]+/gi, '_')}.svg`; a.click(); URL.revokeObjectURL(url)
    setNotice('Map exported as scalable SVG.')
  }
  const updateActive = (patch: Partial<Layer>) => setLayers((prev) => prev.map((l) => l.id === activeId ? { ...l, ...patch } : l))
  const rows = active?.features.slice(0, 100) ?? []

  return (
    <div className="flex h-svh min-h-0 flex-col bg-background text-foreground">
      <header className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex items-center gap-2"><Map className="size-5 text-primary" /><div><h1 className="text-base font-semibold">Jan GIS</h1><p className="text-[11px] text-muted-foreground">Vector mapping workspace · Early access</p></div></div>
        <div className="flex flex-wrap items-center gap-2">
          <input ref={inputRef} type="file" accept=".geojson,.json,.kml,.csv" multiple className="hidden" onChange={(e) => void importFiles(e.target.files)} />
          <input ref={projectRef} type="file" accept=".json" className="hidden" onChange={(e) => void openProject(e.target.files?.[0])} />
          <Button size="sm" variant="outline" onClick={() => projectRef.current?.click()}><FileJson className="mr-1.5 size-4" />Open project</Button>
          <Button size="sm" variant="outline" onClick={saveProject}><Save className="mr-1.5 size-4" />Save project</Button>
          <Button size="sm" onClick={() => inputRef.current?.click()}><FileUp className="mr-1.5 size-4" />Add data</Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-64 shrink-0 flex-col border-r bg-muted/20">
          <div className="flex h-10 items-center justify-between border-b px-3"><span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide"><Layers3 className="size-4" />Contents</span><span className="text-xs text-muted-foreground">{layers.length}</span></div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {layers.length === 0 && <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">No layers yet.<br />Add GeoJSON, KML or CSV data.</div>}
            {layers.map((layer) => <div key={layer.id} className={`mb-1 rounded-lg border p-2 ${activeId === layer.id ? 'border-primary/50 bg-primary/5' : 'border-transparent'}`}>
              <div className="flex items-center gap-2">
                <button className="text-muted-foreground" title={layer.visible ? 'Hide layer' : 'Show layer'} onClick={() => setLayers((p) => p.map((l) => l.id === layer.id ? { ...l, visible: !l.visible } : l))}>{layer.visible ? <Eye className="size-4" /> : <EyeOff className="size-4" />}</button>
                <button className="min-w-0 flex-1 truncate text-left text-xs font-medium" onClick={() => { setActiveId(layer.id); setSelected(null) }}>{layer.name}</button>
                <button title="Remove layer" className="text-muted-foreground hover:text-destructive" onClick={() => { setLayers((p) => p.filter((l) => l.id !== layer.id)); if (activeId === layer.id) setActiveId(null) }}><Trash2 className="size-3.5" /></button>
              </div>
              <div className="mt-1 flex items-center gap-2 pl-6"><span className="size-3 rounded-sm border" style={{ backgroundColor: layer.color, opacity: layer.opacity / 100 }} /><span className="text-[10px] text-muted-foreground">{layer.features.length.toLocaleString()} features</span></div>
            </div>)}
          </div>
          {active && <div className="space-y-3 border-t p-3">
            <p className="text-xs font-semibold">Layer appearance</p>
            <label className="block text-xs">Renderer<select value={active.renderer ?? 'single'} onChange={(e) => updateActive({ renderer: e.target.value as Layer['renderer'] })} className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"><option value="single">Single symbol</option><option value="categorized">Categorized · unique values</option></select></label>
            <label className="block text-xs">Category field<select value={active.field ?? ''} onChange={(e) => updateActive({ field: e.target.value })} className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs">{Object.keys(active.features[0]?.properties ?? {}).map((field) => <option key={field} value={field}>{field}</option>)}</select></label>
            <label className="flex items-center justify-between text-xs">Symbol color<input aria-label="Layer color" type="color" value={active.color} onChange={(e) => updateActive({ color: e.target.value })} className="h-7 w-10 cursor-pointer rounded border-0 bg-transparent" /></label>
            <label className="block text-xs">Opacity <span className="float-right tabular-nums">{active.opacity}%</span><input aria-label="Layer opacity" type="range" min="5" max="100" value={active.opacity} onChange={(e) => updateActive({ opacity: Number(e.target.value) })} className="mt-1 w-full" /></label>
          </div>}
        </aside>
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5">
            <div className="flex items-center gap-2"><span className="text-xs font-medium">Map</span><span className="text-[10px] text-muted-foreground">{visibleLayers.length} visible layers</span></div>
            <div className="flex items-center gap-1">
              <Button size="icon" variant="ghost" className="size-8" title="Zoom out" onClick={() => setZoom((z) => Math.max(.25, z / 1.25))}><Minus className="size-4" /></Button><span className="w-12 text-center text-xs tabular-nums">{Math.round(zoom * 100)}%</span><Button size="icon" variant="ghost" className="size-8" title="Zoom in" onClick={() => setZoom((z) => Math.min(12, z * 1.25))}><Plus className="size-4" /></Button>
              <Button size="sm" variant="outline" onClick={() => setZoom(1)}>Full extent</Button>
              <Button size="sm" variant="outline" onClick={() => setShowTable((v) => !v)}><Table2 className="mr-1 size-4" />Attributes</Button>
              <Button size="sm" variant="outline" onClick={exportSvg}><ArrowDownToLine className="mr-1 size-4" />Export SVG</Button>
            </div>
          </div>
          <div className="relative min-h-0 flex-1 bg-[#f2f5f7] p-3 dark:bg-[#151b22]">
            <div className="absolute left-6 top-6 z-10 rounded-md border bg-background/90 px-2 py-1 text-[10px] text-muted-foreground">WGS 84 · EPSG:4326 assumed · geographic display</div>
            <svg id="jan-gis-map" viewBox="0 0 1000 700" role="img" aria-label="GIS map canvas" className="size-full rounded-md border border-slate-300/70 bg-[#eaf0ed] shadow-sm dark:border-slate-700 dark:bg-[#202b30]">
              <defs><pattern id="gis-grid" width="50" height="50" patternUnits="userSpaceOnUse"><path d="M 50 0 L 0 0 0 50" fill="none" stroke="#94a3b8" strokeOpacity=".18" strokeWidth="1" /></pattern></defs>
              <rect width="1000" height="700" fill="url(#gis-grid)" />
              {visibleLayers.flatMap((layer) => layer.features.map((feature, i) => renderGeometry(feature.geometry, layer, feature, layer.id + i)))}
              {!layers.length && <g textAnchor="middle" fill="#64748b"><text x="500" y="325" fontSize="25" fontWeight="600">Your map starts here</text><text x="500" y="360" fontSize="15">Add GeoJSON, KML or CSV point data</text></g>}
              <g transform="translate(940 55)" fill="none" stroke="#475569" strokeWidth="2"><path d="M0 28 L0 0 L-8 12 M0 0 L8 12" /><text x="0" y="43" textAnchor="middle" fill="#475569" stroke="none" fontSize="12">N</text></g>
              <g transform="translate(40 650)" stroke="#475569" fill="none"><path d="M0 0 H100 M0 -5 V5 M100 -5 V5" strokeWidth="2" /><text x="50" y="-10" fill="#475569" stroke="none" fontSize="11" textAnchor="middle">Scale illustrative</text></g>
            </svg>
          </div>
          {showTable && <div className="h-52 shrink-0 overflow-auto border-t bg-background">
            <div className="flex items-center justify-between border-b px-3 py-2"><span className="text-xs font-semibold">Attribute table · {active?.name ?? 'No active layer'}</span><span className="text-[10px] text-muted-foreground">First 100 features</span></div>
            {rows.length ? <table className="w-full border-collapse text-left text-xs"><thead className="sticky top-0 bg-muted"><tr><th className="border-b px-3 py-2">#</th>{Object.keys(rows[0].properties ?? {}).slice(0, 8).map((key) => <th key={key} className="border-b px-3 py-2">{key}</th>)}</tr></thead><tbody>{rows.map((feature, i) => <tr key={String(feature.id ?? i)} className="hover:bg-muted/50" onClick={() => setSelected(feature)}><td className="border-b px-3 py-1.5">{i + 1}</td>{Object.values(feature.properties ?? {}).slice(0, 8).map((value, j) => <td key={j} className="max-w-48 truncate border-b px-3 py-1.5">{String(value ?? '')}</td>)}</tr>)}</tbody></table> : <p className="p-4 text-xs text-muted-foreground">No attribute records.</p>}
          </div>}
          <footer className="flex min-h-8 items-center justify-between gap-3 border-t px-3 text-[10px] text-muted-foreground"><span className="truncate">{notice}</span><span className="shrink-0">{layers.reduce((n, l) => n + l.features.length, 0).toLocaleString()} features total</span></footer>
        </main>
        <aside className="hidden w-64 shrink-0 flex-col border-l bg-muted/20 xl:flex">
          <div className="border-b px-3 py-3"><h2 className="text-xs font-semibold">Map layout</h2><p className="mt-1 text-[10px] text-muted-foreground">Set a title for your map export.</p><input value={layoutTitle} onChange={(e) => setLayoutTitle(e.target.value)} className="mt-2 h-8 w-full rounded-md border bg-background px-2 text-xs" /></div>
          <div className="space-y-3 p-3"><p className="text-xs font-semibold">Selected feature</p>{selected ? <div className="space-y-2 text-xs">{Object.entries(selected.properties ?? {}).map(([key, value]) => <div key={key} className="border-b pb-1"><span className="block text-[10px] text-muted-foreground">{key}</span><span className="break-words">{String(value ?? '')}</span></div>)}</div> : <p className="text-xs text-muted-foreground">Select a map feature or attribute row to inspect its properties.</p>}</div>
          <div className="mt-auto border-t p-3"><p className="text-[10px] leading-relaxed text-muted-foreground">Current build supports vector viewing, single-symbol and categorized styling, attribute inspection, project save/open and SVG map export. Advanced geoprocessing and raster formats require the separate GIS engine integration.</p></div>
        </aside>
      </div>
    </div>
  )
}
