import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'
import { renderAcademicPdf } from './pdf_renderer'

type Args = { format: 'pdf' | 'docx' | 'xlsx' | 'pptx'; title?: string; filename?: string; content: string; target_word_count?: number }
type ZipFile = { name: string; data: Uint8Array }
type JsonObject = Record<string, unknown>

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function parseArgs(value: unknown): Args | undefined {
  const v = object(value)
  if (!v || typeof v.content !== 'string' || !v.content.trim() || v.content.length > 8_000_000) return
  if (!['pdf', 'docx', 'xlsx', 'pptx'].includes(String(v.format))) return
  if (v.target_word_count !== undefined &&
      (typeof v.target_word_count !== 'number' || !Number.isInteger(v.target_word_count) ||
       v.target_word_count < 1 || v.target_word_count > 100000)) return
  return {
    format: v.format as Args['format'],
    title: typeof v.title === 'string' ? v.title.slice(0, 180) : undefined,
    filename: typeof v.filename === 'string' ? v.filename.slice(0, 140) : undefined,
    content: v.content,
    target_word_count: typeof v.target_word_count === 'number' ? v.target_word_count : undefined,
  }
}

export function countDocumentWords(content: string): number {
  const lines = content.split('\n')
  const withoutContents: string[] = []
  let skippingContents = false
  for (const line of lines) {
    if (/^#{1,6}\s*(?:table of contents|contents)\s*$/i.test(line.trim())) {
      skippingContents = true
      continue
    }
    if (skippingContents && /^#{1,6}\s+/.test(line.trim())) skippingContents = false
    if (!skippingContents) withoutContents.push(line)
  }
  const fence = String.fromCharCode(96).repeat(3)
  const body = withoutContents.join('\n')
    .replace(new RegExp(fence + '[\\s\\S]*?' + fence, 'g'), ' ')
    .replace(/^#{1,6}\s*(?:references|bibliography)\s*$[\s\S]*/gim, ' ')
    .replace(/^#{1,6}\s+.*$/gm, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
  return body.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’.-][\p{L}\p{M}\p{N}]+)*/gu)?.length ?? 0
}

function safeName(value: string, ext: string): string {
  const base = value.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 100) || 'document'
  return base + '.' + ext
}

function cleanInlineMarkup(value: string): string {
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
  const paragraphs = [
    `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Aptos Display" w:hAnsi="Aptos Display" w:eastAsia="Nirmala UI" w:cs="Nirmala UI" w:hint="cs"/><w:b/><w:color w:val="17324D"/><w:sz w:val="36"/></w:rPr><w:t xml:space="preserve">${xml(title)}</w:t></w:r></w:p>`,
    '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="20" w:space="8" w:color="0F8B8D"/></w:pBdr><w:spacing w:after="260"/></w:pPr></w:p>',
  ]
  for (const line of content.replace(/\r/g, '').split('\n')) {
    if (!line.trim()) { paragraphs.push('<w:p><w:pPr><w:spacing w:after="100"/></w:pPr></w:p>'); continue }
    const heading = /^\s*(#{1,3})\s+/.exec(line)
    const bullet = /^\s*[-*+]\s+/.exec(line)
    const numbered = /^\s*(\d+)[.)]\s+/.exec(line)
    const indent = (line.match(/^\s*/) ?? [''])[0].replace(/\t/g, '  ').length
    const depth = Math.min(4, Math.floor(indent / 2))
    const value = cleanInlineMarkup(line
      .replace(/^\s*#{1,3}\s+/, '')
      .replace(/^\s*[-*+]\s+/, '')
      .replace(/^\s*\d+[.)]\s+/, ''))
    const style = heading ? `<w:pPr><w:pStyle w:val="Heading${heading[1].length}"/></w:pPr>`
      : bullet || numbered ? `<w:pPr><w:pStyle w:val="ListParagraph"/><w:ind w:left="${360 + depth * 360}" w:hanging="180"/></w:pPr>`
      : '<w:pPr><w:spacing w:after="150" w:line="340" w:lineRule="auto"/></w:pPr>'
    const prefix = bullet ? '•  ' : numbered ? numbered[1] + '.  ' : ''
    paragraphs.push(`<w:p>${style}<w:r><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Nirmala UI" w:cs="Nirmala UI"/><w:lang w:val="en-US" w:eastAsia="bn-BD" w:bidi="bn-BD"/><w:rtl w:val="0"/></w:rPr><w:t xml:space="preserve">${xml(prefix + value)}</w:t></w:r></w:p>`)
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1200" w:right="1320" w:bottom="1200" w:left="1320"/></w:sectPr></w:body></w:document>`
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Nirmala UI" w:cs="Nirmala UI"/><w:lang w:val="en-US" w:eastAsia="bn-BD" w:bidi="bn-BD"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="340" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:rFonts w:ascii="Aptos Display" w:hAnsi="Aptos Display" w:eastAsia="Nirmala UI" w:cs="Nirmala UI"/><w:b/><w:color w:val="17324D"/><w:sz w:val="36"/></w:rPr><w:pPr><w:spacing w:after="260"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:keepNext/><w:pPr><w:spacing w:before="320" w:after="140"/><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="5" w:color="DCE7EC"/></w:pBdr></w:pPr><w:rPr><w:rFonts w:ascii="Aptos Display" w:hAnsi="Aptos Display" w:eastAsia="Nirmala UI" w:cs="Nirmala UI"/><w:b/><w:color w:val="0F6B70"/><w:sz w:val="30"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:keepNext/><w:pPr><w:spacing w:before="240" w:after="100"/></w:pPr><w:rPr><w:rFonts w:ascii="Aptos Display" w:hAnsi="Aptos Display" w:eastAsia="Nirmala UI" w:cs="Nirmala UI"/><w:b/><w:color w:val="245B78"/><w:sz w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:keepNext/><w:pPr><w:spacing w:before="180" w:after="80"/></w:pPr><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Nirmala UI" w:cs="Nirmala UI"/><w:b/><w:color w:val="36566A"/><w:sz w:val="23"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="360" w:hanging="180"/><w:spacing w:after="90"/></w:pPr></w:style></w:styles>`
  return zip([
    textFile('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'),
    textFile('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    textFile('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'),
    textFile('word/styles.xml', styles),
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
  const sourceSections = content.split(/\n\s*---\s*\n/)
  // PowerPoint slides have a finite text area. Split long sections into
  // continuation slides instead of silently dropping everything after line 9.
  const sections = sourceSections.flatMap(section => {
    const lines = section.split('\n').map(line => line.trim()).filter(Boolean)
    if (!lines.length) return []
    const headingLine = lines.find(line => /^#{1,3}\s+/.test(line))
    const heading = cleanInlineMarkup((headingLine || lines[0]).replace(/^#{1,3}\s*/, ''))
    const wrapLine = (line: string): string[] => {
      const words = line.split(/\s+/).filter(Boolean)
      const wrapped: string[] = []
      let current = ''
      for (const word of words) {
        if (word.length > 100) {
          if (current) wrapped.push(current)
          current = ''
          for (let offset = 0; offset < word.length; offset += 100) {
            const piece = word.slice(offset, offset + 100)
            if (piece.length === 100) wrapped.push(piece)
            else current = piece
          }
        } else if (!current) current = word
        else if (current.length + word.length + 1 <= 100) current += ' ' + word
        else { wrapped.push(current); current = word }
      }
      if (current) wrapped.push(current)
      return wrapped.length ? wrapped : ['']
    }
    const bodyLines = (headingLine ? lines.filter(line => line !== headingLine) : lines.slice(1))
      .flatMap(wrapLine)
    const chunks: string[][] = []
    for (let offset = 0; offset < bodyLines.length; offset += 9) {
      chunks.push(bodyLines.slice(offset, offset + 9))
    }
    if (!chunks.length) chunks.push([])
    return chunks.map((chunk, index) =>
      '# ' + heading + (index > 0 ? ' (continued)' : '') + '\n' + chunk.join('\n')
    )
  })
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
    textFile('ppt/theme/theme1.xml', '<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Academic"><a:themeElements><a:clrScheme name="Academic"><a:dk1><a:srgbClr val="1F2937"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="374151"/></a:dk2><a:lt2><a:srgbClr val="F9FAFB"/></a:lt2><a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="0D9488"/></a:accent2><a:accent3><a:srgbClr val="D97706"/></a:accent3><a:accent4><a:srgbClr val="7C3AED"/></a:accent4><a:accent5><a:srgbClr val="DB2777"/></a:accent5><a:accent6><a:srgbClr val="64748B"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Academic"><a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface="Nirmala UI"/><a:cs typeface="Nirmala UI"/></a:majorFont><a:minorFont><a:latin typeface="Aptos"/><a:ea typeface="Nirmala UI"/><a:cs typeface="Nirmala UI"/></a:minorFont></a:fontScheme><a:fmtScheme name="Academic"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:lumMod val="95000"/><a:lumOff val="5000"/></a:schemeClr></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:lumMod val="90000"/><a:lumOff val="10000"/></a:schemeClr></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:lumMod val="95000"/><a:lumOff val="5000"/></a:schemeClr></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:lumMod val="90000"/><a:lumOff val="10000"/></a:schemeClr></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>'),
  )
  sections.forEach((section, index) => {
    const lines = section.split('\n').map(line => line.trim()).filter(Boolean)
    const headingLine = lines.find(line => /^#{1,3}\s+/.test(line))
    const heading = cleanInlineMarkup((headingLine || lines.shift() || title).replace(/^#{1,3}\s*/, ''))
    const body = lines.filter(line => line !== headingLine).map(line => {
      const isHeading = /^#{2,3}\s+/.test(line)
      const isEmphasis = /^\*\*.+\*\*$/.test(line)
      const isBullet = /^[-*+]\s+/.test(line)
      const isNumber = /^\d+[.)]\s+/.test(line)
      const text = cleanInlineMarkup(line.replace(/^#{1,3}\s+/, '').replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, ''))
      return { text: (isBullet ? '•  ' : isNumber ? '—  ' : '') + text, kind: isHeading || isEmphasis ? 'heading' : isBullet || isNumber ? 'bullet' : 'body' }
    })
    const shape = (id: number, name: string, y: number, h: number, text: string, size: number, color: string, bold: boolean) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="650000" y="${y}"/><a:ext cx="10900000" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" anchor="t" lIns="0" rIns="0" tIns="0" bIns="0"/><a:lstStyle/><a:p><a:pPr algn="l" marL="0" indent="0"/><a:r><a:rPr lang="en-US" sz="${size}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Aptos"/><a:ea typeface="Nirmala UI"/><a:cs typeface="Nirmala UI"/></a:rPr><a:t xml:space="preserve">${xml(text)}</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`
    const titleShape = shape(2, 'Slide title', 360000, 820000, index === 0 ? title : heading, 3000, '17324D', true)
    const bodyShapes = body.map((item, i) => {
      const isHeading = item.kind === 'heading'
      const y = 1500000 + i * 510000
      return shape(i + 3, isHeading ? 'Section heading ' + i : 'Content ' + i, y, 430000, item.text, isHeading ? 1900 : 1650, isHeading ? '0F7778' : '344454', isHeading)
    }).join('')
    const accent = `<p:sp><p:nvSpPr><p:cNvPr id="20" name="Accent rule"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="650000" y="1260000"/><a:ext cx="10900000" cy="18000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="0D9488"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
    const footer = shape(21, 'Footer', 6500000, 250000, 'SLIDE  ' + String(index + 1).padStart(2, '0'), 900, '718096', false)
    const slide = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${titleShape}${accent}${bodyShapes}${footer}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    files.push(textFile(`ppt/slides/slide${index + 1}.xml`, slide))
    files.push(textFile(`ppt/slides/_rels/slide${index + 1}.xml.rels`, '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>'))
  })
  return zip(files)
}

async function pdf(ctx: InternalExtensionContext, title: string, content: string): Promise<string> {
  return base64(await renderAcademicPdf(ctx, title, content))
}

async function generateDocument(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = parseArgs(input)
  if (!args) {
    const message = 'Provide format (pdf, docx, xlsx, pptx) and non-empty content (maximum 8 MB including embedded image data).'
    return { error: message, content: [{ type: 'text', text: message }] }
  }
  try {
    if (args.target_word_count !== undefined) {
      const actual = countDocumentWords(args.content)
      const minimum = Math.ceil(args.target_word_count * 0.95)
      const maximum = Math.floor(args.target_word_count * 1.05)
      if (actual < minimum || actual > maximum) {
        const message = 'Document body contains ' + actual + ' words; requested ' +
          args.target_word_count + ' (acceptable range ' + minimum + '–' + maximum +
          '). Expand or revise the content before generating the file.'
        return { error: message, content: [{ type: 'text', text: message }] }
      }
    }
    const title = args.title?.trim() || 'Untitled document'
    const filename = safeName(args.filename?.trim() || title, args.format)
    let contentBase64: string
    switch (args.format) {
      case 'pdf': {
        const engine = await ctx.internal.nativeCommands.invoke<JsonObject>('typst_engine_status')
        if (engine.available !== true) {
          throw new Error('The Typsastra Enhanced Unicode PDF engine is not installed. Check get_jan_pdf_engine_status, explain that the optional approximately 23 MB Windows x64 Apache-2.0 experimental third-party package is based on Typst 0.15.1 and is not an official Typst binary, and ask permission before calling download_jan_pdf_engine.')
        }
        contentBase64 = await pdf(ctx, title, args.content)
        break
      }
      case 'docx': contentBase64 = docx(title, args.content); break
      case 'xlsx': contentBase64 = xlsx(title, args.content); break
      case 'pptx': contentBase64 = pptx(title, args.content); break
    }
    const path = await ctx.internal.nativeCommands.invoke<string>('write_generated_document', { filename, contentBase64 })
    return { error: '', content: [{ type: 'text', text: 'Created ' + filename + ' locally with Jan.\nSaved to: ' + path + (args.format === 'pdf' ? '\nPDF uses vector text and graphics; text is selectable and searchable.' : '') }] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('[Jan Document Generator] failed:', message)
    return { error: message, content: [{ type: 'text', text: 'Jan could not create the document: ' + message }] }
  }
}

async function typstEngineStatus(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('typst_engine_status')
    return { error: '', content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: message, content: [{ type: 'text', text: message }] }
  }
}

async function downloadTypstEngine(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('download_typst_engine')
    return { error: '', content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('[Jan Typst PDF Engine] installation failed:', message)
    return { error: message, content: [{ type: 'text', text: message }] }
  }
}

export function registerDocumentGenerationTool(ctx: InternalExtensionContext): void {
  const pdfStatusTool: MCPTool = {
    name: 'get_jan_pdf_engine_status',
    description: 'Check whether Jan’s optional Typsastra Enhanced Unicode PDF engine is installed. It is an experimental Apache-2.0 licensed package based on Typst 0.15.1 and targets exact logical Unicode extraction for complex scripts while preserving vector PDF text.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    server: RAG_INTERNAL_SERVER,
  }
  ctx.subscriptions.add(ctx.internal.tools.register({
    name: 'get_jan_pdf_engine_status',
    definition: () => pdfStatusTool,
    call: () => typstEngineStatus(ctx),
  }))

  const pdfInstallTool: MCPTool = {
    name: 'download_jan_pdf_engine',
    description: 'Download the pinned Typsastra Enhanced Unicode Windows x64 package (about 23 MB), verify its SHA-256 digest, preserve its Apache-2.0 license and source metadata, and install it into Jan’s own application data folder. This is an experimental third-party build based on Typst 0.15.1, not an official Typst binary; call only after the user explicitly approves.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    server: RAG_INTERNAL_SERVER,
  }
  ctx.subscriptions.add(ctx.internal.tools.register({
    name: 'download_jan_pdf_engine',
    definition: () => pdfInstallTool,
    call: () => downloadTypstEngine(ctx),
  }))

  const tool: MCPTool = {
    name: 'generate_document_with_jan',
    description: 'Create publication-quality, modern, minimalist academic PDF, DOCX, XLSX, or PPTX files locally in Jan. Preserve the full supplied document body: never summarize, shorten, omit sections, or replace detailed paragraphs with brief summaries. If the user specifies an exact word count, pass target_word_count with that number; the tool checks substantive body words (excluding headings and references) and rejects content outside ±5% so it must be expanded or revised before writing. Retain explanations, evidence, examples, methods, results, limitations, tables, and references supplied in the body. The document tool formats the supplied content and must not silently truncate it. For PDF, use Markdown headings, paragraphs, lists, and pipe tables; the native Typst engine creates a vector-first, paginated PDF with selectable/searchable text and vector tables, charts, and flow diagrams. Bengali and mixed Bengali-English use the Typsastra Enhanced Unicode PDF engine (based on Typst 0.15.1) with Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback; preserve Bengali Unicode exactly and keep the authored logical text selectable/searchable. Before the first PDF generation, check get_jan_pdf_engine_status. If the Typsastra engine is missing, explain that its optional approximately 23 MB Windows x64 package (Apache-2.0 licensed experimental third-party build, not an official Typst binary) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine. For actual charts, include a fenced chart block with JSON such as ```chart\n{\"type\":\"bar\",\"title\":\"Seasonal change\",\"data\":[{\"label\":\"Rabi\",\"value\":42},{\"label\":\"Kharif-1\",\"value\":68}]}\n```. Supported chart types are bar, line, pie, and scatter. For a methodology diagram or flowchart, use a fenced flow block with a linear chain, for example ```flow\nStudy area -> Data collection -> GIS analysis -> Validation -> Output\n```. To embed an actual map, scientific figure, or illustration, include it as a Markdown image with an inline data URI: ![Map caption](data:image/png;base64,...); use PNG, JPEG, or SVG data URIs and keep the total content below 8 MB. Do not invent spatial data or pretend a map is real: request or use a supplied map image. Avoid repetitive square cards, heavy boxes, ornamental borders, cramped layouts, and excessive color blocks. For DOCX, explicitly set Nirmala UI for complex-script/east-Asian font slots with bn-BD language metadata. For XLSX provide tab-separated rows with a header; for PPTX separate slides with ---.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx'], description: 'Output format.' },
        title: { type: 'string', description: 'Document title.' },
        filename: { type: 'string', description: 'Optional output filename.' },
        content: { type: 'string', description: 'Full, unabridged document body (up to 8 MB, including inline image data); preserve every supplied section and paragraph without summarising or shortening. Use Markdown headings and lists; pipe-delimited Markdown tables; fenced ```chart JSON blocks for bar/line/pie/scatter charts; fenced ```flow blocks for methodology diagrams; and Markdown images with data:image/png, data:image/jpeg, or data:image/svg+xml base64 data URIs for maps, figures, and illustrations. Preserve Bengali Unicode exactly. Cite map/figure sources in captions when supplied.' },
        target_word_count: { type: 'integer', minimum: 1, maximum: 100000, description: 'Optional exact/approximate target body word count requested by the user. When supplied, generated body must be within ±5%; headings and reference lists are excluded from the count.' },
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
