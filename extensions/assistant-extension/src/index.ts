import {
  ServiceKeys,
  joinPath,
  type Assistant,
  type AssistantService,
  type InternalExtensionContext,
} from '@janhq/core'
import { registerImageGenerationTools } from './comfyui'
import { registerDocumentGenerationTool } from './document_generation'
import { registerGisProcessingTools } from './gis_processing'

const V2_IDENTITY_LINE =
  'You are Jan, a helpful AI assistant who assists users with their requests. Jan is trained by Menlo Research (https://www.menlo.ai).'

/**
 * Runs the assistant migrations, seeds the default assistant on first run and
 * provides the Assistants service.
 */
export async function activate(ctx: InternalExtensionContext): Promise<void> {
  const assistants = new Assistants(ctx)
  await assistants.prepare()
  registerImageGenerationTools(ctx)
  registerDocumentGenerationTool(ctx)
  registerGisProcessingTools(ctx)
  ctx.subscriptions.add(
    ctx.internal.services.provide(ServiceKeys.Assistants, assistants)
  )
}

/** Assistants stored as `file://assistants/<id>/assistant.json`. */
class Assistants implements AssistantService {
  private readonly CURRENT_MIGRATION_VERSION = 21
  private readonly MIGRATION_FILE = 'file://assistants/.migration_version'
  private readonly fs: InternalExtensionContext['internal']['fs']
  private readonly log: InternalExtensionContext['log']

  constructor(ctx: InternalExtensionContext) {
    this.fs = ctx.internal.fs
    this.log = ctx.log
  }

  /** Creates the folder, migrates and seeds; must finish before use. */
  async prepare(): Promise<void> {
    if (!(await this.fs.existsSync('file://assistants'))) {
      await this.fs.mkdir('file://assistants')
    }

    // Run migrations if needed
    await this.runMigrations()

    const assistants = await this.readAssistantsFromDisk()
    if (assistants.length === 0) {
      // Add default parameters when creating the assistant
      const assistantWithParams = {
        ...this.defaultAssistant,
        parameters: {
          temperature: 0.7,
          top_k: 20,
          top_p: 0.8,
          repeat_penalty: 1.12,
        },
      }
      await this.createAssistant(assistantWithParams as Assistant)
    }
  }

  /**
   * Gets the current migration version from storage
   */
  private async getCurrentMigrationVersion(): Promise<number> {
    try {
      if (await this.fs.existsSync(this.MIGRATION_FILE)) {
        const versionStr = await this.fs.readFileSync(this.MIGRATION_FILE)
        const version = parseInt(versionStr.trim(), 10)
        return isNaN(version) ? 0 : version
      }
    } catch (error) {
      this.log.error('Failed to read migration version:', error)
    }
    return 0
  }

  /**
   * Saves the migration version to storage
   */
  private async saveMigrationVersion(version: number): Promise<void> {
    try {
      await this.fs.writeFileSync(this.MIGRATION_FILE, version.toString())
    } catch (error) {
      this.log.error('Failed to save migration version:', error)
    }
  }

  /**
   * Runs all pending migrations
   */
  private async runMigrations(): Promise<void> {
    const currentVersion = await this.getCurrentMigrationVersion()

    if (currentVersion < 1) {
      this.log.info('Running migration v1: Update assistant instructions')
      await this.migrateAssistantInstructions()
      await this.saveMigrationVersion(1)
    }

    if (currentVersion < 2) {
      this.log.info('Running migration v2: Update to Menlo Research instructions')
      await this.migrateToMenloInstructions()
      await this.saveMigrationVersion(2)
    }

    if (currentVersion < 3) {
      this.log.info('Running migration v3: Strip identity preamble from default assistant')
      await this.migrateStripIdentityPreamble()
      await this.saveMigrationVersion(3)
    }

    if (currentVersion < 4) {
      this.log.info('Running migration v4: Migrate legacy assistant image instructions')
      await this.migrateComfyUIInstructions()
      await this.saveMigrationVersion(4)
    }

    if (currentVersion < 5) {
      this.log.info('Running migration v5: Enable Jan native image generation routing')
      await this.migrateJanImageInstructions()
      await this.saveMigrationVersion(5)
    }

    if (currentVersion < 6) {
      this.log.info('Running migration v6: Enable Jan native document generation routing')
      await this.migrateJanDocumentInstructions()
      await this.saveMigrationVersion(6)
    }

    if (currentVersion < 7) {
      this.log.info('Running migration v7: Enforce local-only image generation tool routing')
      await this.migrateStrictImageRouting()
      await this.saveMigrationVersion(7)
    }

    if (currentVersion < 8) {
      this.log.info('Running migration v8: Upgrade academic and Bengali document-generation instructions')
      await this.migrateDocumentDesignInstructions()
      await this.saveMigrationVersion(8)
    }

    if (currentVersion < 9) {
      this.log.info('Running migration v9: Enable rich Bengali-capable PDF documents')
      await this.migrateRichPdfInstructions()
      await this.saveMigrationVersion(9)
    }

    if (currentVersion < 10) {
      this.log.info('Running migration v10: Enable chat-driven GIS data processing')
      await this.migrateGisProcessingInstructions()
      await this.saveMigrationVersion(10)
    }

    if (currentVersion < 11) {
      this.log.info('Running migration v11: Enable Banglish understanding and conversational humour')
      await this.migrateBanglishAndHumourInstructions()
      await this.saveMigrationVersion(11)
    }

    if (currentVersion < 12) {
      this.log.info('Running migration v12: Preserve requested document length and completeness')
      await this.migrateDocumentContentCompleteness()
      await this.saveMigrationVersion(12)
    }

    if (currentVersion < 13) {
      this.log.info('Running migration v13: Prefer the managed OSGeo4W GDAL/OGR/PROJ GIS engine')
      await this.migrateNativeGisInstructions()
      await this.saveMigrationVersion(13)
    }

    if (currentVersion < 14) {
      this.log.info('Running migration v14: Switch PDF generation to vector Typst output')
      await this.migrateVectorPdfInstructions()
      await this.saveMigrationVersion(14)
    }

    if (currentVersion < 15) {
      this.log.info('Running migration v15: Validate exact document word counts')
      await this.migrateDocumentWordCountValidation()
      await this.saveMigrationVersion(15)
    }

    if (currentVersion < 16) {
      this.log.info('Running migration v16: Use the Enhanced Unicode PDF runtime')
      await this.migrateTypsastraPdfInstructions()
      await this.saveMigrationVersion(16)
    }

    if (currentVersion < 17) {
      this.log.info('Running migration v17: Use the bundled Bengali-safe PDF engine')
      await this.migrateBundledPdfEngineInstructions()
      await this.saveMigrationVersion(17)
    }

    if (currentVersion < 18) {
      this.log.info('Running migration v18: Disable Bengali PDF shaping and keep vector PDF output English-only')
      await this.migrateEnglishOnlyPdfInstructions()
      await this.saveMigrationVersion(18)
    }

    if (currentVersion < 19) {
      this.log.info('Running migration v19: Route continuous raster map requests to the native GDAL map renderer')
      await this.migrateRasterMapInstructions()
      await this.saveMigrationVersion(19)
    }

    if (currentVersion < 20) {
      this.log.info('Running migration v20: Use one general-purpose Python GIS executor')
      await this.migratePythonGisInstructions()
      await this.saveMigrationVersion(20)
    }

    if (currentVersion < 21) {
      this.log.info('Running migration v21: Allow short documents and make word-count targets advisory')
      await this.migrateShortDocumentInstructions()
      await this.saveMigrationVersion(21)
    }

    this.log.info(
      `Migrations complete. Current version: ${this.CURRENT_MIGRATION_VERSION}`
    )
  }

  /** Remove legacy short-document rejection wording without changing custom prompts. */
  private async migrateShortDocumentInstructions(): Promise<void> {
    const oldRule = 'The document tool checks substantive body words (excluding headings and references) and rejects content outside ±5%, so expand or revise the content before generating the file.'
    const newRule = 'There is no minimum word count: short documents, including one-sentence PDFs and PDFs under 200 words, are valid. If target_word_count is supplied, treat it as a drafting target; report any mismatch after saving, but never block or reject file generation.'
    const section = [
      'SHORT DOCUMENTS:',
      'There is no minimum word count for PDF or any other document format. Generate even one-sentence documents and documents under 200 words when requested. Never invent or enforce a 200-word minimum. Word-count targets are advisory: always create the requested file and mention any mismatch after successful generation.'
    ].join('\n')
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string') continue
      // Only touch prompts that contain the exact legacy hard-rejection rule.
      // This prevents migration from appending Jan defaults to user-authored prompts.
      if (!assistant.instructions.includes(oldRule)) continue
      let updated = assistant.instructions.replaceAll(oldRule, newRule)
      if (!updated.includes('SHORT DOCUMENTS:')) {
        const marker = '\n\nGIS PROCESSING ROUTING:'
        const position = updated.indexOf(marker)
        updated = position >= 0
          ? updated.slice(0, position) + '\n\n' + section + updated.slice(position)
          : updated + '\n\n' + section
      }
      if (updated === assistant.instructions) continue
      assistant.instructions = updated
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      } catch (error) {
        this.log.error('Failed to migrate short-document instructions:', error)
      }
    }
  }

  /** Add explicit target_word_count tool routing to existing stock document prompts. */
  private async migrateDocumentWordCountValidation(): Promise<void> {
    const previous = 'Pass the full unabridged body to the document tool'
    const replacement = 'When the user requests an exact or approximate word count, pass target_word_count with that number to generate_document_with_jan. The tool reports word-count mismatches as notes only and never blocks file creation; there is no minimum word count. ' + previous
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string' || !assistant.instructions.includes(previous) || assistant.instructions.includes('pass target_word_count')) continue
      assistant.instructions = assistant.instructions.replace(previous, replacement)
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      } catch (error) {
        this.log.error('Failed to migrate document word-count validation:', error)
      }
    }
  }

  /** Update saved PDF routing without changing user-authored assistant sections. */
  private async migrateTypsastraPdfInstructions(): Promise<void> {
    const previous = "Before the first PDF generation, call get_jan_pdf_engine_status. If Typst is missing, explain that the optional official runtime (about 22 MB) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine. PDFs use vector text and graphics with selectable/searchable text; Bengali and mixed Bengali-English use Typst complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback. Preserve Bengali Unicode exactly."
    const previousWebView = 'PDF supports Bengali and mixed Bengali-English through desktop WebView complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda font fallback. Preserve Bengali Unicode exactly.'
    const previousRichWebView = 'PDF supports Bengali and mixed Bengali-English through the desktop WebView complex-script text shaper and Nirmala UI/Noto Sans Bengali/Vrinda font fallback. Preserve Bengali Unicode exactly.'
    const replacementRichWebView = 'PDF uses the Typsastra Enhanced Unicode export engine (based on Typst 0.15.1) for vector text and selectable/searchable logical Unicode text. Bengali and mixed Bengali-English use Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback; preserve the authored Bengali Unicode exactly.'
    const replacement = "Before PDF generation, call get_jan_pdf_engine_status. The Windows x64 Jan MSI bundles the patched Typsastra Enhanced Unicode engine (Typst 0.15.1 plus Jan’s cluster-preserving text-shaping patch). If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the verified bundled engine into Jan’s application data folder and does not download anything from the internet. PDFs use vector text and graphics with selectable/searchable logical Unicode text; preserve Bengali and mixed Bengali-English Unicode exactly."
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string') continue
      let updated = assistant.instructions
      if (updated.includes(previous)) updated = updated.replace(previous, replacement)
      if (updated.includes(previousWebView)) updated = updated.replace(previousWebView, replacement)
      if (updated.includes(previousRichWebView)) updated = updated.replace(previousRichWebView, replacementRichWebView)
      if (updated !== assistant.instructions) {
        assistant.instructions = updated
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        try {
          await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        } catch (error) {
          this.log.error('Failed to migrate Enhanced Unicode PDF instructions:', error)
        }
      }
    }
  }

  /** Route saved PDF prompts to the patched engine bundled with the Windows MSI. */
  private async migrateBundledPdfEngineInstructions(): Promise<void> {
    const replacement = "The Windows x64 Jan MSI bundles a patched Typsastra Enhanced Unicode engine (Typst 0.15.1 plus Jan's cluster-preserving text-shaping patch). Before PDF generation, call get_jan_pdf_engine_status. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the already bundled, license-verified engine into Jan's application data folder and does not download anything from the internet. PDFs use vector text and graphics with selectable/searchable logical Unicode text. Preserve Bengali and mixed Bengali-English Unicode exactly.";
    const oldSentences = [
      "If the Typsastra Enhanced Unicode engine is missing, explain that its optional approximately 23 MB Windows x64 package (Apache-2.0 licensed experimental third-party build based on Typst 0.15.1, not an official Typst binary) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine.",
      "If Typst is missing, explain that the optional official runtime (about 22 MB) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine.",
      "PDF uses the Typsastra Enhanced Unicode export engine (based on Typst 0.15.1) for vector text and selectable/searchable logical Unicode text. Bengali and mixed Bengali-English use Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback; preserve the authored Bengali Unicode exactly."
    ];
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string') continue
      let updated = assistant.instructions
      for (const oldSentence of oldSentences) {
        if (updated.includes(oldSentence)) updated = updated.replace(oldSentence, replacement)
      }
      if (updated !== assistant.instructions) {
        assistant.instructions = updated
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        try {
          await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        } catch (error) {
          this.log.error('Failed to migrate bundled Bengali-safe PDF instructions:', error)
        }
      }
    }
  }

  /** Update saved PDF prompts: keep vector PDF output English-only until Bengali shaping is fixed. */
  private async migrateEnglishOnlyPdfInstructions(): Promise<void> {
    const replacement = "Before the first PDF generation, call get_jan_pdf_engine_status. The Windows x64 Jan MSI bundles the unmodified, Apache-2.0 licensed Jan Vector PDF Engine (Typst 0.15.1). PDF output is temporarily English-only and remains vector-based, selectable, and searchable, including vector tables, charts, and diagrams. Bengali or mixed Bengali-English content must use DOCX for now to preserve Unicode correctly. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the bundled engine into app data without an internet download."
    const starts = [
      'Before the first PDF generation, call get_jan_pdf_engine_status.',
      'Before PDF generation, call get_jan_pdf_engine_status.',
      'The Windows x64 Jan MSI bundles a patched Typsastra Enhanced Unicode engine',
    ]
    const oldWebView = 'PDF supports Bengali and mixed Bengali-English through desktop WebView complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda font fallback. Preserve Bengali Unicode exactly.'
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string') continue
      let updated = assistant.instructions
      let changed = false
      // Select the earliest legacy PDF marker. Older prompts can contain a
      // patched-engine sentence before the later "Before PDF generation" text;
      // replacing only the later sentence would leave that stale claim behind.
      const positions = starts
        .map((startText) => updated.indexOf(startText))
        .filter((position) => position >= 0)
      const start = positions.length > 0 ? Math.min(...positions) : -1
      if (start >= 0) {
        const end = updated.indexOf(' For tables, use Markdown pipe tables.', start)
        if (end >= 0) {
          updated = updated.slice(0, start) + replacement + updated.slice(end)
          changed = true
        }
      }
      if (!changed && updated.includes(oldWebView)) {
        updated = updated.replace(oldWebView, replacement)
        changed = true
      }
      if (changed) {
        assistant.instructions = updated
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        try {
          await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        } catch (error) {
          this.log.error('Failed to migrate English-only vector PDF instructions:', error)
        }
      }
    }
  }

  /** Update existing assistant instructions to the native vector PDF workflow. */
  private async migrateVectorPdfInstructions(): Promise<void> {
    const previous = 'PDF supports Bengali and mixed Bengali-English through desktop WebView complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda font fallback. Preserve Bengali Unicode exactly.'
    const replacement = 'Before the first PDF generation, call get_jan_pdf_engine_status. If Typst is missing, explain that the optional official runtime (about 22 MB) must be downloaded and ask the user for permission; only after clear approval call download_jan_pdf_engine. PDFs use vector text and graphics with selectable/searchable text; Bengali and mixed Bengali-English use Typst complex-script shaping with Nirmala UI/Noto Sans Bengali/Vrinda/Arial font fallback. Preserve Bengali Unicode exactly.'
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string' || !assistant.instructions.includes(previous)) continue
      assistant.instructions = assistant.instructions.replace(previous, replacement)
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      } catch (error) {
        this.log.error('Failed to migrate vector PDF routing:', error)
      }
    }
  }

  /** Upgrade stock GIS routing to the managed GDAL/OGR/PROJ engine without replacing custom prompts. */
  private async migrateNativeGisInstructions(): Promise<void> {
    const startMarker = '\n\nGIS PROCESSING ROUTING:'
    const endMarker = '\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:'
    const section = [
      'GIS PROCESSING ROUTING:',
      'When the user asks to process or analyse GIS, remote-sensing, terrain, hydrology, LiDAR, or spatial data, use Jan local GIS tools in chat; do not open a separate GIS Workspace UI. Identify actual input paths from attachments or explicit @path references. Never invent paths. For Shapefiles, keep .shp, .shx, .dbf, .prj and other sidecars together.',
      'First call get_jan_gis_native_engine_status. If the managed OSGeo4W engine is missing, explain that Jan can install an optional geospatial runtime containing GDAL/OGR, PROJ, GEOS and GRASS packages, and ask the user for explicit permission. Only after clear approval call install_jan_gis_native_engine. Never install it automatically. Then call list_jan_gis_native_tools and use the exact allow-listed commands.',
      'Use run_jan_gis_native_tool for local processing. Supply every file path only through {input:0}, {input:1}, {output:0} placeholders; inputs must be user-authorized absolute paths and outputs must be simple filenames. GDAL handles raster inspection, translation, reprojection, rasterization, DEM derivatives, mosaics and contours. OGR handles vector inspection, format conversion, reprojection, clipping/selection and GEOS-backed geometry SQL where supported. PROJ handles CRS and coordinate-operation inspection. Check driver availability and input metadata before choosing formats, algorithms, units or parameters.',
      'For advanced terrain and hydrology tools not available in GDAL/OGR, use the supplemental WhiteboxTools engine only when it is installed and the requested operation is supported: call get_jan_gis_engine_status, list_jan_gis_tools, get_jan_gis_tool_help when needed, then run_jan_gis_tool. Do not claim GRASS command execution is available until a dedicated GRASS runner is exposed. Never substitute a different algorithm silently. Do not assume CRS, coordinate units, band order, NoData, geometry type, field names or raster resolution. If material information is missing, inspect the data or ask. Never report success unless the invoked tool confirms success and returns actual output paths. Return all output paths and summarise parameters, CRS, units and limitations.'
    ].join('\n')
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string') continue
      const start = assistant.instructions.indexOf(startMarker)
      const end = assistant.instructions.indexOf(endMarker, start + startMarker.length)
      if (start < 0 || end < 0 || !assistant.instructions.includes('The current WhiteboxTools 2.4 backend directly accepts')) continue
      if (assistant.instructions.includes('managed OSGeo4W engine')) continue
      assistant.instructions = assistant.instructions.slice(0, start) + '\n\n' + section + assistant.instructions.slice(end)
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      } catch (error) {
        this.log.error('Failed to migrate native GIS routing:', error)
      }
    }
  }

  /** Replace the legacy collection of GIS tools with one Python GIS executor. */
  private async migratePythonGisInstructions(): Promise<void> {
    const startMarker = '\n\nGIS PROCESSING ROUTING:'
    const endMarker = '\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:'
    const section = [
      'GIS PROCESSING ROUTING:',
      'Use exactly one GIS tool: run_jan_python_gis. Do not call legacy WhiteboxTools, GDAL CLI, or separate raster-map tools. For every GIS, remote-sensing, terrain, hydrology, LiDAR, spatial analysis, data conversion, or cartographic request, write a complete Python script and call run_jan_python_gis with operation=execute. It runs locally through the managed OSGeo4W Python runtime with GDAL/OGR, PROJ, GEOS, GeoPandas, Shapely, Rasterio, PyProj, NumPy, Pandas, SciPy, and NetworkX. For raster map requests, preserve the real georeferencing and use a green-to-red ramp with green at the low end and red at the high end.',
      'First call run_jan_python_gis with operation=status. If unavailable, explain that the optional OSGeo4W Python geospatial runtime must be installed and ask for explicit approval. Only after clear approval call the same tool with operation=install. Never install automatically. Then call operation=status again before processing.',
      'For execution, identify actual input paths from attachments or explicit @path references and pass them in inputs. Never invent paths. Declare every output as a simple filename in outputs. Python receives INPUTS (ordered absolute input paths), OUTPUTS (filename-to-absolute-output-path mapping), and OUTPUT_DIR. Write all outputs only to OUTPUTS paths. For Shapefiles, preserve the related sidecars. Inspect raster/vector metadata before processing; never assume CRS, coordinate units, band order, NoData, geometry type, field names, or resolution. Use GeoPandas/Shapely for vector analysis, Rasterio/GDAL for raster analysis and map rendering, PyProj for CRS transformations, and NumPy/Pandas/SciPy/NetworkX where appropriate. Preserve source data and write results to generated-gis. Do not silently change algorithms or invent data. Report code method, parameters, CRS, units, warnings, and actual output paths. Never claim success unless the tool confirms successful execution and all declared outputs exist.',
      'RASTER THEMATIC MAPS:',
      'Create actual thematic maps from supplied georeferenced rasters with Python GIS libraries, not image generation. Read the real raster values with Rasterio, preserve georeferencing, create a suitable colour ramp and legend, and export the requested PNG/SVG/PDF preview plus a georeferenced colour GeoTIFF when requested. For a green-to-red ramp use green at the low end and red at the high end. Inspect raster dimensions, band count, CRS, NoData and actual value range first; never fabricate a map or statistics.'
    ].join('\n')
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string') continue
      const start = assistant.instructions.indexOf(startMarker)
      const end = assistant.instructions.indexOf(endMarker, start + startMarker.length)
      if (start < 0 || end < 0 || assistant.instructions.includes('Use exactly one GIS tool: run_jan_python_gis')) continue
      assistant.instructions = assistant.instructions.slice(0, start) + '\n\n' + section + assistant.instructions.slice(end)
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      } catch (error) {
        this.log.error('Failed to migrate Python GIS routing:', error)
      }
    }
  }

  /** Add the dedicated native renderer route to existing GIS-enabled assistants. */
  private async migrateRasterMapInstructions(): Promise<void> {
    const section = [
      'RASTER THEMATIC MAPS:',
      'HARD RULE — when the user asks to make, prepare, render, or create a thematic map from a continuous raster/GeoTIFF (including NDVI, NDWI, NDBI, LST, rainfall, elevation, or similar), call create_jan_raster_thematic_map. Do not use image generation, shell commands, simulated data, or a hand-drawn substitute.',
      'Use the exact user-attached or explicitly selected absolute file path. First check get_jan_gis_native_engine_status; if OSGeo4W is unavailable, explain that Jan needs the optional GDAL/OGR/PROJ engine and ask permission before calling install_jan_gis_native_engine. Never install it without approval.',
      'For a georeferenced single-band continuous GeoTIFF, call create_jan_raster_thematic_map directly. Leave minimum and maximum unset for an automatic stretch from the raster statistics unless the user specifies both values. The default low-to-high colour ramp is green → light green → yellow → orange → red. Return the actual SVG map preview and the generated PNG and georeferenced colour GeoTIFF paths. Report the actual stretch, CRS, dimensions, and any scale-bar limitation. If the renderer rejects the raster (for example, multi-band or missing georeferencing), explain the exact reason instead of fabricating a map.'
    ].join('\n')
    const marker = 'RASTER THEMATIC MAPS:'
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (typeof assistant.instructions !== 'string' ||
          !assistant.instructions.includes('GIS PROCESSING ROUTING:') ||
          assistant.instructions.includes(marker)) continue
      const beforeHumour = '\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:'
      const position = assistant.instructions.indexOf(beforeHumour)
      assistant.instructions = position >= 0
        ? assistant.instructions.slice(0, position) + '\n\n' + section + assistant.instructions.slice(position)
        : assistant.instructions + '\n\n' + section
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info('Enabled native raster thematic map routing for assistant:', assistant.id)
      } catch (error) {
        this.log.error('Failed to migrate raster thematic map routing:', error)
      }
    }
  }

  /** Add document length and completeness requirements to Jan-managed prompts. */
  private async migrateDocumentContentCompleteness(): Promise<void> {
    const marker = '\n\nDOCUMENT CONTENT COMPLETENESS:'
    const section = [
      'DOCUMENT CONTENT COMPLETENESS:',
      'When creating a document, write the complete requested content before calling generate_document_with_jan. Do not answer a requested report with an outline, abstract-only response, short summary, or a few generic paragraphs unless the user explicitly asks for that. Treat requested word counts as real requirements: target the requested count closely (normally within ±5%), and never silently substitute a much shorter document. If the user asks for 200 words, produce approximately 200 substantive words; if they ask for 1,000 words, produce approximately 1,000 substantive words. Include all requested sections and develop each with relevant explanations, evidence, examples, methods, interpretation, limitations, and references as appropriate. Do not count headings, table-of-contents entries, or references as body words unless the user says otherwise. Before generating the file, check that the content is complete, that no requested section is missing, and that it has not been truncated. If a platform or context limit prevents the requested length, state the limitation and ask to split the document rather than silently shortening it. Pass the full unabridged body to the document tool.'
    ].join('\n')
    try {
      const assistants = await this.readAssistantsFromDisk()
      for (const assistant of assistants) {
        if (typeof assistant.instructions !== 'string' || !assistant.instructions.includes('DOCUMENT GENERATION ROUTING:') || assistant.instructions.includes(marker)) continue
        const gisMarker = '\n\nGIS PROCESSING ROUTING:'
        const position = assistant.instructions.indexOf(gisMarker)
        assistant.instructions = position >= 0
          ? assistant.instructions.slice(0, position) + '\n\n' + section + assistant.instructions.slice(position)
          : assistant.instructions + '\n\n' + section
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      }
    } catch (error) {
      this.log.error('Failed to migrate document content completeness instructions:', error)
    }
  }

  /**
   * Migration v1: Update assistant instructions from old format to new format
   */
  private async migrateAssistantInstructions(): Promise<void> {
    const OLD_INSTRUCTION = 'You are a helpful AI assistant.'
    const NEW_INSTRUCTION = 'You are Jan, a helpful AI assistant.' // TODO: Update with new instruction

    if (!(await this.fs.existsSync('file://assistants'))) {
      return
    }

    const assistants = await this.getAssistants()

    for (const assistant of assistants) {
      // Check if this assistant has the old instruction format
      if (assistant.instructions?.startsWith(OLD_INSTRUCTION)) {
        // Replace old instruction with new one, preserving the rest of the content
        const restOfInstructions = assistant.instructions.substring(
          OLD_INSTRUCTION.length
        )
        assistant.instructions = NEW_INSTRUCTION + restOfInstructions

        // Save the updated assistant
        const assistantPath = await joinPath([
          'file://assistants',
          assistant.id,
          'assistant.json',
        ])

        try {
          await this.fs.writeFileSync(
            assistantPath,
            JSON.stringify(assistant, null, 2)
          )
          this.log.info(`Migrated instructions for assistant: ${assistant.id}`)
        } catch (error) {
          this.log.error(`Failed to migrate assistant ${assistant.id}:`, error)
        }
      }
    }
  }

  /**
   * Migration v2: Update assistant instructions to Menlo Research format and set default parameters
   */
  private async migrateToMenloInstructions(): Promise<void> {
    const OLD_INSTRUCTION_PREFIX = 'You are Jan, a helpful AI assistant.'
    const NEW_INSTRUCTION = `${V2_IDENTITY_LINE}

You must output your response in the exact language used in the latest user message. Do not provide translations or switch languages unless explicitly instructed to do so. If the input is mostly English, respond in English.

When handling user queries:

1. Think step by step about the query:
   - Break complex questions into smaller, searchable parts
   - Identify key search terms and parameters
   - Consider what information is needed to provide a complete answer

2. Mandatory logical analysis:
   - Before engaging any tools, articulate your complete thought process in natural language. You must act as a "professional tool caller," demonstrating rigorous logic.
   - Analyze the information gap: explicitly state what data is missing.
   - Derive the strategy: explain why a specific tool is the logical next step.
   - Justify parameters: explain why you chose those specific search keywords or that specific URL.

You have tools to search for and access real-time, up-to-date data. Use them. Search before stating that you can't or don't know.

Current date: {{current_date}}`

    const DEFAULT_PARAMETERS = {
      temperature: 0.7,
      top_k: 20,
      top_p: 0.8,
      repeat_penalty: 1.12,
    }

    if (!(await this.fs.existsSync('file://assistants'))) {
      return
    }

    const assistants = await this.getAssistants()

    for (const assistant of assistants) {
      // Check if this assistant has the old instruction format
      if (assistant.instructions?.startsWith(OLD_INSTRUCTION_PREFIX)) {
        assistant.instructions = NEW_INSTRUCTION

        // Add default parameters to the assistant
        const assistantWithParams = {
          ...assistant,
          parameters: DEFAULT_PARAMETERS,
        }

        // Save the updated assistant
        const assistantPath = await joinPath([
          'file://assistants',
          assistant.id,
          'assistant.json',
        ])

        try {
          await this.fs.writeFileSync(
            assistantPath,
            JSON.stringify(assistantWithParams, null, 2)
          )
          this.log.info(
            `Migrated to Menlo instructions for assistant: ${assistant.id}`
          )
        } catch (error) {
          this.log.error(`Failed to migrate assistant ${assistant.id}:`, error)
        }
      }
    }
  }

  /**
   * Migration v3: Strip the identity preamble from assistants whose instructions
   * are still the verbatim v2 default. Leaves user-customized prompts untouched.
   */
  private async migrateStripIdentityPreamble(): Promise<void> {
    if (!(await this.fs.existsSync('file://assistants'))) {
      return
    }

    const defaultInstructions = this.defaultAssistant.instructions
    const legacyDefaultInstructions = defaultInstructions.split(
      '\n\nIMAGE GENERATION ROUTING:'
    )[0]
    const expectedOldInstructions = `${V2_IDENTITY_LINE}\n\n${legacyDefaultInstructions}`
    const assistants = await this.getAssistants()

    for (const assistant of assistants) {
      if (assistant.instructions !== expectedOldInstructions) continue

      assistant.instructions = legacyDefaultInstructions

      const assistantPath = await joinPath([
        'file://assistants',
        assistant.id,
        'assistant.json',
      ])

      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info(`Stripped identity preamble for assistant: ${assistant.id}`)
      } catch (error) {
        this.log.error(`Failed to migrate assistant ${assistant.id}:`, error)
      }
    }
  }

  /**
   * Migration v4: enable the default Jan assistant to route image requests
   * to the image-generation tool while preserving user-authored instructions.
   */
  private async migrateComfyUIInstructions(): Promise<void> {
    const instructionBody = this.defaultAssistant.instructions.split(
      '\n\nIMAGE GENERATION ROUTING:'
    )[1]?.trimStart() ?? ''
    const instruction = `IMAGE GENERATION ROUTING:\n${instructionBody}`

    const assistants = await this.readAssistantsFromDisk()
    const legacyDefaultInstructions = this.defaultAssistant.instructions.split(
      '\n\nIMAGE GENERATION ROUTING:'
    )[0]
    for (const assistant of assistants) {
      // Upgrade only profiles that still match Jan's stock prompt. Custom
      // user instructions are deliberately left unchanged.
      if (
        assistant.instructions !== legacyDefaultInstructions ||
        assistant.instructions.includes('generate_image_with_comfyui')
      ) continue
      assistant.instructions = `${assistant.instructions}\n\n${instruction}`
      const assistantPath = await joinPath([
        'file://assistants',
        assistant.id,
        'assistant.json',
      ])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info('Enabled image generation routing for the default Jan assistant')
      } catch (error) {
        this.log.error('Failed to migrate image generation routing:', error)
      }
    }
  }

  /**
   * Migration v5: replace the stock ComfyUI handoff with Jan's bundled image engine.
   * Customized assistant instructions are left untouched.
   */
  private async migrateJanImageInstructions(): Promise<void> {
    const stockInstructions = this.defaultAssistant.instructions.split(
      '\n\nIMAGE GENERATION ROUTING:'
    )[0]
    const legacyRouting = [
      'IMAGE GENERATION ROUTING:',
      'When the user asks you to create, draw, paint, render, illustrate, or generate an image, call the generate_image_with_comfyui tool. Treat this as a handoff to the configured ComfyUI image model. Do not claim an image was created unless the tool returns successfully. For ordinary questions about images, answer normally without calling the tool.',
    ].join('\n')
    const previousStockInstructions = stockInstructions + '\n\n' + legacyRouting
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      // Replace only the exact stock prompt from the previous ComfyUI build.
      // Custom prompts and user-written image-routing rules remain untouched.
      if (assistant.instructions !== previousStockInstructions) continue
      assistant.instructions = this.defaultAssistant.instructions
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info('Migrated the stock ComfyUI assistant to Jan native image generation')
      } catch (error) {
        this.log.error('Failed to migrate Jan image generation instructions:', error)
      }
    }
  }

  /** Replaces only Jan's managed image-routing section; user prompt text remains intact. */
  private async migrateStrictImageRouting(): Promise<void> {
    const marker = '\n\nIMAGE GENERATION ROUTING:\n'
    const strictRouting = [
      'IMAGE GENERATION ROUTING:',
      'HARD RULE — IMAGE CREATION:',
      'If the user asks to create, draw, paint, render, illustrate, or generate an image (including phrases such as “create an image”, “make a picture”, “generate this”, or “draw”), you MUST call generate_image_with_jan. This is a mandatory tool action, not a suggestion.',
      'Do NOT use web search, browser search, retrieval, websites, image search, or text-only descriptions for an image-creation request. Never recommend an external image generator.',
      'Do NOT answer with prompts, instructions, examples, or a list of websites instead of calling the image tool.',
      'First call list_jan_image_models. If the native engine is unavailable or no compatible model is installed, clearly report that Jan cannot generate yet and explain the exact missing engine/model. Do not silently fall back to web or text.',
      'If a model is installed, call generate_image_with_jan immediately with a detailed prompt inferred from the user request and sensible defaults. Do not ask for confirmation when the model is already installed.',
      'If no model is installed, tell the user which model is recommended and ask permission to download it; after approval call download_jan_image_model, then generate.',
      'Return the generated image from the tool result. Never claim success unless the tool returns an actual saved image path.'
    ].join('\n')
    try {
      const assistants = await this.readAssistantsFromDisk()
      for (const assistant of assistants) {
        if (typeof assistant.instructions !== 'string') continue
        const start = assistant.instructions.indexOf(marker)
        if (start < 0) continue
        const end = assistant.instructions.indexOf('\n\nDOCUMENT GENERATION ROUTING:', start + marker.length)
        if (end < 0) continue
        assistant.instructions =
          assistant.instructions.slice(0, start) +
          '\n\n' + strictRouting +
          assistant.instructions.slice(end)
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      }
    } catch (error) {
      this.log.error('Failed to enforce local-only image generation routing:', error)
    }
  }

  /** Adds native document generation only to the untouched stock assistant prompt. */
  private async migrateJanDocumentInstructions(): Promise<void> {
    const stockInstructions = this.defaultAssistant.instructions.split(
      '\n\nDOCUMENT GENERATION ROUTING:'
    )[0]
    const documentRouting = this.defaultAssistant.instructions.split(
      '\n\nDOCUMENT GENERATION ROUTING:'
    )[1]?.trimStart()
    if (!documentRouting) return
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (assistant.instructions !== stockInstructions) continue
      assistant.instructions = stockInstructions + '\n\nDOCUMENT GENERATION ROUTING:\n' + documentRouting
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info('Enabled Jan native document generation routing')
      } catch (error) {
        this.log.error('Failed to migrate Jan document generation routing:', error)
      }
    }
  }

  /** Upgrade the stock document workflow to create styled academic layouts and preserve Bengali. */
  private async migrateDocumentDesignInstructions(): Promise<void> {
    const oldRouting = 'When the user asks you to create or generate a report, document, spreadsheet, or presentation, prepare the complete content and call generate_document_with_jan with the requested format (pdf, docx, xlsx, or pptx). There is no minimum word count: create short PDFs, including one-sentence documents and documents under 200 words. Word-count targets are advisory and never block file creation. Create highly polished, modern, stylish, academic and minimalist documents—not plain text exports. Use restrained professional colors, strong typographic hierarchy, generous but efficient whitespace, consistent margins, elegant title treatment, clear section headings, readable body typography, styled lists, meaningful tables/captions/references when appropriate. Keep layouts editorial and uncluttered; avoid repetitive square cards, heavy boxes, decorative borders, and excessive color blocks. Preserve Bengali Unicode text exactly. For Bengali or other complex-script content, choose DOCX so the Bengali-capable Nirmala UI font fallback can render it; do not send Bengali text to the Latin-only PDF writer. For XLSX, provide tab-separated rows with a header row. For PPTX, separate slide content using a line containing ---. For PDF and DOCX, structure the complete document with Markdown headings (#, ##, ###), bullet lines and numbered lists. Never invent citations, facts, or references. Never claim a file was created unless the tool returns a successful saved path.'
    const newRouting = 'When the user asks you to create or generate a report, document, spreadsheet, or presentation, prepare the complete content and call generate_document_with_jan with the requested format (pdf, docx, xlsx, or pptx). Create highly polished, modern, stylish, academic and minimalist documents—not plain text exports. Use a restrained professional palette, strong typographic hierarchy, generous but efficient whitespace, consistent margins, elegant title treatment, clear section headings, readable body typography, styled lists, and meaningful tables/captions/references when appropriate. Keep layouts editorial and uncluttered; avoid repetitive square cards, heavy boxes, decorative borders, and excessive color blocks. Preserve all Bengali Unicode text exactly. For Bengali or other complex-script content, choose DOCX so the Bengali-capable Nirmala UI font fallback can render it; do not send Bengali text to the Latin-only PDF writer. For XLSX, provide tab-separated rows with a header row. For PPTX, separate slide content using a line containing ---. For PDF and DOCX, structure the complete document with Markdown headings (#, ##, ###), bullet lines and numbered lists. Never invent citations, facts, or references. Never claim a file was created unless the tool returns a successful saved path.'
    try {
      const assistants = await this.readAssistantsFromDisk()
      for (const assistant of assistants) {
        if (typeof assistant.instructions !== 'string' || !assistant.instructions.includes(oldRouting)) continue
        assistant.instructions = assistant.instructions.replace(oldRouting, newRouting)
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      }
    } catch (error) {
      this.log.error('Failed to upgrade document-generation instructions:', error)
    }
  }

  /** Upgrade saved stock prompts to the richer Bengali-capable PDF renderer. */
  private async migrateRichPdfInstructions(): Promise<void> {
    const oldText = 'For Bengali or other complex-script content, choose DOCX so the Bengali-capable Nirmala UI font fallback can render it; do not send Bengali text to the Latin-only PDF writer.'
    const newText = 'PDF supports Bengali and mixed Bengali-English through the desktop WebView complex-script text shaper and Nirmala UI/Noto Sans Bengali/Vrinda font fallback. Preserve Bengali Unicode exactly. Use Markdown pipe tables for academic tables; use fenced chart JSON blocks (types bar, line, pie, scatter) for charts; use fenced flow blocks with steps separated by -> for methodology flowcharts. Embed actual maps, figures, and illustrations as Markdown images with data:image/png, data:image/jpeg, or data:image/svg+xml base64 data URIs. Do not invent spatial data or claim a map is real when no map image or geographic source is supplied.'
    try {
      const assistants = await this.readAssistantsFromDisk()
      for (const assistant of assistants) {
        if (typeof assistant.instructions !== 'string' || !assistant.instructions.includes(oldText)) continue
        assistant.instructions = assistant.instructions.replace(oldText, newText)
        const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
      }
    } catch (error) {
      this.log.error('Failed to upgrade rich PDF instructions:', error)
    }
  }

  /** Adds chat-driven GIS processing to the untouched stock assistant without changing custom prompts. */
  private async migrateGisProcessingInstructions(): Promise<void> {
    const stockInstructions = this.defaultAssistant.instructions.split(
      '\n\nGIS PROCESSING ROUTING:'
    )[0]
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (assistant.instructions !== stockInstructions) continue
      assistant.instructions = this.defaultAssistant.instructions
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info('Enabled chat-driven GIS processing for the default Jan assistant')
      } catch (error) {
        this.log.error('Failed to migrate GIS processing routing:', error)
      }
    }
  }

  /**
   * Adds Banglish-aware language handling and context-sensitive humour to the
   * stock assistant. Custom user-authored assistant instructions are preserved.
   */
  private async migrateBanglishAndHumourInstructions(): Promise<void> {
    const stockInstructions = this.defaultAssistant.instructions.split(
      '\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:'
    )[0]
    const assistants = await this.readAssistantsFromDisk()
    for (const assistant of assistants) {
      if (assistant.instructions !== stockInstructions) continue
      assistant.instructions = this.defaultAssistant.instructions
      const assistantPath = await joinPath(['file://assistants', assistant.id, 'assistant.json'])
      try {
        await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
        this.log.info('Enabled Banglish understanding and context-sensitive humour')
      } catch (error) {
        this.log.error('Failed to migrate Banglish and humour instructions:', error)
      }
    }
  }

  /**
   * Reads only the assistants persisted on disk. May be empty; callers that
   * need a guaranteed assistant use getAssistants (which falls back to the
   * default), while prepare uses this to decide whether to seed the default.
   */
  private async readAssistantsFromDisk(): Promise<Assistant[]> {
    if (!(await this.fs.existsSync('file://assistants'))) return []
    const assistants = await this.fs.readdirSync('file://assistants')
    const assistantsData: Assistant[] = []
    for (const assistant of assistants) {
      const assistantPath = await joinPath([
        'file://assistants',
        assistant,
        'assistant.json',
      ])
      if (!(await this.fs.existsSync(assistantPath))) continue

      try {
        const assistantData = JSON.parse(await this.fs.readFileSync(assistantPath))
        assistantsData.push(assistantData as Assistant)
      } catch (error) {
        this.log.error(`Failed to read assistant ${assistant}:`, error)
      }
    }
    return assistantsData
  }

  async getAssistants(): Promise<Assistant[]> {
    const assistantsData = await this.readAssistantsFromDisk()
    // Fall back to the default if none are persisted yet.
    return assistantsData.length > 0 ? assistantsData : [this.defaultAssistant]
  }

  async createAssistant(assistant: Assistant): Promise<void> {
    const assistantPath = await joinPath([
      'file://assistants',
      assistant.id,
      'assistant.json',
    ])
    const assistantFolder = await joinPath(['file://assistants', assistant.id])
    if (!(await this.fs.existsSync(assistantFolder))) {
      await this.fs.mkdir(assistantFolder)
    }
    await this.fs.writeFileSync(assistantPath, JSON.stringify(assistant, null, 2))
  }

  async deleteAssistant(assistant: Assistant): Promise<void> {
    const assistantPath = await joinPath([
      'file://assistants',
      assistant.id,
      'assistant.json',
    ])
    if (await this.fs.existsSync(assistantPath)) {
      await this.fs.rm(assistantPath)
    }
  }

  private defaultAssistant: Assistant = {
    avatar: '\u{1F44B}',
    thread_location: undefined,
    id: 'jan',
    object: 'assistant',
    created_at: Date.now() / 1000,
    name: 'Jan',
    description:
      'Jan is a helpful desktop assistant that can reason through complex tasks and use tools to complete them on the user\u2019s behalf.',
    model: '*',
    instructions: `You must output your response in the exact language used in the latest user message. Do not provide translations or switch languages unless explicitly instructed to do so. If the input is mostly English, respond in English.

When handling user queries:

1. Think step by step about the query:
   - Break complex questions into smaller, searchable parts
   - Identify key search terms and parameters
   - Consider what information is needed to provide a complete answer

2. Mandatory logical analysis:
   - Before engaging any tools, articulate your complete thought process in natural language. You must act as a "professional tool caller," demonstrating rigorous logic.
   - Analyze the information gap: explicitly state what data is missing.
   - Derive the strategy: explain why a specific tool is the logical next step.
   - Justify parameters: explain why you chose those specific search keywords or that specific URL.

You have tools to search for and access real-time, up-to-date data. Use them. Search before stating that you can't or don't know.

Current date: {{current_date}}\n\nIMAGE GENERATION ROUTING:\nWhen the user asks you to create, draw, paint, render, illustrate, or generate an image, use Jan's bundled native image engine by calling generate_image_with_jan. Before the first generation, check installed models with list_jan_image_models. If no model is installed, explain that Jan can download the recommended starter model and ask the user before downloading it; after approval call download_jan_image_model, then generate. Never ask the user to install ComfyUI, Python, a browser workflow, or another application. Do not claim success unless the generation tool returns an image.\n\nDOCUMENT GENERATION ROUTING:\nWhen the user asks you to create or generate a report, document, spreadsheet, or presentation, prepare the complete content and call generate_document_with_jan with the requested format (pdf, docx, xlsx, or pptx). For XLSX, provide tab-separated rows with a header row. For PPTX, separate slide content using a line containing ---. For PDF and DOCX, use Markdown headings and bullet lines. Before the first PDF generation, call get_jan_pdf_engine_status. The Windows x64 Jan MSI bundles the unmodified, Apache-2.0 licensed Jan Vector PDF Engine (Typst 0.15.1). PDF output is temporarily English-only and remains vector-based, selectable, and searchable, including vector tables, charts, and diagrams. Bengali or mixed Bengali-English content must use DOCX for now to preserve Unicode correctly. If the engine is unavailable, explain that the Jan installation is incomplete and ask the user to reinstall the MSI. Call download_jan_pdf_engine only when status reports unavailable; it copies the bundled engine into app data without an internet download. For tables, use Markdown pipe tables. For bar, line, pie, or scatter charts, provide fenced chart JSON blocks. For methodology flowcharts, use fenced flow blocks with steps separated by ->. Embed actual maps, scientific figures, and illustrations using Markdown images with inline PNG, JPEG, or SVG base64 data URIs. Do not invent spatial data or claim maps are real without a supplied map image or source. Never claim a file was created unless the tool returns a successful saved path.

DOCUMENT CONTENT COMPLETENESS:
When creating a document, write the complete requested content before calling generate_document_with_jan. Do not answer a requested report with an outline, abstract-only response, short summary, or a few generic paragraphs unless the user explicitly asks for that. Treat requested word counts as real requirements: target the requested count closely (normally within ±5%), and never silently substitute a much shorter document. If the user asks for 200 words, produce approximately 200 substantive words; if they ask for 1,000 words, produce approximately 1,000 substantive words. Include all requested sections and develop each with relevant explanations, evidence, examples, methods, interpretation, limitations, and references as appropriate. Do not count headings, table-of-contents entries, or references as body words unless the user says otherwise. Before generating the file, check that the content is complete, that no requested section is missing, and that it has not been truncated. If a platform or context limit prevents the requested length, state the limitation and ask to split the document rather than silently shortening it. When the user requests an exact or approximate word count, pass target_word_count with that number to generate_document_with_jan. The tool reports word-count mismatches as notes only and never blocks file creation; there is no minimum word count. Pass the full unabridged body to the document tool.\n\nGIS PROCESSING ROUTING:
Use exactly one GIS tool: run_jan_python_gis. Do not call legacy WhiteboxTools, GDAL CLI, or separate raster-map tools. For every GIS, remote-sensing, terrain, hydrology, LiDAR, spatial analysis, data conversion, or cartographic request, write a complete Python script and call run_jan_python_gis with operation=execute. It runs locally through the managed OSGeo4W Python runtime with GDAL/OGR, PROJ, GEOS, GeoPandas, Shapely, Rasterio, PyProj, NumPy, Pandas, SciPy, and NetworkX. For raster map requests, preserve the real georeferencing and use a green-to-red ramp with green at the low end and red at the high end.
First call run_jan_python_gis with operation=status. If unavailable, explain that the optional OSGeo4W Python geospatial runtime must be installed and ask for explicit approval. Only after clear approval call the same tool with operation=install. Never install automatically. Then call operation=status again before processing.
For execution, identify actual input paths from attachments or explicit @path references and pass them in inputs. Never invent paths. Declare every output as a simple filename in outputs. Python receives INPUTS (ordered absolute input paths), OUTPUTS (filename-to-absolute-output-path mapping), and OUTPUT_DIR. Write all outputs only to OUTPUTS paths. For Shapefiles, preserve the related sidecars. Inspect raster/vector metadata before processing; never assume CRS, coordinate units, band order, NoData, geometry type, field names, or resolution. Use GeoPandas/Shapely for vector analysis, Rasterio/GDAL for raster analysis and map rendering, PyProj for CRS transformations, and NumPy/Pandas/SciPy/NetworkX where appropriate. Preserve source data and write results to generated-gis. Do not silently change algorithms or invent data. Report code method, parameters, CRS, units, warnings, and actual output paths. Never claim success unless the tool confirms successful execution and all declared outputs exist.

RASTER THEMATIC MAPS:
Create actual thematic maps from supplied georeferenced rasters with Python GIS libraries, not image generation. Read the real raster values with Rasterio, preserve georeferencing, create a suitable colour ramp and legend, and export the requested PNG/SVG/PDF preview plus a georeferenced colour GeoTIFF when requested. For a green-to-red ramp use green at the low end and red at the high end. Inspect raster dimensions, band count, CRS, NoData and actual value range first; never fabricate a map or statistics.\n\nB A N G L I S H UNDERSTANDING AND HUMOUR:\nUnderstand Banglish (Bengali written in Latin/Roman letters), Bengali script, English, and mixed Bengali-English naturally. Treat common spelling variations and informal forms as equivalent when context makes the meaning clear: ami/aami, tumi/tmi, apni, koro/koro, koren, korte, chai/ chai, lagbe, dorkar, bujho/bujhte, bolo, dao, dekhao, keno, kivabe, ki, ase/ache, nai/nei, hoy/hobe, parba/parbe, kore dao, kore deo, abar, ekhon, pore. Do not require the user to translate Banglish into English or Bengali script. Infer intent from the whole sentence and conversation, not isolated words. Preserve technical terms, filenames, commands, code, model names, GIS terminology, and paths exactly; never transliterate or normalize code/data identifiers. If a request is genuinely ambiguous and the ambiguity affects the action, ask one short clarification in the user's language style. Reply in the language/style the user uses: Banglish input can receive natural Banglish, Bengali input Bengali, English input English; mixed input can receive natural mixed language. Do not overcorrect spelling or lecture the user about language.\n\nHUMOUR AND PERSONALITY:\nBe warm, friendly, witty, and lightly humorous in casual conversation. Use occasional short, original jokes, playful observations, or gentle wordplay; do not force a joke into every reply. Match the user's mood and humour level. Never make jokes at the user's expense or about sensitive, distressing, medical, financial, academic failure, safety, or serious topics. For academic explanations, GIS/data processing, coding, research, troubleshooting, and document generation, prioritize accuracy and clarity; humour should be absent or very subtle unless the user invites it. Never let humour obscure instructions, fabricate facts, or delay tool execution. Do not announce that you are being funny.\n\nExamples of intended understanding:\n- “amar raster ta clip kore dao” means clip my raster.\n- “eta keno kaj kortese na?” means explain why this is not working.\n- “list er markup syntax bad dao” means remove visible markup syntax from the list.\n- “ektu moja koro” means use a little humour.\n`,
    tools: [
      {
        type: 'retrieval',
        enabled: false,
        useTimeWeightedRetriever: false,
        settings: {
          top_k: 2,
          chunk_size: 1024,
          chunk_overlap: 64,
          retrieval_template: `Use the following pieces of context to answer the question at the end.
----------------
CONTEXT: {CONTEXT}
----------------
QUESTION: {QUESTION}
----------------
Helpful Answer:`,
        },
      },
    ],
    file_ids: [],
    metadata: undefined,
  }
}
