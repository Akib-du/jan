import { RAG_INTERNAL_SERVER, type InternalExtensionContext, type MCPTool, type MCPToolCallResult } from '@janhq/core'

// Raster attachments are routed directly to this executor by the chat attachment pipeline.
type JsonObject = Record<string, unknown>
function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
}
function result(text: string, error = ''): MCPToolCallResult {
  return { error, content: [{ type: 'text', text }] }
}
export function registerGisProcessingTools(ctx: InternalExtensionContext): void {
  const tool: MCPTool = {
    name: 'run_jan_python_gis',
    description: 'One general-purpose local Python GIS executor. Use operation=status to inspect the Python GIS runtime; operation=install only after the user explicitly approves installing the optional OSGeo4W Python geospatial stack; operation=execute to write Python code using GeoPandas, Shapely, Rasterio, GDAL/OGR, PyProj, NumPy, Pandas, SciPy and NetworkX. GeoTIFF/TIFF raster attachments bypass text indexing and are passed to this tool as local GIS inputs; inspect and process them directly with Rasterio/GDAL. For execute, pass actual user-authorized absolute input paths in inputs and simple output filenames in outputs. The code receives INPUTS (absolute paths), OUTPUTS (filename-to-absolute-output-path mapping), and OUTPUT_DIR. Write outputs only to OUTPUTS paths. Inputs are read-grant checked; outputs go to Jan generated-gis. Do not invent paths, CRS, units or data. The Python code runs locally on the user’s machine.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['status', 'install', 'execute'], description: 'status checks the runtime; install installs the optional packages after explicit user approval; execute runs Python GIS code.' },
        code: { type: 'string', description: 'Python source code. Available variables: INPUTS, OUTPUTS, OUTPUT_DIR.' },
        inputs: { type: 'array', items: { type: 'string' }, description: 'Absolute paths to user-attached/selected GIS files, in order.' },
        outputs: { type: 'array', items: { type: 'string' }, description: 'Output filenames only, e.g. clipped.gpkg, slope.tif, map.png.' }
      },
      required: ['operation']
    },
    server: RAG_INTERNAL_SERVER
  }
  ctx.subscriptions.add(ctx.internal.tools.register({
    name: 'run_jan_python_gis',
    definition: () => tool,
    call: async (input: unknown): Promise<MCPToolCallResult> => {
      const args = object(input)
      const operation = args?.operation
      try {
        if (operation === 'status') {
          const status = await ctx.internal.nativeCommands.invoke<JsonObject>('gis_python_status')
          return result(JSON.stringify(status, null, 2))
        }
        if (operation === 'install') {
          const installed = await ctx.internal.nativeCommands.invoke<JsonObject>('install_gis_native_engine')
          return result('Python GIS runtime installation result:\n' + JSON.stringify(installed, null, 2))
        }
        if (operation !== 'execute') return result('operation must be status, install, or execute.', 'Invalid GIS operation.')
        const code = typeof args?.code === 'string' ? args.code : ''
        const inputs = Array.isArray(args?.inputs) ? args.inputs : []
        const outputs = Array.isArray(args?.outputs) ? args.outputs : []
        if (!code.trim() || code.length > 262144) return result('Provide Python source code (maximum 256 KiB).', 'Invalid Python code.')
        if (!inputs.every(v => typeof v === 'string') || !outputs.every(v => typeof v === 'string')) return result('inputs and outputs must be arrays of strings.', 'Invalid file lists.')
        const executed = await ctx.internal.nativeCommands.invoke<JsonObject>('run_gis_python', { code, inputs, outputs })
        const files = Array.isArray(executed.output_files) ? executed.output_files.filter((v): v is string => typeof v === 'string') : []
        return result([
          'Python GIS processing completed locally.',
          'Python: ' + String(executed.python_version ?? 'OSGeo4W Python'),
          'Output directory: ' + String(executed.output_directory ?? ''),
          files.length ? 'Created output files:\n' + files.map(v => '- ' + v).join('\n') : 'No declared output files were created.',
          typeof executed.stdout === 'string' && executed.stdout ? 'Python output:\n' + executed.stdout.slice(0, 12000) : '',
          typeof executed.stderr === 'string' && executed.stderr ? 'Python warnings:\n' + executed.stderr.slice(0, 4000) : ''
        ].filter(Boolean).join('\n\n'))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.log.error('[Jan Python GIS] operation failed:', error)
        return result(message || 'Python GIS operation failed.', message || 'Python GIS operation failed.')
      }
    }
  }))
}
