import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'

type JsonObject = Record<string, unknown>
type ToolProperty = Record<string, any>

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function success(text: string): MCPToolCallResult {
  return { error: '', content: [{ type: 'text', text }] }
}

function failure(error: unknown, fallback: string): MCPToolCallResult {
  const message = error instanceof Error ? error.message : String(error || fallback)
  return { error: message, content: [{ type: 'text', text: message }] }
}

function register(
  ctx: InternalExtensionContext,
  name: string,
  description: string,
  properties: Record<string, ToolProperty>,
  required: string[],
  call: (args: unknown) => Promise<MCPToolCallResult>
): void {
  const tool: MCPTool = {
    name,
    description,
    inputSchema: { type: 'object', properties, required },
    server: RAG_INTERNAL_SERVER,
  }
  ctx.subscriptions.add(ctx.internal.tools.register({
    name,
    definition: () => tool,
    call,
  }))
}

async function engineStatus(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const status = await ctx.internal.nativeCommands.invoke<JsonObject>('gis_engine_status')
    return success(JSON.stringify(status, null, 2))
  } catch (error) {
    return failure(error, 'Could not read GIS engine status.')
  }
}

async function downloadEngine(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('download_gis_engine')
    return success(JSON.stringify(result, null, 2))
  } catch (error) {
    ctx.log.error('[Jan GIS Engine] installation failed:', error)
    return failure(error, 'Could not install WhiteboxTools.')
  }
}

async function listTools(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('list_gis_tools')
    const tools = typeof result.tools === 'string' ? result.tools : JSON.stringify(result, null, 2)
    return success('WhiteboxTools available tools:\n' + tools)
  } catch (error) {
    return failure(error, 'Could not list GIS tools.')
  }
}

async function toolHelp(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = object(input)
  const toolName = typeof args?.tool_name === 'string' ? args.tool_name.trim() : ''
  if (!toolName || !/^[A-Za-z0-9]{1,100}$/.test(toolName)) {
    return failure('Provide an exact WhiteboxTools tool_name from list_jan_gis_tools.', 'Invalid tool name.')
  }
  try {
    const help = await ctx.internal.nativeCommands.invoke<string>('gis_tool_help', { toolName })
    return success(help)
  } catch (error) {
    return failure(error, 'Could not retrieve GIS tool help.')
  }
}

async function runTool(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = object(input)
  const toolName = typeof args?.tool_name === 'string' ? args.tool_name.trim() : ''
  const parameters = object(args?.parameters)
  if (!toolName || !/^[A-Za-z0-9]{1,100}$/.test(toolName) || !parameters) {
    return failure(
      'Provide tool_name and a parameters object. Use list_jan_gis_tools and get_jan_gis_tool_help first.',
      'Invalid GIS operation.'
    )
  }
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('run_gis_tool', { toolName, parameters })
    const outputFiles = Array.isArray(result.output_files)
      ? result.output_files.filter((path): path is string => typeof path === 'string')
      : []
    const details = [
      'GIS processing completed locally with WhiteboxTools.',
      'Tool: ' + String(result.tool ?? toolName),
      'Inputs: ' + (Array.isArray(result.inputs) ? result.inputs.join(', ') : 'not reported'),
      outputFiles.length ? 'Output files:\n' + outputFiles.map(path => '- ' + path).join('\n') :
        'No output files were reported; review the tool log below.',
      'Output folder: ' + String(result.output_directory ?? ''),
      typeof result.stdout === 'string' && result.stdout ? 'Engine log:\n' + result.stdout.slice(0, 10000) : '',
      typeof result.stderr === 'string' && result.stderr ? 'Engine messages:\n' + result.stderr.slice(0, 3000) : '',
    ].filter(Boolean)
    return success(details.join('\n\n'))
  } catch (error) {
    ctx.log.error('[Jan GIS Engine] processing failed:', error)
    return failure(error, 'GIS processing failed.')
  }
}


async function nativeEngineStatus(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('gis_native_status')
    return success(JSON.stringify(result, null, 2))
  } catch (error) {
    return failure(error, 'Could not read the OSGeo4W GIS engine status.')
  }
}

async function installNativeEngine(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('install_gis_native_engine')
    return success(JSON.stringify(result, null, 2))
  } catch (error) {
    ctx.log.error('[Jan OSGeo4W GIS Engine] installation failed:', error)
    return failure(error, 'Could not install the OSGeo4W GIS engine.')
  }
}

async function listNativeTools(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('list_gis_native_tools')
    return success(JSON.stringify(result, null, 2))
  } catch (error) {
    return failure(error, 'Could not list GDAL/OGR/PROJ tools.')
  }
}

async function runNativeTool(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = object(input)
  const toolName = typeof args?.tool_name === 'string' ? args.tool_name.trim() : ''
  const commandArgs = Array.isArray(args?.arguments) ? args.arguments : []
  const inputs = Array.isArray(args?.inputs) ? args.inputs : []
  const outputs = Array.isArray(args?.outputs) ? args.outputs : []
  if (!toolName || !commandArgs.every(value => typeof value === 'string') ||
      !inputs.every(value => typeof value === 'string') ||
      !outputs.every(value => typeof value === 'string')) {
    return failure('Provide tool_name, arguments, inputs, and outputs arrays. Use list_jan_gis_native_tools for the supported command list and placeholder examples.', 'Invalid native GIS operation.')
  }
  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('run_gis_native_tool', {
      toolName,
      arguments: commandArgs,
      inputs,
      outputs,
    })
    const outputFiles = Array.isArray(result.output_files)
      ? result.output_files.filter((path): path is string => typeof path === 'string')
      : []
    const details = [
      'GIS processing completed locally with the OSGeo4W GDAL/OGR/PROJ engine.',
      'Tool: ' + String(result.tool ?? toolName),
      'Inputs: ' + (Array.isArray(result.inputs) ? result.inputs.join(', ') : 'not reported'),
      outputFiles.length ? 'Output files:\n' + outputFiles.map(path => '- ' + path).join('\n') : 'No output files were reported.',
      'Output folder: ' + String(result.output_directory ?? ''),
      typeof result.stdout === 'string' && result.stdout ? 'Engine output:\n' + result.stdout.slice(0, 12000) : '',
      typeof result.stderr === 'string' && result.stderr ? 'Engine messages:\n' + result.stderr.slice(0, 4000) : '',
    ].filter(Boolean)
    return success(details.join('\n\n'))
  } catch (error) {
    ctx.log.error('[Jan OSGeo4W GIS Engine] processing failed:', error)
    return failure(error, 'Native GIS processing failed.')
  }
}

async function createRasterThematicMap(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = object(input)
  const inputPath = typeof args?.input_path === 'string' ? args.input_path.trim() : ''
  const title = typeof args?.title === 'string' ? args.title.trim() : undefined
  const minimum = args?.minimum
  const maximum = args?.maximum

  if (!inputPath || !/^(?:[A-Za-z]:\\|\\\\)/.test(inputPath)) {
    return failure(
      'Provide the absolute path of the attached or user-selected single-band GeoTIFF. Never invent a path.',
      'Invalid raster input path.'
    )
  }
  if ((minimum !== undefined && (typeof minimum !== 'number' || !Number.isFinite(minimum))) ||
      (maximum !== undefined && (typeof maximum !== 'number' || !Number.isFinite(maximum))) ||
      ((minimum === undefined) !== (maximum === undefined)) ||
      (typeof minimum === 'number' && typeof maximum === 'number' && minimum >= maximum)) {
    return failure(
      'minimum and maximum must either both be omitted for an automatic data stretch or both be finite numbers with minimum smaller than maximum.',
      'Invalid raster stretch.'
    )
  }

  try {
    const result = await ctx.internal.nativeCommands.invoke<JsonObject>('render_raster_thematic_map', {
      inputPath,
      title,
      minimum,
      maximum,
    })
    const mapPath = typeof result.map_svg === 'string' ? result.map_svg : ''
    const previewPath = typeof result.preview_png === 'string' ? result.preview_png : ''
    const colorizedPath = typeof result.colorized_geotiff === 'string' ? result.colorized_geotiff : ''
    if (result.success !== true || !mapPath || !previewPath || !colorizedPath) {
      return failure('The GIS renderer did not confirm all expected map outputs. No map is being reported as complete.', 'Raster map generation failed.')
    }

    const mapUrl = ctx.internal.nativeCommands.convertFileSrc(mapPath)
    const metadata = [
      'Raster thematic map rendered locally from the source GeoTIFF pixel values with GDAL (not AI-generated).',
      'Colour ramp: ' + String(result.palette ?? 'green to red') + '.',
      'Data stretch: ' + String(result.minimum) + ' to ' + String(result.maximum) + '.',
      'Raster: ' + String(result.width) + ' × ' + String(result.height) + ' pixels.',
      'CRS: ' + String(result.crs ?? 'not reported') + '.',
      '',
      '![Raster thematic map](' + mapUrl + ')',
      '',
      'Output files:',
      '- Map layout (SVG): ' + mapPath,
      '- Raster preview (PNG): ' + previewPath,
      '- Georeferenced colour GeoTIFF: ' + colorizedPath,
    ]
    return success(metadata.join('\n'))
  } catch (error) {
    ctx.log.error('[Jan Raster Map Renderer] rendering failed:', error)
    return failure(error, 'Could not render the raster thematic map.')
  }
}

export function registerGisProcessingTools(ctx: InternalExtensionContext): void {
  register(
    ctx,
    'get_jan_gis_engine_status',
    'Check whether Jan’s optional local GIS processing engine (WhiteboxTools 2.4.0) is installed. It runs locally and does not create a separate GIS workspace UI.',
    {},
    [],
    () => engineStatus(ctx)
  )

  register(
    ctx,
    'download_jan_gis_engine',
    'Install Jan’s optional GIS processing engine after the user explicitly approves the download. Downloads the official Windows x64 WhiteboxTools archive, verifies its SHA-256 checksum, and extracts it into Jan’s own application data folder. Do not call without user permission.',
    {},
    [],
    () => downloadEngine(ctx)
  )

  register(
    ctx,
    'list_jan_gis_tools',
    'List the exact geoprocessing tools provided by the installed WhiteboxTools engine. Call this before choosing a GIS operation; the result contains the engine’s supported tool names.',
    {},
    [],
    () => listTools(ctx)
  )

  register(
    ctx,
    'get_jan_gis_tool_help',
    'Get the exact parameter names, defaults, and requirements for one WhiteboxTools operation. Use a tool_name copied from list_jan_gis_tools.',
    {
      tool_name: { type: 'string', description: 'Exact tool name returned by list_jan_gis_tools.' },
    },
    ['tool_name'],
    (args) => toolHelp(ctx, args)
  )

  register(
    ctx,
    'get_jan_gis_native_engine_status',
    'Check Jan’s managed OSGeo4W engine. It provides GDAL raster processing, OGR vector data conversion and geometry operations, PROJ coordinate reference system tools, and GEOS-backed geometry support.',
    {},
    [],
    () => nativeEngineStatus(ctx)
  )

  register(
    ctx,
    'install_jan_gis_native_engine',
    'Install the official OSGeo4W Windows x64 command-line geospatial stack into Jan’s application data folder (GDAL/OGR, PROJ, GEOS and GRASS dependencies). This downloads a substantial optional engine. Ask the user for explicit approval before installing; do not install automatically.',
    {},
    [],
    () => installNativeEngine(ctx)
  )

  register(
    ctx,
    'list_jan_gis_native_tools',
    'List the exact GDAL/OGR/PROJ commands currently available in Jan’s managed OSGeo4W engine, with safe file-placeholder examples. Use this before running a native GIS command.',
    {},
    [],
    () => listNativeTools(ctx)
  )

  register(
    ctx,
    'create_jan_raster_thematic_map',
    'Create a real cartographic map from a user-authorized, georeferenced, single-band continuous GeoTIFF using GDAL pixel values. This is the required tool for requests such as NDVI/LST/NDWI/NDBI raster thematic maps, colour ramps, legends, and map layouts. The default low-to-high ramp is green → light green → yellow → orange → red. It produces a map-layout SVG with embedded raster preview, a PNG preview, and a georeferenced colour GeoTIFF. It does not use image generation. Do not use this tool for multi-band imagery or non-georeferenced rasters.',
    {
      input_path: { type: 'string', description: 'Absolute path of the actual attached or explicitly selected single-band GeoTIFF. Never invent a path.' },
      title: { type: 'string', description: 'Optional map title. Defaults to the raster filename plus “Thematic Map”.' },
      minimum: { type: 'number', description: 'Optional map stretch minimum. Must be supplied together with maximum; otherwise the source raster statistics are used.' },
      maximum: { type: 'number', description: 'Optional map stretch maximum. Must be supplied together with minimum; otherwise the source raster statistics are used.' },
    },
    ['input_path'],
    (args) => createRasterThematicMap(ctx, args)
  )

  register(
    ctx,
    'run_jan_gis_native_tool',
    'Run an allow-listed GDAL/OGR/PROJ command locally. Allowed commands include gdalinfo, gdal_create, gdal_translate, gdalwarp, gdal_rasterize, gdaladdo, gdal_grid, gdaltransform, gdaldem, gdalbuildvrt, gdal_contour, ogrinfo, ogr2ogr, gdalsrsinfo, and projinfo. Supply file paths only through {input:0}, {input:1}, {output:0} placeholders; inputs must be absolute paths explicitly attached/selected or referenced with @path. outputs are simple filenames such as slope.tif or result.gpkg and are written into Jan’s generated-gis folder. Use the command’s documented arguments; do not invent CRS, units, fields, or files. For geometry operations use OGR/SQLite SQL functions backed by GEOS where supported by the installed build. Never use arbitrary shell commands.',
    {
      tool_name: { type: 'string', description: 'Exact command name from list_jan_gis_native_tools.' },
      arguments: { type: 'array', items: { type: 'string' }, description: 'Command-line arguments as separate strings. Use {input:N} and {output:N} placeholders for paths.' },
      inputs: { type: 'array', items: { type: 'string' }, description: 'Absolute, user-authorized input file paths in placeholder order.' },
      outputs: { type: 'array', items: { type: 'string' }, description: 'Safe output filenames in placeholder order; files are saved under Jan generated-gis.' },
    },
    ['tool_name', 'arguments', 'inputs', 'outputs'],
    (args) => runNativeTool(ctx, args)
  )

  register(
    ctx,
    'run_jan_gis_tool',
    'Run one installed WhiteboxTools geospatial operation locally on user-supplied data. Use only exact tool names from list_jan_gis_tools and parameter names from get_jan_gis_tool_help. Put file paths in the tool’s documented input parameters, and use output/output_file/output_raster/output_vector/out_file as a filename only (not a path); Jan redirects outputs into its generated-gis folder. Input paths must be absolute and user-authorized through an attachment/file picker or @path reference. Supported input formats in this engine: ESRI Shapefile (.shp with its .shx/.dbf/.prj sidecars in the same folder), GeoTIFF (.tif/.tiff), Whitebox raster (.dep), CSV only for tools that support CSV, and LiDAR (.las/.laz). GeoPackage, GeoJSON, Excel, and arbitrary formats are not directly supported by this WhiteboxTools 2.4 backend; do not pretend otherwise. Do not invent CRS, units, fields, or file paths.',
    {
      tool_name: { type: 'string', description: 'Exact WhiteboxTools tool name.' },
      parameters: {
        type: 'object',
        description: 'JSON object of the documented WhiteboxTools parameters. File input values must be absolute paths; output values must be simple filenames such as slope.tif.',
        additionalProperties: {
          anyOf: [
            { type: 'string' },
            { type: 'number' },
            { type: 'boolean' },
            { type: 'null' },
          ],
        },
      },
    },
    ['tool_name', 'parameters'],
    (args) => runTool(ctx, args)
  )
}
