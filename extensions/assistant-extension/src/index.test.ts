import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ServiceKeys,
  createServiceRegistry,
  type Assistant,
  type AssistantService,
  type InternalExtensionContext,
} from '@janhq/core'
import { activate } from './index'

// In-memory filesystem behind ctx.internal.fs. Keys are the virtual paths the
// extension builds.
const ROOT = 'file://assistants'
const VERSION_FILE = `${ROOT}/.migration_version`

let files: Map<string, string>
let dirs: Set<string>

function memoryFs() {
  return {
    existsSync: vi.fn(async (p: string) => dirs.has(p) || files.has(p)),
    mkdir: vi.fn(async (p: string) => void dirs.add(p)),
    writeFileSync: vi.fn(async (p: string, data: string) => {
      files.set(p, data)
    }),
    readFileSync: vi.fn(async (p: string) => {
      const data = files.get(p)
      if (data === undefined) throw new Error(`ENOENT: ${p}`)
      return data
    }),
    rm: vi.fn(async (p: string) => void files.delete(p)),
    readdirSync: vi.fn(async (p: string) => {
      const prefix = `${p}/`
      const names = new Set<string>()
      for (const key of [...files.keys(), ...dirs]) {
        if (key.startsWith(prefix))
          names.add(key.slice(prefix.length).split('/')[0])
      }
      return [...names]
    }),
  }
}

type Disposable = { dispose(): void }

// The parts of DisposableStore activate uses.
function subscriptions() {
  const items: Disposable[] = []
  return {
    add: <T extends Disposable>(d: T) => (items.push(d), d),
    dispose: () => items.splice(0).forEach((d) => d.dispose()),
  }
}

function fakeContext() {
  const fs = memoryFs()
  const services = createServiceRegistry()
  const ctx = {
    extension: { id: 'jan.assistant', version: '1.0.2', displayName: 'A' },
    subscriptions: subscriptions(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    internal: {
      services,
      fs,
      tools: { register: vi.fn(() => ({ dispose: vi.fn() })) },
      loopbackFetch: vi.fn(),
    },
    commands: { registerCommand: vi.fn(() => ({ dispose: vi.fn() })) },
  } as unknown as InternalExtensionContext
  return { ctx, fs, services }
}

async function activated() {
  const fake = fakeContext()
  await activate(fake.ctx)
  const service = fake.services.get(ServiceKeys.Assistants) as AssistantService
  return { ...fake, service }
}

function seedAssistant(id: string, data: Record<string, unknown>) {
  dirs.add(ROOT)
  dirs.add(`${ROOT}/${id}`)
  files.set(`${ROOT}/${id}/assistant.json`, JSON.stringify(data))
}

function readAssistant(id: string): Record<string, unknown> {
  return JSON.parse(files.get(`${ROOT}/${id}/assistant.json`) as string)
}

const assistant = (fields: Partial<Assistant>) => fields as Assistant

const DEFAULT_PARAMETERS = {
  temperature: 0.7,
  top_k: 20,
  top_p: 0.8,
  repeat_penalty: 1.12,
}

const IDENTITY_LINE =
  'You are Jan, a helpful AI assistant who assists users with their requests. Jan is trained by Menlo Research (https://www.menlo.ai).'

// The seeded default, read back from a fresh activation.
async function defaultAssistant(): Promise<Assistant> {
  const saved = { files, dirs }
  files = new Map()
  dirs = new Set()
  const { service } = await activated()
  const [seeded] = await service.getAssistants()
  ;({ files, dirs } = saved)
  return seeded
}

beforeEach(() => {
  files = new Map()
  dirs = new Set()
})

describe('activate', () => {
  it('provides the Assistants service until its subscriptions are disposed', async () => {
    const { ctx, services, service } = await activated()
    expect(service).toBeDefined()
    ctx.subscriptions.dispose()
    expect(services.get(ServiceKeys.Assistants)).toBeUndefined()
  })

  it('creates the assistants dir when missing', async () => {
    const { fs } = await activated()
    expect(fs.mkdir).toHaveBeenCalledWith(ROOT)
    expect(dirs.has(ROOT)).toBe(true)
  })

  it('records the current migration version', async () => {
    await activated()
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('seeds the default assistant with parameters when none are persisted', async () => {
    await activated()
    const seeded = readAssistant('jan')
    expect(seeded.name).toBe('Jan')
    expect(seeded.avatar).toBe('\u{1F44B}')
    expect(seeded.parameters).toEqual(DEFAULT_PARAMETERS)
    expect(seeded.instructions).toContain('generate_image_with_jan')
    expect(seeded.instructions).toContain('generate_document_with_jan')
    expect(seeded.instructions).toContain('GIS PROCESSING ROUTING:')
    expect(seeded.instructions).toContain('RASTER THEMATIC MAPS:')
    expect(seeded.instructions).toContain('run_jan_python_gis')
    expect(seeded.instructions).not.toContain('run_jan_gis_tool')
    expect(seeded.instructions).toContain('DOCUMENT CONTENT COMPLETENESS:')
  })

  it('registers Jan-native image generation and model-management tools', async () => {
    const { ctx } = await activated()
    expect(ctx.internal.tools.register).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'generate_image_with_jan',
        definition: expect.any(Function),
        call: expect.any(Function),
      })
    )
    expect(ctx.internal.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'list_jan_image_models' }))
    expect(ctx.internal.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'download_jan_image_model' }))
    expect(ctx.internal.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'get_jan_image_engine_status' }))
    expect(ctx.internal.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'generate_document_with_jan', definition: expect.any(Function), call: expect.any(Function) }))
    expect(ctx.internal.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'run_jan_python_gis', definition: expect.any(Function), call: expect.any(Function) }))
    expect(ctx.internal.tools.register).toHaveBeenCalledTimes(8)
  })

  it('does not overwrite an existing persisted assistant', async () => {
    seedAssistant('jan', { id: 'jan', name: 'Custom', instructions: 'mine' })
    await activated()
    expect(readAssistant('jan').name).toBe('Custom')
  })
})

describe('getAssistants', () => {
  it('falls back to the default assistant when none are persisted', async () => {
    const { service } = await activated()
    files.delete(`${ROOT}/jan/assistant.json`)
    const result = await service.getAssistants()
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('jan')
    expect(result[0].name).toBe('Jan')
  })

  it('reads and parses stored assistants', async () => {
    seedAssistant('alpha', { id: 'alpha', name: 'Alpha' })
    seedAssistant('beta', { id: 'beta', name: 'Beta' })
    const { service } = await activated()
    const result = await service.getAssistants()
    expect(result.map((a) => a.id).sort()).toEqual(['alpha', 'beta'])
  })

  it('skips directories without an assistant.json', async () => {
    seedAssistant('alpha', { id: 'alpha', name: 'Alpha' })
    dirs.add(`${ROOT}/orphan`)
    const { service } = await activated()
    const result = await service.getAssistants()
    expect(result.map((a) => a.id)).toEqual(['alpha'])
  })

  it('skips assistants whose json fails to parse and keeps the valid ones', async () => {
    seedAssistant('alpha', { id: 'alpha', name: 'Alpha' })
    dirs.add(`${ROOT}/broken`)
    files.set(`${ROOT}/broken/assistant.json`, '{not valid json')
    const { service, ctx } = await activated()
    const result = await service.getAssistants()
    expect(result.map((a) => a.id)).toEqual(['alpha'])
    expect(ctx.log.error).toHaveBeenCalled()
  })
})

describe('createAssistant', () => {
  it('creates the assistant folder and writes pretty-printed assistant.json', async () => {
    const { service } = await activated()
    await service.createAssistant(assistant({ id: 'new', name: 'New' }))
    expect(dirs.has(`${ROOT}/new`)).toBe(true)
    expect(readAssistant('new')).toMatchObject({ id: 'new', name: 'New' })
    expect(files.get(`${ROOT}/new/assistant.json`)).toContain('\n  ')
  })

  it('does not recreate an existing folder but still writes the file', async () => {
    const { service, fs } = await activated()
    dirs.add(`${ROOT}/existing`)
    fs.mkdir.mockClear()
    await service.createAssistant(assistant({ id: 'existing', name: 'X' }))
    expect(fs.mkdir).not.toHaveBeenCalled()
    expect(readAssistant('existing')).toMatchObject({ id: 'existing' })
  })
})

describe('deleteAssistant', () => {
  it('removes assistant.json when it exists', async () => {
    seedAssistant('gone', { id: 'gone' })
    const { service } = await activated()
    await service.deleteAssistant(assistant({ id: 'gone' }))
    expect(files.has(`${ROOT}/gone/assistant.json`)).toBe(false)
  })

  it('is a no-op when the assistant does not exist', async () => {
    const { service, fs } = await activated()
    await service.deleteAssistant(assistant({ id: 'missing' }))
    expect(fs.rm).not.toHaveBeenCalled()
  })
})

describe('migrations', () => {
  it('v1 -> v3 carry the legacy instruction prefix through to the plain default', async () => {
    seedAssistant('a', {
      id: 'a',
      instructions: 'You are a helpful AI assistant. Be concise.',
    })
    const { instructions } = await defaultAssistant()
    await activated()
    const migrated = readAssistant('a')
    expect(migrated.instructions).toContain('generate_image_with_jan')
    expect(migrated.instructions).toContain('DOCUMENT GENERATION ROUTING:')
    expect(migrated.parameters).toEqual(DEFAULT_PARAMETERS)
  })

  it('v2 adds default parameters; v3 then strips the identity preamble it added', async () => {
    seedAssistant('b', {
      id: 'b',
      instructions: 'You are Jan, a helpful AI assistant. old body',
    })
    const { instructions } = await defaultAssistant()
    await activated()
    const migrated = readAssistant('b')
    const stockInstructionPrefix = instructions.split('\n\nIMAGE GENERATION ROUTING:')[0]
    expect(migrated.instructions.startsWith(stockInstructionPrefix)).toBe(true)
    expect(migrated.instructions).toContain('generate_image_with_jan')
    expect(migrated.instructions).toContain('DOCUMENT GENERATION ROUTING:')
    expect(migrated.instructions).not.toContain('Menlo Research')
    expect(migrated.parameters).toEqual(DEFAULT_PARAMETERS)
  })

  it('v3 strips the identity preamble when instructions match the verbatim v2 default', async () => {
    const { instructions } = await defaultAssistant()
    const legacyInstructions = instructions.split(
      '\n\nIMAGE GENERATION ROUTING:'
    )[0]
    seedAssistant('c', {
      id: 'c',
      instructions: `${IDENTITY_LINE}\n\n${legacyInstructions}`,
    })
    await activated()
    expect(readAssistant('c').instructions).toContain('generate_image_with_jan')
    expect(readAssistant('c').instructions).toContain('DOCUMENT GENERATION ROUTING:')
  })

  it('leaves user-customized instructions untouched across all migrations', async () => {
    const custom = 'My totally custom system prompt.'
    seedAssistant('d', { id: 'd', instructions: custom })
    await activated()
    expect(readAssistant('d').instructions).toBe(custom)
  })

  it('migrates the exact previous stock ComfyUI prompt to Jan native image generation', async () => {
    const defaults = await defaultAssistant()
    const stockInstructions = defaults.instructions.split('\n\nIMAGE GENERATION ROUTING:')[0]
    const oldInstructions = stockInstructions + '\n\n' + [
      'IMAGE GENERATION ROUTING:',
      'When the user asks you to create, draw, paint, render, illustrate, or generate an image, call the generate_image_with_comfyui tool. Treat this as a handoff to the configured ComfyUI image model. Do not claim an image was created unless the tool returns successfully. For ordinary questions about images, answer normally without calling the tool.',
    ].join('\n')
    seedAssistant('legacy', { id: 'legacy', instructions: oldInstructions })
    await activated()
    expect(readAssistant('legacy').instructions).toContain('generate_image_with_jan')
    expect(readAssistant('legacy').instructions).not.toContain('generate_image_with_comfyui')
  })

  it('upgrades stock image routing to mandatory local-only tool calls', async () => {
    const defaults = await defaultAssistant()
    seedAssistant('image-routing', { id: 'image-routing', instructions: defaults.instructions })
    await activated()
    const migrated = readAssistant('image-routing').instructions
    expect(migrated).toContain('HARD RULE — IMAGE CREATION:')
    expect(migrated).toContain('MUST call generate_image_with_jan')
    expect(migrated).toContain('Do NOT use web search')
    expect(migrated).toContain('DOCUMENT GENERATION ROUTING:')
  })

  it('upgrades saved version-8 prompts to English-only vector PDF output', async () => {
    const defaults = await defaultAssistant()
    const legacyText = 'For Bengali or other complex-script content, choose DOCX so the Bengali-capable Nirmala UI font fallback can render it; do not send Bengali text to the Latin-only PDF writer.'
    const enhancedPdfPrompt = "Before the first PDF generation, call get_jan_pdf_engine_status. The Windows x64 Jan MSI bundles the unmodified, Apache-2.0 licensed Jan Vector PDF Engine (Typst 0.15.1). PDF output is temporarily English-only and remains vector-based, selectable, and searchable, including vector tables, charts, and diagrams. Bengali or mixed Bengali-English content must use DOCX for now to preserve Unicode correctly. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the bundled engine into app data without an internet download."
    seedAssistant('legacy-pdf', { id: 'legacy-pdf', instructions: defaults.instructions.replace(enhancedPdfPrompt, legacyText) })
    files.set(VERSION_FILE, '8')
    await activated()
    expect(readAssistant('legacy-pdf').instructions).toContain('Jan Vector PDF Engine')
    expect(readAssistant('legacy-pdf').instructions).not.toContain('Latin-only PDF writer')
    expect(readAssistant('legacy-pdf').instructions).toContain('Jan Vector PDF Engine')
    expect(readAssistant('legacy-pdf').instructions).toContain('English-only')
    expect(readAssistant('legacy-pdf').instructions).not.toContain('desktop WebView complex-script text shaper')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('adds chat-driven GIS processing to saved version-9 stock assistants', async () => {
    const defaults = await defaultAssistant()
    const oldInstructions = defaults.instructions.split('\n\nGIS PROCESSING ROUTING:')[0]
    seedAssistant('legacy-gis', { id: 'legacy-gis', instructions: oldInstructions })
    files.set(VERSION_FILE, '9')
    await activated()
    expect(readAssistant('legacy-gis').instructions).toContain('GIS PROCESSING ROUTING:')
    expect(readAssistant('legacy-gis').instructions).toContain('run_jan_python_gis')
    expect(readAssistant('legacy-gis').instructions).not.toContain('run_jan_gis_native_tool')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('adds document length and completeness rules to version-11 stock prompts', async () => {
    const defaults = await defaultAssistant()
    seedAssistant('legacy-doc-length', { id: 'legacy-doc-length', instructions: defaults.instructions.replace(/\n\nDOCUMENT CONTENT COMPLETENESS:[\s\S]*?(?=\n\nGIS PROCESSING ROUTING:)/, '') })
    files.set(VERSION_FILE, '11')
    await activated()
    expect(readAssistant('legacy-doc-length').instructions).toContain('DOCUMENT CONTENT COMPLETENESS:')
    expect(readAssistant('legacy-doc-length').instructions).toContain('normally within ±5%')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('upgrades saved version-12 GIS prompts to the managed GDAL/OGR/PROJ engine', async () => {
    const defaults = await defaultAssistant()
    const legacySection = [
      'GIS PROCESSING ROUTING:',
      'Call get_jan_gis_engine_status and use WhiteboxTools 2.4. The current WhiteboxTools 2.4 backend directly accepts Shapefile, GeoTIFF, Whitebox raster, CSV and LiDAR.',
    ].join('\n')
    const oldInstructions = defaults.instructions.replace(
      /GIS PROCESSING ROUTING:[\s\S]*?(?=\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:)/,
      legacySection
    )
    seedAssistant('legacy-native-gis', { id: 'legacy-native-gis', instructions: oldInstructions })
    files.set(VERSION_FILE, '12')
    await activated()
    const migrated = readAssistant('legacy-native-gis').instructions
    expect(migrated).toContain('run_jan_python_gis')
    expect(migrated).toContain('GeoPandas/Shapely')
    expect(migrated).toContain('GDAL/OGR, PROJ, GEOS')
    expect(migrated).not.toContain('approximately 15 MB')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('adds native raster thematic map routing to saved version-18 GIS prompts', async () => {
    const defaults = await defaultAssistant()
    const oldInstructions = defaults.instructions.replace(
      /\n\nRASTER THEMATIC MAPS:[\s\S]*?(?=\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:)/,
      ''
    )
    seedAssistant('legacy-raster-map', { id: 'legacy-raster-map', instructions: oldInstructions })
    files.set(VERSION_FILE, '18')
    await activated()
    const migrated = readAssistant('legacy-raster-map').instructions
    expect(migrated).toContain('run_jan_python_gis')
    expect(migrated).toContain('green at the low end and red at the high end')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('upgrades saved version-13 PDF prompts to the English-only vector engine', async () => {
    const defaults = await defaultAssistant()
    const enhancedPrompt = "Before the first PDF generation, call get_jan_pdf_engine_status. The Windows x64 Jan MSI bundles the unmodified, Apache-2.0 licensed Jan Vector PDF Engine (Typst 0.15.1). PDF output is temporarily English-only and remains vector-based, selectable, and searchable, including vector tables, charts, and diagrams. Bengali or mixed Bengali-English content must use DOCX for now to preserve Unicode correctly. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the bundled engine into app data without an internet download."
    const oldText = 'PDF supports Bengali and mixed Bengali-English through desktop WebView complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda font fallback. Preserve Bengali Unicode exactly.'
    seedAssistant('legacy-vector-pdf', { id: 'legacy-vector-pdf', instructions: defaults.instructions.replace(enhancedPrompt, oldText) })
    files.set(VERSION_FILE, '13')
    await activated()
    const migrated = readAssistant('legacy-vector-pdf').instructions
    expect(migrated).toContain('Jan Vector PDF Engine')
    expect(migrated).toContain('download_jan_pdf_engine')
    expect(migrated).toContain('vector-based, selectable, and searchable')
    expect(migrated).toContain('English-only')
    expect(migrated).not.toContain('desktop WebView complex-script shaping')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('adds target word-count validation to version-14 document prompts', async () => {
    const defaults = await defaultAssistant()
    const oldInstructions = defaults.instructions.replace(
      /When the user requests an exact or approximate word count,[\s\S]*?Pass the full unabridged body to the document tool\./,
      'Pass the full unabridged body to the document tool.'
    )
    seedAssistant('legacy-word-count', { id: 'legacy-word-count', instructions: oldInstructions })
    files.set(VERSION_FILE, '14')
    await activated()
    const migrated = readAssistant('legacy-word-count').instructions
    expect(migrated).toContain('pass target_word_count')
    expect(migrated).toContain('reports word-count mismatches as notes only and never blocks file creation')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('upgrades saved version-15 PDF prompts to the English-only vector engine', async () => {
    const defaults = await defaultAssistant()
    const enhancedPrompt = "Before the first PDF generation, call get_jan_pdf_engine_status. The Windows x64 Jan MSI bundles the unmodified, Apache-2.0 licensed Jan Vector PDF Engine (Typst 0.15.1). PDF output is temporarily English-only and remains vector-based, selectable, and searchable, including vector tables, charts, and diagrams. Bengali or mixed Bengali-English content must use DOCX for now to preserve Unicode correctly. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the bundled engine into app data without an internet download."
    const legacy = 'Before the first PDF generation, call get_jan_pdf_engine_status. If Typst is missing, explain that the optional official runtime (about 22 MB) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine. PDFs use vector text and graphics with selectable/searchable text; Bengali and mixed Bengali-English use Typst complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback. Preserve Bengali Unicode exactly.'
    seedAssistant('legacy-enhanced-pdf', { id: 'legacy-enhanced-pdf', instructions: defaults.instructions.replace(enhancedPrompt, legacy) })
    files.set(VERSION_FILE, '15')
    await activated()
    const migrated = readAssistant('legacy-enhanced-pdf').instructions
    expect(migrated).toContain('Jan Vector PDF Engine')
    expect(migrated).toContain('English-only')
    expect(migrated).not.toContain('optional official runtime')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('upgrades saved version-16 PDF prompts to the bundled English-only vector engine', async () => {
    const defaults = await defaultAssistant()
    const legacy = 'Before the first PDF generation, call get_jan_pdf_engine_status. If the Typsastra Enhanced Unicode engine is missing, explain that its optional approximately 23 MB Windows x64 package (Apache-2.0 licensed experimental third-party build based on Typst 0.15.1, not an official Typst binary) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine. PDFs use vector text and graphics with selectable/searchable logical Unicode text; Bengali and mixed Bengali-English use the Typsastra Enhanced Unicode export engine with Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback. Preserve the authored Bengali Unicode exactly.'
    const start = defaults.instructions.indexOf('Before the first PDF generation, call get_jan_pdf_engine_status.')
    const end = defaults.instructions.indexOf(' For tables, use Markdown pipe tables.', start)
    const legacyInstruction = defaults.instructions.slice(0, start) + legacy + defaults.instructions.slice(end)
    seedAssistant('legacy-bundled-pdf', { id: 'legacy-bundled-pdf', instructions: legacyInstruction })
    files.set(VERSION_FILE, '16')
    await activated()
    const migrated = readAssistant('legacy-bundled-pdf').instructions
    expect(migrated).toContain('Jan Vector PDF Engine')
    expect(migrated).toContain('English-only')
    expect(migrated).toContain('without an internet download')
    expect(migrated).not.toContain('optional approximately 23 MB Windows x64 package')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('upgrades saved version-17 prompts to English-only vector PDF output', async () => {
    const defaults = await defaultAssistant()
    const legacy = "The Windows x64 Jan MSI bundles a patched Typsastra Enhanced Unicode engine (Typst 0.15.1 plus Jan's cluster-preserving text-shaping patch). Before PDF generation, call get_jan_pdf_engine_status. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the already bundled, license-verified engine into Jan's application data folder and does not download anything from the internet. PDFs use vector text and graphics with selectable/searchable logical Unicode text. Preserve Bengali and mixed Bengali-English Unicode exactly."
    const start = defaults.instructions.indexOf('Before the first PDF generation, call get_jan_pdf_engine_status.')
    const end = defaults.instructions.indexOf(' For tables, use Markdown pipe tables.', start)
    const legacyInstruction = defaults.instructions.slice(0, start) + legacy + defaults.instructions.slice(end)
    seedAssistant('legacy-v17-pdf', { id: 'legacy-v17-pdf', instructions: legacyInstruction })
    files.set(VERSION_FILE, '17')
    await activated()
    const migrated = readAssistant('legacy-v17-pdf').instructions
    expect(migrated).toContain('Jan Vector PDF Engine')
    expect(migrated).toContain('English-only')
    expect(migrated).toContain('Bengali or mixed Bengali-English content must use DOCX')
    expect(migrated).not.toContain('cluster-preserving text-shaping patch')
    expect(files.get(VERSION_FILE)).toBe('21')
  })


  it('removes legacy short-document rejection wording from saved stock prompts', async () => {
    const defaults = await defaultAssistant()
    const legacyRule = 'The document tool checks substantive body words (excluding headings and references) and rejects content outside ±5%, so expand or revise the content before generating the file.'
    const oldAdvisory = 'The tool reports word-count mismatches as notes only and never blocks file creation; there is no minimum word count.'
    const oldInstructions = defaults.instructions.replace(oldAdvisory, legacyRule)
    seedAssistant('legacy-short-doc', { id: 'legacy-short-doc', instructions: oldInstructions })
    files.set(VERSION_FILE, '20')
    await activated()
    const migrated = readAssistant('legacy-short-doc').instructions
    expect(migrated).toContain('There is no minimum word count: short documents')
    expect(migrated).toContain('SHORT DOCUMENTS:')
    expect(migrated).not.toContain('rejects content outside ±5%')
    expect(files.get(VERSION_FILE)).toBe('21')
  })

  it('does not re-run migrations when already at the current version', async () => {
    dirs.add(ROOT)
    files.set(VERSION_FILE, '21')
    seedAssistant('e', {
      id: 'e',
      instructions: 'You are a helpful AI assistant. legacy',
    })
    await activated()
    expect(readAssistant('e').instructions).toBe(
      'You are a helpful AI assistant. legacy'
    )
  })

  it('treats an unparseable migration version file as version 0 and runs migrations', async () => {
    dirs.add(ROOT)
    files.set(VERSION_FILE, 'garbage')
    await activated()
    expect(files.get(VERSION_FILE)).toBe('21')
  })
})
