import { describe, expect, it } from 'vitest'
import { countDocumentWords } from './document_generation'

describe('document word-count validation', () => {
  it('counts English and Bengali body words while excluding headings, code blocks, and references', () => {
    const fence = String.fromCharCode(96).repeat(3)
    const content = [
      '# Table of Contents',
      '- Introduction',
      '- Methods',
      '# Title',
      'one two three',
      'বাংলা শব্দ পরীক্ষা ক্ষ জ্ঞ',
      fence + 'chart',
      '{"type":"bar","data":[{"label":"Rabi","value":42}]}',
      fence,
      '## References',
      'Akib 2026',
    ].join('\n')
    expect(countDocumentWords(content)).toBe(8)
  })

  it('treats hyphenated GIS labels as single words', () => {
    expect(countDocumentWords('Rabi Kharif-1 Kharif-2 NDVI')).toBe(4)
  })
})
