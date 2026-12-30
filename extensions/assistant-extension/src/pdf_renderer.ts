import { invoke } from '@tauri-apps/api/core'

type Block =
  | { kind: 'heading'; text: string; level: number }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'chart'; spec: ChartSpec }
  | { kind: 'flow'; labels: string[] }
  | { kind: 'image'; caption: string; source: string }
type ChartSpec = {
  type?: 'bar' | 'line' | 'pie' | 'scatter'
  title?: string
  data?: Array<{ label?: string; x?: string | number; value?: number; y?: number }>
}
type Page = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; y: number }

const PAGE_WIDTH = 595
const PAGE_HEIGHT = 842
const SCALE = 2
const MARGIN = 48
const BODY_WIDTH = PAGE_WIDTH - MARGIN * 2
const FONT = '"Nirmala UI", "Noto Sans Bengali", "Vrinda", "Arial", sans-serif'
const NAVY = '#17324d'
const TEAL = '#087f83'
const TEXT = '#283846'
const MUTED = '#657583'
const RULE = '#dbe4e9'

function cleanMarkup(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\x60([^\x60]+)\x60/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
    .replace(/(?<!_)_([^_\n]+)_(?!_)/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/\\([\\*_{}\[\]()#+\-.!])/g, '$1')
    .trim()
}
function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cleanMarkup(cell.trim()))
}
function isTableRule(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}
function parseBlocks(content: string): Block[] {
  const lines = content.replace(/\r/g, '').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const fence = /^\s*```(chart|flow|flowchart|mermaid|diagram)\s*$/i.exec(line)
    if (fence) {
      const kind = fence[1].toLowerCase()
      const code: string[] = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++])
      if (i < lines.length) i++
      const raw = code.join('\n').trim()
      if (kind === 'chart') {
        try {
          const spec = JSON.parse(raw) as ChartSpec
          if (Array.isArray(spec.data) && spec.data.length) blocks.push({ kind: 'chart', spec })
          else blocks.push({ kind: 'paragraph', text: '[Chart data is empty]' })
        } catch { blocks.push({ kind: 'paragraph', text: 'Chart data could not be read. Supply valid JSON in a chart code block.' }) }
      } else {
        const flowText = raw.replace(/^\s*(?:flowchart|graph)\s+(?:TD|TB|LR|RL|BT)\s*\n?/i, '').replace(/\n/g, ' -> ')
        const chain = flowText.split(/\s*(?:-->|->)\s*/).map(item => {
          const match = /^(?:[A-Za-z0-9_]+\s*)?[\[({](.*)[\])}]$/.exec(item.trim())
          return cleanMarkup(match?.[1] ?? item.replace(/^flowchart\s+(?:TD|TB|LR|RL|BT)\s*/i, '').trim())
        }).filter(Boolean)
        if (chain.length > 1) blocks.push({ kind: 'flow', labels: chain })
        else blocks.push({ kind: 'paragraph', text: 'Use a linear flow such as Start -> Data collection -> Analysis -> Result.' })
      }
      continue
    }
    const imageMatch = /^!\[([^\]]*)\]\((data:image\/[a-zA-Z0-9.+-]+;base64,[^)]+)\)\s*$/.exec(line.trim())
    if (imageMatch) {
      blocks.push({ kind: 'image', caption: cleanMarkup(imageMatch[1]), source: imageMatch[2] })
      i++
      continue
    }
    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableRule(lines[i + 1])) {
      const rows = [splitTableRow(line)]
      i += 2
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(splitTableRow(lines[i++]))
      if (rows.length > 1) blocks.push({ kind: 'table', rows })
      continue
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line.trim())
    if (heading) { blocks.push({ kind: 'heading', level: heading[1].length, text: cleanMarkup(heading[2]) }); i++; continue }
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line)
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(line)
    if (bullet || numbered) { blocks.push({ kind: 'bullet', text: cleanMarkup((bullet?.[1] ?? numbered?.[1]) || '') }); i++; continue }
    const paragraph = [line.trim()]
    i++
    while (i < lines.length && lines[i].trim() && !/^\s*#{1,3}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith('|') && !/^\s*```(chart|flow|flowchart|mermaid|diagram)/i.test(lines[i]) &&
      !/^!\[[^\]]*\]\(data:image\//.test(lines[i].trim())) paragraph.push(lines[i++].trim())
    blocks.push({ kind: 'paragraph', text: cleanMarkup(paragraph.join(' ')) })
  }
  return blocks
}

function makePage(title: string, pageNumber: number): Page {
  const canvas = document.createElement('canvas')
  canvas.width = PAGE_WIDTH * SCALE
  canvas.height = PAGE_HEIGHT * SCALE
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Jan could not initialise the PDF canvas renderer.')
  ctx.scale(SCALE, SCALE)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT)
  ctx.fillStyle = NAVY
  ctx.fillRect(0, 0, PAGE_WIDTH, 8)
  ctx.font = 'bold 8px ' + FONT
  ctx.fillStyle = TEAL
  ctx.fillText('ACADEMIC DOCUMENT', MARGIN, 34)
  ctx.font = '8px ' + FONT
  ctx.fillStyle = MUTED
  ctx.textAlign = 'right'
  ctx.fillText(pageNumber === 1 ? 'RESEARCH • REPORT • STUDY' : title.slice(0, 52), PAGE_WIDTH - MARGIN, 34)
  ctx.textAlign = 'left'
  ctx.strokeStyle = RULE
  ctx.lineWidth = 0.8
  ctx.beginPath(); ctx.moveTo(MARGIN, 46); ctx.lineTo(PAGE_WIDTH - MARGIN, 46); ctx.stroke()
  return { canvas, ctx, y: 66 }
}
function newPage(pages: Page[], title: string): Page {
  const page = makePage(title, pages.length + 1)
  pages.push(page)
  return page
}
function ensureSpace(page: Page, pages: Page[], title: string, height: number): Page {
  return page.y + height > 770 ? newPage(pages, title) : page
}
function wrapText(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const candidate = current ? current + ' ' + word : word
    if (ctx.measureText(candidate).width <= width || !current) current = candidate
    else { lines.push(current); current = word }
  }
  if (current) lines.push(current)
  return lines.length ? lines : ['']
}
function drawParagraph(page: Page, pages: Page[], title: string, text: string, kind: 'body' | 'bullet' = 'body'): Page {
  const indent = kind === 'bullet' ? 14 : 0
  page.ctx.font = '10px ' + FONT
  const lines = wrapText(page.ctx, text, BODY_WIDTH - indent - 4)
  lines.forEach((line, index) => {
    if (page.y + 18 > 770) page = newPage(pages, title)
    if (kind === 'bullet' && index === 0) {
      page.ctx.fillStyle = TEAL
      page.ctx.beginPath(); page.ctx.arc(MARGIN + 3, page.y + 4, 2, 0, Math.PI * 2); page.ctx.fill()
    }
    page.ctx.font = '10px ' + FONT
    page.ctx.fillStyle = TEXT
    page.ctx.fillText(line, MARGIN + indent, page.y + 10)
    page.y += 15
  })
  page.y += 7
  return page
}
function drawHeading(page: Page, pages: Page[], title: string, text: string, level: number): Page {
  page = ensureSpace(page, pages, title, level === 1 ? 45 : 36)
  page.y += level === 1 ? 8 : 4
  page.ctx.fillStyle = level === 1 ? TEAL : NAVY
  page.ctx.fillRect(MARGIN, page.y - 10, 3, level === 1 ? 20 : 17)
  page.ctx.font = (level === 1 ? 'bold 15px ' : 'bold 12px ') + FONT
  page.ctx.fillStyle = level === 1 ? NAVY : '#24566c'
  const lines = wrapText(page.ctx, text, BODY_WIDTH - 16)
  lines.forEach((line, index) => page.ctx.fillText(line, MARGIN + 12, page.y + index * (level === 1 ? 18 : 15) + 3))
  page.y += lines.length * (level === 1 ? 18 : 15) + 9
  return page
}
function drawTable(page: Page, pages: Page[], title: string, rows: string[][]): Page {
  const count = Math.max(1, ...rows.map(row => row.length))
  const colWidth = BODY_WIDTH / count
  const drawRow = (row: string[], header: boolean): void => {
    const cellLines = Array.from({ length: count }, (_, col) => {
      page.ctx.font = (header ? 'bold 8px ' : '8px ') + FONT
      return wrapText(page.ctx, row[col] ?? '', colWidth - 12)
    })
    const rowHeight = Math.max(27, ...cellLines.map(lines => lines.length * 11 + 12))
    if (page.y + rowHeight > 770) page = newPage(pages, title)
    const top = page.y
    page.ctx.fillStyle = header ? NAVY : '#ffffff'
    page.ctx.fillRect(MARGIN, top, BODY_WIDTH, rowHeight)
    if (!header && rows.indexOf(row) % 2 === 0) { page.ctx.fillStyle = '#f3f7f8'; page.ctx.fillRect(MARGIN, top, BODY_WIDTH, rowHeight) }
    page.ctx.strokeStyle = RULE; page.ctx.lineWidth = 0.5
    page.ctx.strokeRect(MARGIN, top, BODY_WIDTH, rowHeight)
    for (let col = 0; col < count; col++) {
      const x = MARGIN + col * colWidth
      if (col > 0) { page.ctx.beginPath(); page.ctx.moveTo(x, top); page.ctx.lineTo(x, top + rowHeight); page.ctx.stroke() }
      page.ctx.font = (header ? 'bold 8px ' : '8px ') + FONT
      page.ctx.fillStyle = header ? '#ffffff' : TEXT
      cellLines[col].forEach((line, index) => page.ctx.fillText(line, x + 6, top + 15 + index * 11))
    }
    page.y += rowHeight
  }
  rows.forEach((row, index) => drawRow(row, index === 0))
  page.y += 14
  return page
}
function drawFlow(page: Page, pages: Page[], title: string, labels: string[]): Page {
  page = ensureSpace(page, pages, title, Math.min(300, labels.length * 62 + 24))
  const boxH = 34
  const boxW = Math.min(390, BODY_WIDTH - 40)
  labels.forEach((label, index) => {
    if (page.y + boxH + 22 > 770) page = newPage(pages, title)
    const lines = wrapText(page.ctx, label, boxW - 20).slice(0, 2)
    const h = Math.max(boxH, lines.length * 12 + 16)
    const x = (PAGE_WIDTH - boxW) / 2
    page.ctx.fillStyle = index === 0 || index === labels.length - 1 ? '#e8f4f3' : '#f2f5f8'
    page.ctx.strokeStyle = index === 0 || index === labels.length - 1 ? TEAL : '#9babb6'
    page.ctx.lineWidth = 1
    page.ctx.fillRect(x, page.y, boxW, h); page.ctx.strokeRect(x, page.y, boxW, h)
    page.ctx.font = 'bold 9px ' + FONT; page.ctx.fillStyle = NAVY; page.ctx.textAlign = 'center'
    lines.forEach((line, row) => page.ctx.fillText(line, PAGE_WIDTH / 2, page.y + 15 + row * 12))
    page.ctx.textAlign = 'left'
    page.y += h
    if (index < labels.length - 1) {
      const cx = PAGE_WIDTH / 2
      page.ctx.strokeStyle = TEAL; page.ctx.beginPath(); page.ctx.moveTo(cx, page.y + 1); page.ctx.lineTo(cx, page.y + 15); page.ctx.stroke()
      page.ctx.beginPath(); page.ctx.moveTo(cx - 4, page.y + 10); page.ctx.lineTo(cx, page.y + 15); page.ctx.lineTo(cx + 4, page.y + 10); page.ctx.stroke()
      page.y += 22
    } else page.y += 14
  })
  return page
}
function drawChart(page: Page, pages: Page[], title: string, spec: ChartSpec): Page {
  page = ensureSpace(page, pages, title, 265)
  const data = (spec.data ?? []).map((item, index) => ({
    label: String(item.label ?? item.x ?? 'Item ' + (index + 1)),
    value: Number(item.value ?? item.y ?? 0),
  })).filter(item => Number.isFinite(item.value))
  if (!data.length) return page
  const x = MARGIN + 8, y = page.y + 8, width = BODY_WIDTH - 16, height = 210
  page.ctx.font = 'bold 11px ' + FONT; page.ctx.fillStyle = NAVY
  page.ctx.fillText(spec.title || 'Figure', x, y + 5)
  const top = y + 24, plotH = 144, plotW = width - 50
  const max = Math.max(1, ...data.map(item => Math.abs(item.value)))
  page.ctx.strokeStyle = '#aab8c1'; page.ctx.lineWidth = 0.8
  page.ctx.beginPath(); page.ctx.moveTo(x + 38, top); page.ctx.lineTo(x + 38, top + plotH); page.ctx.lineTo(x + 38 + plotW, top + plotH); page.ctx.stroke()
  const type = spec.type ?? 'bar'
  if (type === 'pie') {
    const total = data.reduce((sum, item) => sum + Math.max(0, item.value), 0) || 1
    let angle = -Math.PI / 2
    const cx = x + 160, cy = top + 73, radius = 65
    const colors = ['#087f83', '#245b78', '#d49a37', '#71869a', '#55a6a1', '#b7c4cc']
    data.forEach((item, index) => {
      const next = angle + Math.max(0, item.value) / total * Math.PI * 2
      page.ctx.beginPath(); page.ctx.moveTo(cx, cy); page.ctx.arc(cx, cy, radius, angle, next); page.ctx.closePath()
      page.ctx.fillStyle = colors[index % colors.length]; page.ctx.fill()
      angle = next
    })
    data.forEach((item, index) => {
      const ly = top + 8 + index * 16
      page.ctx.fillStyle = colors[index % colors.length]; page.ctx.fillRect(x + 295, ly - 7, 8, 8)
      page.ctx.font = '8px ' + FONT; page.ctx.fillStyle = TEXT
      page.ctx.fillText(wrapText(page.ctx, item.label + ': ' + item.value, 150)[0], x + 308, ly)
    })
  } else if (type === 'line' || type === 'scatter') {
    const step = plotW / Math.max(1, data.length - 1)
    if (type === 'line') {
      page.ctx.strokeStyle = TEAL; page.ctx.lineWidth = 2; page.ctx.beginPath()
      data.forEach((item, index) => {
        const px = x + 38 + index * step
        const py = top + plotH - (item.value / max) * (plotH - 8)
        if (index === 0) page.ctx.moveTo(px, py); else page.ctx.lineTo(px, py)
      })
      page.ctx.stroke()
    }
    data.forEach((item, index) => {
      const px = x + 38 + index * step
      const py = top + plotH - (item.value / max) * (plotH - 8)
      page.ctx.fillStyle = TEAL; page.ctx.beginPath(); page.ctx.arc(px, py, 3, 0, Math.PI * 2); page.ctx.fill()
      page.ctx.font = '7px ' + FONT; page.ctx.fillStyle = TEXT; page.ctx.textAlign = 'center'
      page.ctx.fillText(wrapText(page.ctx, item.label, 54)[0], px, top + plotH + 13)
    })
    page.ctx.textAlign = 'left'
  } else {
    const gap = 8
    const barW = Math.max(8, (plotW - gap * (data.length - 1)) / data.length)
    data.forEach((item, index) => {
      const bh = Math.abs(item.value) / max * (plotH - 10)
      const bx = x + 38 + index * (barW + gap)
      page.ctx.fillStyle = index % 2 ? '#245b78' : TEAL
      page.ctx.fillRect(bx, top + plotH - bh, barW, bh)
      page.ctx.font = '7px ' + FONT; page.ctx.fillStyle = TEXT; page.ctx.textAlign = 'center'
      page.ctx.fillText(wrapText(page.ctx, item.label, Math.max(30, barW + gap))[0], bx + barW / 2, top + plotH + 13)
    })
    page.ctx.textAlign = 'left'
  }
  page.y += height + 18
  return page
}
async function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('An embedded image could not be loaded. Use a PNG, JPEG, or SVG data URI.'))
    image.src = source
  })
}
async function drawImageBlock(page: Page, pages: Page[], title: string, caption: string, source: string): Promise<Page> {
  const image = await loadImage(source)
  const maxWidth = BODY_WIDTH
  const maxHeight = 440
  const ratio = Math.min(maxWidth / image.width, maxHeight / image.height, 1)
  const width = image.width * ratio, height = image.height * ratio
  page = ensureSpace(page, pages, title, height + 36)
  if (page.y + height + 36 > 770) page = newPage(pages, title)
  const x = (PAGE_WIDTH - width) / 2
  page.ctx.imageSmoothingEnabled = true
  page.ctx.imageSmoothingQuality = 'high'
  page.ctx.drawImage(image, x, page.y, width, height)
  page.y += height + 6
  if (caption) {
    page.ctx.font = 'italic 8px ' + FONT; page.ctx.fillStyle = MUTED
    page.ctx.textAlign = 'center'
    wrapText(page.ctx, caption, BODY_WIDTH).forEach((line, index) => page.ctx.fillText(line, PAGE_WIDTH / 2, page.y + 9 + index * 11))
    page.ctx.textAlign = 'left'
    page.y += 14
  }
  page.y += 8
  return page
}
function encode(value: string): Uint8Array { return new TextEncoder().encode(value) }
function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let offset = 0
  parts.forEach(part => { out.set(part, offset); offset += part.length })
  return out
}
function makePdf(canvases: HTMLCanvasElement[]): Uint8Array {
  const encoder = new TextEncoder()
  const objects: Uint8Array[] = []
  objects[1] = encode('<< /Type /Catalog /Pages 2 0 R >>')
  objects[2] = encode('<< /Type /Pages /Kids [' + canvases.map((_, index) => (3 + index * 3) + ' 0 R').join(' ') + '] /Count ' + canvases.length + ' >>')
  canvases.forEach((canvas, index) => {
    const pageId = 3 + index * 3
    const contentId = pageId + 1
    const imageId = pageId + 2
    const dataUrl = canvas.toDataURL('image/jpeg', 0.91)
    const base64Data = dataUrl.slice(dataUrl.indexOf(',') + 1)
    const binary = atob(base64Data)
    const jpeg = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) jpeg[i] = binary.charCodeAt(i)
    const stream = encode('q\n595 0 0 842 0 0 cm\n/Im0 Do\nQ')
    objects[pageId] = encode('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 ' + imageId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>')
    objects[contentId] = concatBytes([encode('<< /Length ' + stream.length + ' >>\nstream\n'), stream, encode('\nendstream')])
    objects[imageId] = concatBytes([encode('<< /Type /XObject /Subtype /Image /Width ' + canvas.width + ' /Height ' + canvas.height + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.length + ' >>\nstream\n'), jpeg, encode('\nendstream')])
  })
  let pdf = encode('%PDF-1.4\n%JanPDF\n')
  const offsets = [0]
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = pdf.length
    pdf = concatBytes([pdf, encode(i + ' 0 obj\n'), objects[i], encode('\nendobj\n')])
  }
  const xrefOffset = pdf.length
  let xref = 'xref\n0 ' + objects.length + '\n0000000000 65535 f \n'
  for (let i = 1; i < objects.length; i++) xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
  xref += 'trailer\n<< /Size ' + objects.length + ' /Root 1 0 R >>\nstartxref\n' + xrefOffset + '\n%%EOF'
  return concatBytes([pdf, encode(xref)])
}


type TypstAsset = { name: string; dataBase64: string }
function typstEscape(value: string): string {
  const special = new Set(['\\', '#', '*', '_', String.fromCharCode(96), '[', ']', '{', '}', '$', '<', '>'])
  return [...value].map(char => special.has(char) ? '\\' + char : char).join('')
}
function svgEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}
function utf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}
function piePath(cx: number, cy: number, radius: number, start: number, end: number): string {
  const point = (angle: number) => [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]
  const a = point(start), b = point(end), large = end - start > Math.PI ? 1 : 0
  return 'M ' + cx + ' ' + cy + ' L ' + a[0].toFixed(2) + ' ' + a[1].toFixed(2) +
    ' A ' + radius + ' ' + radius + ' 0 ' + large + ' 1 ' + b[0].toFixed(2) + ' ' + b[1].toFixed(2) + ' Z'
}
function chartSvg(spec: ChartSpec): string {
  const width = 900, height = 430
  const data = (spec.data ?? []).map((item, index) => ({
    label: String(item.label ?? item.x ?? ('Item ' + (index + 1))),
    value: Number(item.value ?? item.y ?? 0),
  })).filter(item => Number.isFinite(item.value))
  const colors = ['#087f83', '#245b78', '#d49a37', '#71869a', '#55a6a1', '#b7c4cc']
  const title = svgEscape(spec.title || 'Figure')
  if (!data.length) return '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="430"><text x="40" y="60">' + title + ': no data</text></svg>'
  const max = Math.max(1, ...data.map(item => Math.abs(item.value)))
  let shapes = '<text x="48" y="42" font-size="26" font-weight="700" fill="#17324d">' + title + '</text>'
  if (spec.type === 'pie') {
    const total = data.reduce((sum, item) => sum + Math.max(0, item.value), 0) || 1
    let angle = -Math.PI / 2
    data.forEach((item, index) => {
      const next = angle + Math.max(0, item.value) / total * Math.PI * 2
      shapes += '<path d="' + piePath(280, 235, 150, angle, next) + '" fill="' + colors[index % colors.length] + '" stroke="#fff" stroke-width="3"/>'
      angle = next
      const y = 120 + index * 42
      shapes += '<rect x="520" y="' + (y - 19) + '" width="18" height="18" fill="' + colors[index % colors.length] + '"/><text x="550" y="' + (y - 4) + '" font-size="19" fill="#283846">' + svgEscape(item.label) + ': ' + item.value + '</text>'
    })
  } else {
    const left = 100, top = 90, plotW = 730, plotH = 250, base = top + plotH
    shapes += '<path d="M ' + left + ' ' + top + ' V ' + base + ' H ' + (left + plotW) + '" fill="none" stroke="#8797a3" stroke-width="2"/>'
    for (let tick = 1; tick <= 4; tick++) {
      const y = base - tick * plotH / 4
      shapes += '<path d="M ' + left + ' ' + y + ' H ' + (left + plotW) + '" stroke="#e3e9ed" stroke-width="1"/>'
      shapes += '<text x="' + (left - 14) + '" y="' + (y + 6) + '" text-anchor="end" font-size="16" fill="#657583">' + (max * tick / 4).toFixed(1) + '</text>'
    }
    const xAt = (index: number) => left + (index + 0.5) * plotW / data.length
    const yAt = (value: number) => base - value / max * plotH
    if (spec.type === 'line' || spec.type === 'scatter') {
      if (spec.type === 'line') {
        shapes += '<polyline points="' + data.map((item, index) => xAt(index) + ',' + yAt(item.value)).join(' ') + '" fill="none" stroke="#087f83" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>'
      }
      data.forEach((item, index) => { shapes += '<circle cx="' + xAt(index) + '" cy="' + yAt(item.value) + '" r="7" fill="#087f83"/>' })
    } else {
      const step = plotW / data.length, barW = Math.min(76, step * 0.68)
      data.forEach((item, index) => {
        const barH = Math.abs(item.value) / max * plotH, x = xAt(index) - barW / 2
        shapes += '<rect x="' + x + '" y="' + (base - barH) + '" width="' + barW + '" height="' + barH + '" rx="4" fill="' + colors[index % colors.length] + '"/>'
      })
    }
    data.forEach((item, index) => {
      const x = xAt(index)
      shapes += '<text x="' + x + '" y="' + (base + 30) + '" text-anchor="middle" font-size="15" fill="#283846">' + svgEscape(item.label.slice(0, 18)) + '</text>'
      shapes += '<text x="' + x + '" y="' + Math.max(top + 18, yAt(item.value) - 12) + '" text-anchor="middle" font-size="16" fill="#17324d">' + item.value + '</text>'
    })
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="430" viewBox="0 0 900 430"><rect width="100%" height="100%" fill="#fff"/>' + shapes + '</svg>'
}
function flowSvg(labels: string[]): string {
  const width = 820, boxW = 600, boxH = 58, gap = 38, top = 28
  const height = top * 2 + labels.length * boxH + Math.max(0, labels.length - 1) * gap
  let shapes = ''
  labels.forEach((label, index) => {
    const y = top + index * (boxH + gap), accent = index === 0 || index === labels.length - 1
    shapes += '<rect x="110" y="' + y + '" width="' + boxW + '" height="' + boxH + '" rx="12" fill="' + (accent ? '#e8f4f3' : '#f2f5f8') + '" stroke="' + (accent ? '#087f83' : '#9babb6') + '" stroke-width="2"/>'
    shapes += '<text x="410" y="' + (y + 36) + '" text-anchor="middle" font-size="22" fill="#17324d">' + svgEscape(label) + '</text>'
    if (index < labels.length - 1) shapes += '<path d="M 410 ' + (y + boxH + 2) + ' V ' + (y + boxH + gap - 7) + ' m -7 -8 l 7 8 l 7 -8" fill="none" stroke="#087f83" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'
  })
  return '<svg xmlns="http://www.w3.org/2000/svg" width="820" height="' + height + '" viewBox="0 0 820 ' + height + '"><rect width="100%" height="100%" fill="#fff"/>' + shapes + '</svg>'
}
function buildTypstDocument(title: string, content: string): { source: string; images: TypstAsset[] } {
  const images: TypstAsset[] = []
  let assetIndex = 0
  const addAsset = (prefix: string, mime: string, dataBase64: string): string => {
    const extension = mime === 'image/svg+xml' ? 'svg' : mime === 'image/jpeg' ? 'jpg' : 'png'
    const name = prefix + '_' + (++assetIndex) + '.' + extension
    images.push({ name, dataBase64 })
    return name
  }
  const imageBlock = (name: string, caption: string) =>
    '#align(center)[#image("assets/' + name + '", width: 100%)]\n' +
    (caption ? '#align(center)[#text(size: 8pt, fill: rgb("657583"), style: "italic")[' + typstEscape(caption) + ']]\n' : '')
  let source = [
    '#set page(paper: "a4", margin: (x: 19mm, top: 24mm, bottom: 22mm))',
    '#set text(font: ("Nirmala UI", "Noto Sans Bengali", "Vrinda", "Arial"), size: 10pt, lang: "bn", region: "BD", fill: rgb("283846"))',
    '#set par(justify: true, leading: 0.68em, spacing: 0.72em)',
    '#set heading(numbering: none)',
    '#set list(marker: "•", indent: 16pt, body-indent: 5pt)',
    '',
    '#align(center)[#text(size: 22pt, weight: "bold", fill: rgb("17324d"))[' + typstEscape(title) + ']]',
    '#v(12pt)',
    '#line(length: 100%, stroke: 1.2pt + rgb("087f83"))',
    '#v(12pt)',
    '',
  ].join('\n')
  for (const block of parseBlocks(content)) {
    if (block.kind === 'heading') {
      source += '#heading(level: ' + block.level + ')[' + typstEscape(block.text) + ']\n'
    } else if (block.kind === 'paragraph') {
      source += '#par(justify: true)[' + typstEscape(block.text) + ']\n'
    } else if (block.kind === 'bullet') {
      source += '- ' + typstEscape(block.text) + '\n'
    } else if (block.kind === 'table') {
      const count = Math.max(1, ...block.rows.map(row => row.length))
      const cells = block.rows.flatMap((row, rowIndex) =>
        Array.from({ length: count }, (_, col) => {
          const text = typstEscape(row[col] ?? '')
          return rowIndex === 0 ? '[#text(weight: "bold", fill: rgb("17324d"))[' + text + ']]' : '[' + text + ']'
        })
      )
      source += '#table(columns: ' + count + ', stroke: 0.5pt + rgb("dbe4e9"), inset: 6pt, ' + cells.join(', ') + ')\n'
    } else if (block.kind === 'chart') {
      const name = addAsset('chart', 'image/svg+xml', utf8Base64(chartSvg(block.spec)))
      source += imageBlock(name, '')
    } else if (block.kind === 'flow') {
      const name = addAsset('flow', 'image/svg+xml', utf8Base64(flowSvg(block.labels)))
      source += imageBlock(name, '')
    } else if (block.kind === 'image') {
      const match = /^data:(image\/(?:png|jpeg|jpg|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i.exec(block.source)
      if (match) {
        const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase()
        const name = addAsset('figure', mime, match[2].replace(/\s/g, ''))
        source += imageBlock(name, block.caption)
      } else {
        source += '#par[' + typstEscape('[Embedded figure omitted: unsupported image data URI] ' + block.caption) + ']\n'
      }
    }
    source += '#v(5pt)\n'
  }
  return { source, images }
}

/** Render a designed, multi-page PDF using the system's complex-script fonts.
 * Canvas text layout delegates Bengali glyph shaping to the Chromium/WebView
 * text stack, while charts, tables, flow diagrams and embedded map images are
 * drawn into the same page surface. PDF pages are high-resolution JPEG layers.
 */
export async function renderAcademicPdf(title: string, content: string): Promise<Uint8Array> {
  const { source, images } = buildTypstDocument(title, content)
  const encoded = await invoke<string>('render_typst_pdf', { source, images })
  const binary = atob(encoded)
  const pdf = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) pdf[index] = binary.charCodeAt(index)
  if (pdf.length < 100 || new TextDecoder().decode(pdf.subarray(0, 5)) !== '%PDF-') {
    throw new Error('Typst returned an invalid PDF document.')
  }
  return pdf

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('The Jan PDF renderer requires the desktop WebView canvas runtime.')
  }
  try {
    if (document.fonts?.load) await document.fonts.load('10px "Nirmala UI"')
  } catch { /* use the system fallback font stack */ }
  const pages: Page[] = []
  let page = newPage(pages, title)
  page.ctx.fillStyle = NAVY
  page.ctx.font = 'bold 23px ' + FONT
  const titleLines = wrapText(page.ctx, title, BODY_WIDTH)
  titleLines.slice(0, 3).forEach((line, index) => page.ctx.fillText(line, MARGIN, 82 + index * 27))
  page.y = 88 + Math.min(3, titleLines.length) * 27
  page.ctx.fillStyle = TEAL
  page.ctx.fillRect(MARGIN, page.y, 52, 3)
  page.y += 18
  const blocks = parseBlocks(content)
  for (const block of blocks) {
    if (block.kind === 'heading') page = drawHeading(page, pages, title, block.text, block.level)
    else if (block.kind === 'paragraph') drawParagraph(page, pages, title, block.text)
    else if (block.kind === 'bullet') drawParagraph(page, pages, title, block.text, 'bullet')
    else if (block.kind === 'table') page = drawTable(page, pages, title, block.rows)
    else if (block.kind === 'flow') page = drawFlow(page, pages, title, block.labels)
    else if (block.kind === 'chart') page = drawChart(page, pages, title, block.spec)
    else if (block.kind === 'image') page = await drawImageBlock(page, pages, title, block.caption, block.source)
  }
  pages.forEach((item, index) => {
    item.ctx.strokeStyle = RULE
    item.ctx.beginPath(); item.ctx.moveTo(MARGIN, 802); item.ctx.lineTo(PAGE_WIDTH - MARGIN, 802); item.ctx.stroke()
    item.ctx.font = '8px ' + FONT; item.ctx.fillStyle = MUTED
    item.ctx.fillText('ACADEMIC REPORT', MARGIN, 818)
    item.ctx.textAlign = 'right'
    item.ctx.fillText(String(index + 1) + ' / ' + String(pages.length), PAGE_WIDTH - MARGIN, 818)
    item.ctx.textAlign = 'left'
  })
  return makePdf(pages.map(item => item.canvas))
}
