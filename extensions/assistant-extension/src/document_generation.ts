import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'
import { invoke } from '@tauri-apps/api/core'

type Args = { format: 'pdf' | 'docx' | 'xlsx' | 'pptx'; title?: string; filename?: string; content: string }
type ZipFile = { name: string; data: Uint8Array }

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function parseArgs(value: unknown): Args | undefined {
  const v = object(value)
  if (!v || typeof v.content !== 'string' || !v.content.trim() || v.content.length > 500_000) return
  if (!['pdf', 'docx', 'xlsx', 'pptx'].includes(String(v.format))) return
  return {
    format: v.format as Args['format'],
    title: typeof v.title === 'string' ? v.title.slice(0, 180) : undefined,
    filename: typeof v.filename === 'string' ? v.filename.slice(0, 140) : undefined,
    content: v.content,
  }
}

function safeName(value: string, ext: string): string {
  const base = value.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 100) || 'Jan-document'
  return base + '.' + ext
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)))
  }
  return btoa(binary)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(size)
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

// A small standards-compliant ZIP writer using STORE compression. OOXML files
// are already XML-compressed well by the OS and need no external ZIP runtime.
function zip(files: ZipFile[]): string {
  const encoder = new TextEncoder()
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  const u16 = (v: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); return b }
  const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b }
  for (const file of files) {
    const name = encoder.encode(file.name)
    const data = file.data
    const crc = crc32(data)
    const header = concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), name,
    ])
    local.push(header, data)
    const centralHeader = concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), name,
    ])
    central.push(centralHeader)
    offset += header.length + data.length
  }
  const centralBytes = concat(central)
  const localBytes = concat(local)
  const end = concat([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralBytes.length), u32(localBytes.length), u16(0),
  ])
  return base64(concat([localBytes, centralBytes, end]))
}

function textFile(name: string, text: string): ZipFile {
  return { name, data: new TextEncoder().encode(text) }
}

function docx(title: string, content: string): string {
  const paragraphs = [`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t xml:space="preserve">${xml(title)}</w:t></w:r></w:p>`]
  for (const line of content.replace(/\r/g, '').split('\n')) {
    if (!line.trim()) { paragraphs.push('<w:p/>'); continue }
    const heading = /^(#{1,3})\s+/.exec(line)
    const bullet = /^[-*]\s+/.test(line)
    const value = line.replace(/^#{1,3}\s+/, '').replace(/^[-*]\s+/, '')
    const style = heading ? `<w:pPr><w:pStyle w:val="Heading${heading[1].length}"/></w:pPr>` : bullet ? '<w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr>' : ''
    paragraphs.push(`<w:p>${style}<w:r><w:t xml:space="preserve">${xml(bullet ? '- ' + value : value)}</w:t></w:r></w:p>`)
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`
  return zip([
    textFile('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    textFile('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    textFile('word/document.xml', documentXml),
  ])
}

function xlsx(_title: string, content: string): string {
  const rows = content.replace(/\r/g, '').split('\n').filter(Boolean).map(line => {
    const delimiter = line.includes('\t') ? '\t' : ','
    return line.split(delimiter).map(cell => cell.trim())
  })
  const col = (n: number): string => {
    let value = n + 1, name = ''
    while (value) { const rem = (value - 1) % 26; name = String.fromCharCode(65 + rem) + name; value = Math.floor((value - 1) / 26) }
    return name
  }
  const sheetRows = rows.map((row, ri) => `<row r="${ri + 1}">${row.map((value, ci) => {
    const ref = col(ci) + (ri + 1)
    return /^-?\d+(\.\d+)?$/.test(value)
      ? `<c r="${ref}"><v>${value}</v></c>`
      : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`
  }).join('')}</row>`).join('')
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`
  return zip([
    textFile('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    textFile('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    textFile('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    textFile('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    textFile('xl/worksheets/sheet1.xml', sheet),
  ])
}

function pptx(title: string, content: string): string {
  const sections = content.split(/\n\s*---\s*\n/)
  const files: ZipFile[] = []
  const slideIds = sections.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')
  const slideRels = sections.map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('')
  files.push(
    textFile('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${sections.map((_,i)=>`<Override PartName="/ppt/slides/slide${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('')}</Types>`),
    textFile('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'),
    textFile('ppt/presentation.xml', `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="wide"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`),
    textFile('ppt/_rels/presentation.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${slideRels}</Relationships>`),
    textFile('ppt/slideMasters/slideMaster1.xml', '<?xml version="1.0" encoding="UTF-8"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="1" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>'),
    textFile('ppt/slideMasters/_rels/slideMaster1.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>'),
    textFile('ppt/slideLayouts/slideLayout1.xml', '<?xml version="1.0" encoding="UTF-8"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'),
    textFile('ppt/slideLayouts/_rels/slideLayout1.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>'),
    textFile('ppt/theme/theme1.xml', '<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Jan"><a:themeElements><a:clrScheme name="Jan"><a:dk1><a:srgbClr val="1F2937"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="374151"/></a:dk2><a:lt2><a:srgbClr val="F9FAFB"/></a:lt2><a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="0D9488"/></a:accent2><a:accent3><a:srgbClr val="D97706"/></a:accent3><a:accent4><a:srgbClr val="7C3AED"/></a:accent4><a:accent5><a:srgbClr val="DB2777"/></a:accent5><a:accent6><a:srgbClr val="64748B"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Jan"><a:majorFont><a:latin typeface="Aptos Display"/></a:majorFont><a:minorFont><a:latin typeface="Aptos"/></a:minorFont></a:fontScheme><a:fmtScheme name="Jan"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>'),
  )
  sections.forEach((section, index) => {
    const lines = section.split('\n')
    const heading = lines.shift()?.replace(/^#{1,3}\s*/, '') || title
    const body = [heading, ...lines].filter(Boolean)
    const shape = (id: number, name: string, y: number, h: number, text: string, size: number, bold: boolean) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="550000" y="${y}"/><a:ext cx="11000000" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" anchor="t"/><a:lstStyle/><a:p><a:pPr algn="l"/><a:r><a:rPr lang="en-US" sz="${size}" b="${bold ? 1 : 0}"/><a:t>${xml(text)}</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`
    const titleShape = shape(2, 'Title', 320000, 850000, index === 0 ? title : heading, 2800, true)
    const bodyShapes = body.map((line, i) => shape(i + 3, 'Text ' + (i + 1), 1400000 + i * 450000, 420000, line.replace(/^[-*]\s*/, '- '), 1700, false)).join('')
    const slide = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${titleShape}${bodyShapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    files.push(textFile(`ppt/slides/slide${index + 1}.xml`, slide))
    files.push(textFile(`ppt/slides/_rels/slide${index + 1}.xml.rels`, '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>'))
  })
  return zip(files)
}

function pdf(title: string, content: string): string {
  const clean = (value: string) => {
    if (/[^\x09\x0A\x0D\x20-\x7E]/.test(value)) throw new Error('PDF currently supports Latin/English text only. Use DOCX for Bangla or other Unicode text; Unicode PDF font support is being added.')
    return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  }
  const lines = [title, '', ...content.replace(/\r/g, '').split('\n')].flatMap(line => {
    if (!line) return ['']
    const text = line.replace(/^#{1,3}\s*/, '').replace(/^[-*]\s*/, '- ')
    const chunks: string[] = []
    for (let i = 0; i < text.length; i += 88) chunks.push(text.slice(i, i + 88))
    return chunks
  })
  const pages: string[][] = []
  for (let i = 0; i < lines.length; i += 48) pages.push(lines.slice(i, i + 48))
  const objects: string[] = []
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  pages.forEach((page, i) => {
    const stream = ['BT', '/F1 10 Tf', '50 790 Td', ...page.map((line, index) => index === 0 ? `(${clean(line)}) Tj` : `0 -15 Td (${clean(line)}) Tj`), 'ET'].join('\n')
    const contentId = 5 + i * 2
    objects[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`
    objects[contentId] = `<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}\nendstream`
  })
  let output = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 1; i < objects.length; i++) { offsets[i] = new TextEncoder().encode(output).length; output += `${i} 0 obj\n${objects[i]}\nendobj\n` }
  const xref = new TextEncoder().encode(output).length
  output += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let i = 1; i < objects.length; i++) output += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
  output += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return base64(new TextEncoder().encode(output))
}

async function generateDocument(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = parseArgs(input)
  if (!args) {
    const message = 'Provide format (pdf, docx, xlsx, pptx) and non-empty content (maximum 500,000 characters).'
    return { error: message, content: [{ type: 'text', text: message }] }
  }
  try {
    const title = args.title?.trim() || 'Document created with Jan'
    const filename = safeName(args.filename?.trim() || title, args.format)
    let contentBase64: string
    switch (args.format) {
      case 'pdf': contentBase64 = pdf(title, args.content); break
      case 'docx': contentBase64 = docx(title, args.content); break
      case 'xlsx': contentBase64 = xlsx(title, args.content); break
      case 'pptx': contentBase64 = pptx(title, args.content); break
    }
    const path = await invoke<string>('write_generated_document', { filename, contentBase64 })
    return { error: '', content: [{ type: 'text', text: 'Created ' + filename + ' locally with Jan.\nSaved to: ' + path }] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('[Jan Document Generator] failed:', message)
    return { error: message, content: [{ type: 'text', text: 'Jan could not create the document: ' + message }] }
  }
}

export function registerDocumentGenerationTool(ctx: InternalExtensionContext): void {
  const tool: MCPTool = {
    name: 'generate_document_with_jan',
    description: 'Create a local PDF, DOCX, XLSX spreadsheet, or PPTX presentation inside Jan without Python or external apps. Use when the user asks to create or export a document. Provide full content; for XLSX provide comma-separated or tab-separated rows, and for PPTX separate slides with a line containing ---. DOCX/XLSX/PPTX support Unicode text; PDF currently supports Latin/English characters.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx'], description: 'Output format.' },
        title: { type: 'string', description: 'Document title.' },
        filename: { type: 'string', description: 'Optional output filename.' },
        content: { type: 'string', description: 'Full document body. Use Markdown headings and bullet lines for DOCX/PDF.' },
      },
      required: ['format', 'content'],
    },
    server: RAG_INTERNAL_SERVER,
  }
  ctx.subscriptions.add(ctx.internal.tools.register({
    name: 'generate_document_with_jan',
    definition: () => tool,
    call: (args) => generateDocument(ctx, args),
  }))
}
