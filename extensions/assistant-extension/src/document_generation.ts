import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'
import { invoke } from '@tauri-apps/api/core'
import { Document, HeadingLevel, Packer, Paragraph } from 'docx'
import * as XLSX from 'xlsx'
import PptxGenJS from 'pptxgenjs'
import { PDFDocument, StandardFonts } from 'pdf-lib'

type Property = { type: 'string'; description?: string; enum?: string[] }
type Args = { format: 'pdf' | 'docx' | 'xlsx' | 'pptx'; title?: string; filename?: string; content: string }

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

function xmlSafe(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

async function createPdf(title: string, content: string): Promise<string> {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const lines = content.replace(/\r/g, '').split('\n')
  let page = pdf.addPage([595.28, 841.89])
  let y = 790
  page.drawText(title, { x: 48, y, size: 20, font: bold })
  y -= 34
  for (const raw of lines) {
    const line = raw.trimEnd()
    if (!line) { y -= 12; continue }
    const isHeading = line.startsWith('#')
    const text = line.replace(/^#{1,3}\s*/, '').replace(/^[-*]\s*/, '• ')
    const size = isHeading ? 14 : 10
    const activeFont = isHeading ? bold : font
    const chunks = text.match(/.{1,88}(?:\s|$)/g) ?? [text]
    for (const chunk of chunks) {
      if (y < 54) { page = pdf.addPage([595.28, 841.89]); y = 790 }
      page.drawText(chunk, { x: 48, y, size, font: activeFont, maxWidth: 500 })
      y -= isHeading ? 22 : 15
    }
  }
  return pdf.saveAsBase64({ dataUri: false })
}

async function createDocx(title: string, content: string): Promise<string> {
  const children = [new Paragraph({ text: title, heading: HeadingLevel.TITLE })]
  for (const line of content.replace(/\r/g, '').split('\n')) {
    if (!line.trim()) { children.push(new Paragraph({ text: '' })); continue }
    if (line.startsWith('### ')) children.push(new Paragraph({ text: line.slice(4), heading: HeadingLevel.HEADING_3 }))
    else if (line.startsWith('## ')) children.push(new Paragraph({ text: line.slice(3), heading: HeadingLevel.HEADING_2 }))
    else if (line.startsWith('# ')) children.push(new Paragraph({ text: line.slice(2), heading: HeadingLevel.HEADING_1 }))
    else if (/^[-*] /.test(line)) children.push(new Paragraph({ text: line.slice(2), bullet: { level: 0 } }))
    else children.push(new Paragraph({ text: line }))
  }
  const doc = new Document({ sections: [{ children }] })
  return Packer.toBase64String(doc)
}

function createXlsx(title: string, content: string): string {
  const rows = content.replace(/\r/g, '').split('\n').filter(Boolean).map(line => {
    const delimiter = line.includes('\t') ? '\t' : ','
    return line.split(delimiter).map(cell => {
      const value = cell.trim()
      return value !== '' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value
    })
  })
  const workbook = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet(rows.length ? rows : [[title]])
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1')
  return XLSX.write(workbook, { type: 'base64', bookType: 'xlsx', compression: true })
}

async function createPptx(title: string, content: string): Promise<string> {
  const pptx = new PptxGenJS()
  pptx.layout = 'LAYOUT_WIDE'
  pptx.author = 'Jan'
  pptx.subject = title
  const sections = content.split(/\n\s*---\s*\n/)
  for (let index = 0; index < sections.length; index++) {
    const slide = pptx.addSlide()
    const lines = sections[index].split('\n')
    const heading = lines.shift()?.replace(/^#{1,3}\s*/, '') || title
    slide.addText(index === 0 ? title : heading, { x: 0.55, y: 0.35, w: 12.2, h: 0.7, fontFace: 'Aptos Display', fontSize: 26, bold: true, color: '1F2937' })
    const body = (index === 0 ? [heading, ...lines] : lines).join('\n').trim()
    slide.addText(body, { x: 0.7, y: 1.35, w: 11.9, h: 5.4, fontFace: 'Aptos', fontSize: 17, breakLine: false, valign: 'top', color: '374151', margin: 0.08, fit: 'shrink' })
  }
  return await pptx.write({ outputType: 'base64' }) as string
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
      case 'pdf': contentBase64 = await createPdf(title, args.content); break
      case 'docx': contentBase64 = await createDocx(title, args.content); break
      case 'xlsx': contentBase64 = createXlsx(title, args.content); break
      case 'pptx': contentBase64 = await createPptx(title, args.content); break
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
    description: 'Create a real local PDF, DOCX, XLSX spreadsheet, or PPTX presentation inside Jan. Use when the user asks to generate, create, export, or prepare a document, report, spreadsheet, or presentation. Supply complete document content; for XLSX provide comma-separated or tab-separated rows, and for PPTX separate slides with a line containing ---.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx'], description: 'Output format.' },
        title: { type: 'string', description: 'Document title.' },
        filename: { type: 'string', description: 'Optional output filename without needing an extension.' },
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
