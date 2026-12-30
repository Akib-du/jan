import { describe, expect, it } from 'vitest'
import { buildTypstDocument } from './pdf_renderer'

describe('Typst vector PDF source generation', () => {
  it('generates English vector-PDF source with headings, tables, and escaped Typst control characters', () => {
    const result = buildTypstDocument('Academic report', [
      '# Introduction',
      'English text remains selectable. Literal #tag, $value and [brackets].',
      '',
      '| Parameter | Value |',
      '| --- | --- |',
      '| CRS | EPSG:32646 |',
    ].join('\n'))
    expect(result.source).toContain('Academic report')
    expect(result.source).toContain('English text remains selectable.')
    expect(result.source).toContain('\\#tag')
    expect(result.source).toContain('\\$value')
    expect(result.source).toContain('\\[brackets\\]')
    expect(result.source).toContain('#heading(level: 1)')
    expect(result.source).toContain('#table(columns: 2')
    expect(result.source).toContain('font: "Arial"')
    expect(result.source).toContain('lang: "en"')
    expect(result.images).toHaveLength(0)
  })

  it('rejects Bengali PDF text while the complex-script patch is disabled', () => {
    expect(() => buildTypstDocument('বাংলা রিপোর্ট', 'English body')).toThrow(/English-only/)
    expect(() => buildTypstDocument('English report', 'বাংলা অক্ষর')).toThrow(/Use DOCX/)
  })

  it('keeps charts and flow diagrams as SVG assets and preserves supplied figures', () => {
    const fence = String.fromCharCode(96).repeat(3)
    const png = 'data:image/png;base64,aGVsbG8='
    const result = buildTypstDocument('GIS workflow', [
      fence + 'chart',
      '{"type":"bar","title":"Seasonal NDVI","data":[{"label":"Rabi","value":42},{"label":"Kharif","value":68}]}',
      fence,
      '',
      fence + 'flow',
      'Data collection -> Preprocessing -> GIS analysis -> Validation',
      fence,
      '',
      '![Study area](' + png + ')',
    ].join('\n'))
    expect(result.images).toHaveLength(3)
    expect(result.images[0].name).toMatch(/^chart_1\.svg$/)
    expect(atob(result.images[0].dataBase64)).toContain('<svg')
    expect(result.images[1].name).toMatch(/^flow_2\.svg$/)
    expect(atob(result.images[1].dataBase64)).toContain('<rect')
    expect(result.images[2].name).toMatch(/^figure_3\.png$/)
    expect(result.source).toContain('#image("assets/chart_1.svg"')
    expect(result.source).toContain('#image("assets/flow_2.svg"')
    expect(result.source).toContain('#image("assets/figure_3.png"')
  })
})
