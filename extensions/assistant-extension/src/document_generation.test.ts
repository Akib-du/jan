import { describe, expect, it } from 'vitest'
import { countDocumentWords, documentWordCountNotice } from './document_generation'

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

describe('short document generation', () => {
  it('allows content under 200 words even when a word-count target is supplied', () => {
    const content = 'A short PDF is still a valid document.'
    expect(countDocumentWords(content)).toBe(8)
    const notice = documentWordCountNotice(content, 200)
    expect(notice).toContain('The file was generated anyway')
    expect(notice).toContain('There is no minimum word count')
  })

  it('does not add a word-count notice when no target was requested', () => {
    expect(documentWordCountNotice('One short sentence.')).toBeUndefined()
  })
})
