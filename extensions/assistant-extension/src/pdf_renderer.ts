import type { InternalExtensionContext } from '@janhq/core'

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

export type TypstAsset = { name: string; dataBase64: string }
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
  const boxW = 600, boxH = 58, gap = 38, top = 28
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
export function buildTypstDocument(title: string, content: string): { source: string; images: TypstAsset[] } {
  if ([...title, ...content].some((char) => {
    const codePoint = char.codePointAt(0) ?? 0
    return codePoint >= 0x0980 && codePoint <= 0x09ff
  })) {
    throw new Error('PDF export is temporarily English-only while Bengali Unicode shaping is disabled. Use DOCX for Bengali or mixed Bengali-English documents.');
  }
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
    '#set text(font: "Arial", size: 10pt, lang: "en", fill: rgb("283846"))',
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

/** Create a vector-first PDF through the pinned native Typst engine.
 * Text remains searchable/selectable; headings, tables, charts and flow diagrams
 * are vector output. Bengali shaping is handled by Typst with Windows font fallback.
 */
export async function renderAcademicPdf(ctx: InternalExtensionContext, title: string, content: string): Promise<Uint8Array> {
  const { source, images } = buildTypstDocument(title, content)
  const encoded = await ctx.internal.nativeCommands.invoke<string>('render_typst_pdf', { source, images })
  const binary = atob(encoded)
  const pdf = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) pdf[index] = binary.charCodeAt(index)
  if (pdf.length < 100 || new TextDecoder().decode(pdf.subarray(0, 5)) !== '%PDF-') {
    throw new Error('Typst returned an invalid PDF document.')
  }
  return pdf
}
