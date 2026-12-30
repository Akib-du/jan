import { describe, expect, it } from 'vitest'
import { buildTypstDocument } from './pdf_renderer'

describe('Typst vector PDF source generation', () => {
  it('preserves Bengali text, headings, tables, and escapes Typst control characters', () => {
    const result = buildTypstDocument('বাংলা রিপোর্ট', [
      '# পরিচিতি',
      'বাংলা অক্ষর ও যুক্তাক্ষর পরীক্ষা: ক্ষ, জ্ঞ, শ্র। Literal #tag, $value and [brackets].',
      '',
      '| Parameter | Value |',
      '| --- | --- |',
      '| CRS | EPSG:32646 |',
    ].join('\n'))
    expect(result.source).toContain('বাংলা রিপোর্ট')
    expect(result.source).toContain('বাংলা অক্ষর ও যুক্তাক্ষর পরীক্ষা')
    expect(result.source).toContain('\\#tag')
    expect(result.source).toContain('\\$value')
    expect(result.source).toContain('\\[brackets\\]')
    expect(result.source).toContain('#heading(level: 1)')
    expect(result.source).toContain('#table(columns: 2')
    expect(result.images).toHaveLength(0)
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
