import { describe, expect, it } from 'vitest'
import { createDocumentBytes } from './document-generator'

function archiveText(bytes: Uint8Array): string {
  expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04])
  return new TextDecoder().decode(bytes)
}

describe('document generator', () => {
  it('creates a DOCX Open XML archive with the supplied title and content', () => {
    const text = archiveText(createDocumentBytes('docx', 'Field Report', 'A report body'))
    expect(text).toContain('word/document.xml')
    expect(text).toContain('Field Report')
    expect(text).toContain('A report body')
  })

  it('creates an XLSX workbook and puts markdown table cells into rows', () => {
    const text = archiveText(createDocumentBytes('xlsx', 'Survey', '| Site | Value |\n|---|---|\n| A | 12 |'))
    expect(text).toContain('xl/workbook.xml')
    expect(text).toContain('xl/worksheets/sheet1.xml')
    expect(text).toContain('Site')
    expect(text).toContain('12')
  })

  it('creates a PPTX presentation with slides and title text', () => {
    const text = archiveText(createDocumentBytes('pptx', 'Presentation', 'First point\nSecond point'))
    expect(text).toContain('ppt/presentation.xml')
    expect(text).toContain('ppt/slides/slide1.xml')
    expect(text).toContain('Presentation')
    expect(text).toContain('First point')
  })
})
