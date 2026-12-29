import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'

export type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx'
const TOOL_NAME = 'generate_document'
const encoder = new TextEncoder()
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
const utf8 = (s: string) => encoder.encode(s)
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) { out.set(p, offset); offset += p.length }
  return out
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (const b of data) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Minimal ZIP STORE implementation for the small XML files in Open XML documents. */
function zip(entries: Array<{ name: string; data: string | Uint8Array }>): Uint8Array {
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  let centralSize = 0
  for (const entry of entries) {
    const name = utf8(entry.name)
    const data = typeof entry.data === 'string' ? utf8(entry.data) : entry.data
    const crc = crc32(data)
    const h = new Uint8Array(30 + name.length)
    const v = new DataView(h.buffer)
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true)
    v.setUint16(6, 0x0800, true); v.setUint16(8, 0, true)
    v.setUint32(14, crc, true); v.setUint32(18, data.length, true)
    v.setUint32(22, data.length, true); v.setUint16(26, name.length, true)
    h.set(name, 30); local.push(h, data)

    const d = new Uint8Array(46 + name.length)
    const dv = new DataView(d.buffer)
    dv.setUint32(0, 0x02014b50, true); dv.setUint16(4, 20, true)
    dv.setUint16(6, 20, true); dv.setUint16(8, 0x0800, true)
    dv.setUint16(10, 0, true); dv.setUint32(16, crc, true)
    dv.setUint32(20, data.length, true); dv.setUint32(24, data.length, true)
    dv.setUint16(28, name.length, true); dv.setUint32(42, offset, true)
    d.set(name, 46); central.push(d)
    offset += h.length + data.length
    centralSize += d.length
  }
  const end = new Uint8Array(22)
  const e = new DataView(end.buffer)
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true)
  e.setUint16(10, entries.length, true); e.setUint32(12, centralSize, true)
  e.setUint32(16, offset, true)
  return concat([...local, ...central, end])
}

function cleanLines(content: string): string[] {
  return content.replace(/\r\n?/g, '\n').split('\n').map((line) => {
    const t = line.trim()
    if (/^\|?\s*:?-{3,}/.test(t)) return ''
    return line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/^\s*[-*+]\s+/, '• ').replace(/^\s*\d+[.)]\s+/, '• ')
  })
}

function createDocx(title: string, content: string): Uint8Array {
  const paragraphs = [title, ...cleanLines(content)].map((line, i) =>
    '<w:p>' + (i === 0 ? '<w:pPr><w:pStyle w:val="Title"/></w:pPr>' : '') +
    '<w:r><w:t xml:space="preserve">' + xml(line) + '</w:t></w:r></w:p>'
  ).join('')
  const doc = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style></w:styles>'
  return zip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: doc }, { name: 'word/styles.xml', data: styles },
    { name: 'word/_rels/document.xml.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
  ])
}

function tableRows(content: string): string[][] {
  const lines = content.split(/\r?\n/).filter((line) => line.trim())
  const table = lines.filter((line) => line.includes('|'))
  if (table.length > 1) return table.filter((line) => !/^\s*\|?\s*:?-{3,}/.test(line)).map((line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim()))
  return lines.map((line) => line.includes('\t') ? line.split('\t') : [line.replace(/^\s*[-*+]\s+/, '')])
}
function columnName(index: number): string {
  let n = index + 1, out = ''
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26) }
  return out
}
function createXlsx(title: string, content: string): Uint8Array {
  const rows = [[title], ...tableRows(content)]
  const xmlRows = rows.map((row, ri) => '<row r="' + (ri + 1) + '">' + row.map((value, ci) =>
    '<c r="' + columnName(ci) + (ri + 1) + '" t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>'
  ).join('') + '</row>').join('')
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + xmlRows + '</sheetData></worksheet>'
  return zip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Document" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ])
}

function createPptx(title: string, content: string): Uint8Array {
  const lines = cleanLines(content).filter((s) => s.trim())
  const groups: string[][] = []
  for (let i = 0; i < lines.length; i += 7) groups.push(lines.slice(i, i + 7))
  if (!groups.length) groups.push([])
  const ids = groups.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>').join('')
  const slides = groups.map((group, i) => {
    const titleShape = '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="480000" y="260000"/><a:ext cx="8200000" cy="900000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800" b="1"/><a:t>' + xml(i === 0 ? title : title + ' (' + (i + 1) + ')') + '</a:t></a:r></a:p></p:txBody></p:sp>'
    const body = group.map((line) => '<a:p><a:pPr/><a:r><a:rPr lang="en-US" sz="1800"/><a:t>' + xml(line) + '</a:t></a:r></a:p>').join('')
    const bodyShape = '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="620000" y="1350000"/><a:ext cx="7900000" cy="3500000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' + body + '</p:txBody></p:sp>'
    return { name: 'ppt/slides/slide' + (i + 1) + '.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' + titleShape + bodyShape + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>' }
  })
  const slideRels = groups.map((_, i) => ({ name: 'ppt/slides/_rels/slide' + (i + 1) + '.xml.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>' }))
  const contentOverrides = groups.map((_, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>').join('')
  const presentationRels = '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' + groups.map((_, i) => '<Relationship Id="rId' + (i + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>').join('')
  const types = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' + contentOverrides + '</Types>'
  const presentation = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>' + ids + '</p:sldIdLst><p:sldSz cx="9144000" cy="5143500" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>'
  const master = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" bg1="lt1" bg2="lt2" folHlink="folHlink" hlink="hlink" tx1="dk1" tx2="dk2"/><p:sldLayoutIdLst><p:sldLayoutId id="1" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>'
  const layout = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'
  const theme = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Jan"><a:themeElements>' +
    '<a:clrScheme name="Jan"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F9FAFB"/></a:lt2><a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="0F766E"/></a:accent2><a:accent3><a:srgbClr val="D97706"/></a:accent3><a:accent4><a:srgbClr val="7C3AED"/></a:accent4><a:accent5><a:srgbClr val="DB2777"/></a:accent5><a:accent6><a:srgbClr val="0891B2"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>' +
    '<a:fontScheme name="Jan"><a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="Jan"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="lt1"/></a:solidFill><a:solidFill><a:schemeClr val="lt1"/></a:solidFill><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
    '</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>'
  return zip([
    { name: '[Content_Types].xml', data: types },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>' },
    { name: 'ppt/presentation.xml', data: presentation },
    { name: 'ppt/_rels/presentation.xml.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + presentationRels + '</Relationships>' },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: master },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>' },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: layout },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>' },
    { name: 'ppt/theme/theme1.xml', data: theme }, ...slides, ...slideRels,
  ])
}

function decodeBase64(value: string): Uint8Array {
  const raw = atob(value), out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}
function encodeBase64(bytes: Uint8Array): string {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(raw)
}
function createPdf(title: string, content: string): Uint8Array {
  if (typeof document === 'undefined') throw new Error('PDF export requires the browser canvas')
  const canvas = document.createElement('canvas')
  canvas.width = 1240; canvas.height = 1754
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not initialise PDF canvas')
  const pageImages: Uint8Array[] = []
  const margin = 105, maxWidth = canvas.width - margin * 2
  const lines = cleanLines(content)
  let pageLines: string[] = []
  const draw = () => {
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = '#111827'; ctx.font = 'bold 34px sans-serif'
    ctx.fillText(title.slice(0, 100), margin, 115)
    ctx.font = '20px sans-serif'
    let y = 180
    for (const line of pageLines) {
      if (!line) { y += 18; continue }
      const words = line.split(/\s+/)
      let current = ''
      for (const word of words) {
        const candidate = current ? current + ' ' + word : word
        if (current && ctx.measureText(candidate).width > maxWidth) {
          ctx.fillText(current, margin, y); y += 32; current = word
        } else current = candidate
      }
      if (current) { ctx.fillText(current, margin, y); y += 32 }
    }
  }
  const capture = () => {
    const url = canvas.toDataURL('image/jpeg', 0.88)
    pageImages.push(decodeBase64(url.slice(url.indexOf(',') + 1)))
  }
  draw()
  for (const line of lines) {
    if (pageLines.length > 0) {
      pageLines.push(line)
      draw()
      // If text has entered the bottom margin, move the last logical line to a new page.
      let roughRows = 0
      for (const item of pageLines) roughRows += Math.max(1, Math.ceil(ctx.measureText(item).width / maxWidth))
      if (roughRows > 42) {
        pageLines.pop(); draw(); capture(); pageLines = [line]; draw()
      }
    } else { pageLines = [line]; draw() }
  }
  capture()

  const ascii = (s: string) => encoder.encode(s)
  const objects: Uint8Array[] = []
  const offsets: number[] = [0]
  let objectBytes = 0
  const add = (id: number, body: Uint8Array) => {
    offsets[id] = objectBytes
    const head = ascii(id + ' 0 obj\n'), tail = ascii('\nendobj\n')
    objects.push(head, body, tail); objectBytes += head.length + body.length + tail.length
  }
  const kids = pageImages.map((_, i) => (3 + i * 3) + ' 0 R').join(' ')
  add(1, ascii('<< /Type /Catalog /Pages 2 0 R >>'))
  add(2, ascii('<< /Type /Pages /Kids [' + kids + '] /Count ' + pageImages.length + ' >>'))
  pageImages.forEach((image, i) => {
    const page = 3 + i * 3, img = page + 1, stream = page + 2
    add(page, ascii('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 ' + img + ' 0 R >> >> /Contents ' + stream + ' 0 R >>'))
    const imageHead = ascii('<< /Type /XObject /Subtype /Image /Width 1240 /Height 1754 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + image.length + ' >>\nstream\n')
    add(img, concat([imageHead, image, ascii('\nendstream')]))
    const commands = 'q\n595 0 0 842 0 0 cm\n/Im0 Do\nQ\n'
    add(stream, ascii('<< /Length ' + ascii(commands).length + ' >>\nstream\n' + commands + 'endstream'))
  })
  const header = ascii('%PDF-1.4\n')
  const body = concat(objects)
  const startXref = header.length + body.length
  const xref = 'xref\n0 ' + offsets.length + '\n0000000000 65535 f \n' +
    offsets.slice(1).map((v) => String(v + header.length).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + startXref + '\n%%EOF'
  return concat([header, body, ascii(xref)])
}

export function createDocumentBytes(format: DocumentFormat, title: string, content: string): Uint8Array {
  if (format === 'pdf') return createPdf(title, content)
  if (format === 'docx') return createDocx(title, content)
  if (format === 'xlsx') return createXlsx(title, content)
  return createPptx(title, content)
}

function safeFilename(value: string, format: DocumentFormat): string {
  const base = value.trim().replace(/\.(pdf|docx|xlsx|pptx)$/i, '').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 72)
  return (base || 'jan-document') + '.' + format
}
function fail(text: string): MCPToolCallResult { return { error: text, content: [{ type: 'text', text }] } }
function ok(text: string): MCPToolCallResult { return { error: '', content: [{ type: 'text', text }] } }

export function registerDocumentGenerator(ctx: InternalExtensionContext): { dispose(): void } {
  const tool: MCPTool = {
    name: TOOL_NAME,
    server: RAG_INTERNAL_SERVER,
    description: 'Create and save a real file when the user asks for PDF, Word DOCX, Excel XLSX, or PowerPoint PPTX. Pass the complete content of the document, not only a summary. Use this tool instead of printing only the document text in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx'], description: 'Document format.' },
        title: { type: 'string', description: 'Document title.' },
        filename: { type: 'string', description: 'Optional filename without the extension.' },
        content: { type: 'string', description: 'Complete document body in Markdown or plain text.' },
      },
      required: ['format', 'title', 'content'],
    },
  }
  return ctx.internal.tools.register({
    name: TOOL_NAME,
    definition: () => tool,
    call: async (args) => {
      try {
        const format = String(args.format || '') as DocumentFormat
        if (!['pdf', 'docx', 'xlsx', 'pptx'].includes(format)) return fail('Choose pdf, docx, xlsx or pptx.')
        const title = String(args.title || 'Jan Document').slice(0, 180)
        const body = String(args.content || '')
        if (!body.trim()) return fail('Document content is empty.')
        if (body.length > 1_000_000) return fail('Document content exceeds the 1 MB safety limit.')
        const filename = safeFilename(String(args.filename || title), format)
        const bytes = createDocumentBytes(format, title, body)
        await ctx.internal.fs.mkdir('file://generated-documents').catch(() => undefined)
        await ctx.internal.fs.writeBlob('file://generated-documents/' + filename, encodeBase64(bytes))
        return ok(JSON.stringify({
          status: 'saved',
          filename,
          format,
          location: 'generated-documents/' + filename,
          message: 'Document generated and saved inside the Jan data folder. Tell the user its exact filename and location.',
        }))
      } catch (error) {
        return fail('Document generation failed: ' + (error instanceof Error ? error.message : String(error)))
      }
    },
  })
}
