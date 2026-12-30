import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'
import { invoke } from '@tauri-apps/api/core'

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

async function engineStatus(): Promise<MCPToolCallResult> {
  try {
    const status = await invoke<JsonObject>('gis_engine_status')
    return success(JSON.stringify(status, null, 2))
  } catch (error) {
    return failure(error, 'Could not read GIS engine status.')
  }
}

async function downloadEngine(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const result = await invoke<JsonObject>('download_gis_engine')
    return success(JSON.stringify(result, null, 2))
  } catch (error) {
    ctx.log.error('[Jan GIS Engine] installation failed:', error)
    return failure(error, 'Could not install WhiteboxTools.')
  }
}

async function listTools(): Promise<MCPToolCallResult> {
  try {
    const result = await invoke<JsonObject>('list_gis_tools')
    const tools = typeof result.tools === 'string' ? result.tools : JSON.stringify(result, null, 2)
    return success('WhiteboxTools available tools:\n' + tools)
  } catch (error) {
    return failure(error, 'Could not list GIS tools.')
  }
}

async function toolHelp(input: unknown): Promise<MCPToolCallResult> {
  const args = object(input)
  const toolName = typeof args?.tool_name === 'string' ? args.tool_name.trim() : ''
  if (!toolName || !/^[A-Za-z0-9]{1,100}$/.test(toolName)) {
    return failure('Provide an exact WhiteboxTools tool_name from list_jan_gis_tools.', 'Invalid tool name.')
  }
  try {
    const help = await invoke<string>('gis_tool_help', { toolName })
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
    const result = await invoke<JsonObject>('run_gis_tool', { toolName, parameters })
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

export function registerGisProcessingTools(ctx: InternalExtensionContext): void {
  register(
    ctx,
    'get_jan_gis_engine_status',
    'Check whether Jan’s optional local GIS processing engine (WhiteboxTools 2.4.0) is installed. It runs locally and does not create a separate GIS workspace UI.',
    {},
    [],
    () => engineStatus()
  )

  register(
    ctx,
    'download_jan_gis_engine',
    'Install Jan’s optional GIS processing engine after the user explicitly approves the download. Downloads the official Windows x64 WhiteboxTools archive (about 15 MB), verifies its SHA-256 checksum, and extracts it into Jan’s own application data folder. Do not call without user permission.',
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
    () => listTools()
  )

  register(
    ctx,
    'get_jan_gis_tool_help',
    'Get the exact parameter names, defaults, and requirements for one WhiteboxTools operation. Use a tool_name copied from list_jan_gis_tools.',
    {
      tool_name: { type: 'string', description: 'Exact tool name returned by list_jan_gis_tools.' },
    },
    ['tool_name'],
    (args) => toolHelp(args)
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
