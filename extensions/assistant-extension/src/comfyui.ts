import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'

const GENERATE_TOOL = 'generate_image_with_jan'
const LIST_TOOL = 'list_jan_image_models'
const DOWNLOAD_TOOL = 'download_jan_image_model'
const STATUS_TOOL = 'get_jan_image_engine_status'
const MAX_PROMPT_LENGTH = 12000

type JsonObject = Record<string, unknown>
type ToolProperty = {
  type: 'string' | 'integer' | 'number'
  description?: string
  minimum?: number
  maximum?: number
  enum?: string[]
}

interface GenerateArgs {
  prompt: string
  negative_prompt?: string
  width?: number
  height?: number
  steps?: number
  cfg_scale?: number
  seed?: number
  model_file?: string
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function parseGenerateArgs(input: unknown): GenerateArgs | undefined {
  const args = asObject(input)
  if (!args || typeof args.prompt !== 'string') return undefined
  const prompt = args.prompt.trim()
  if (!prompt || prompt.length > MAX_PROMPT_LENGTH) return undefined
  if (args.negative_prompt !== undefined && typeof args.negative_prompt !== 'string') return undefined
  if (args.model_file !== undefined && typeof args.model_file !== 'string') return undefined
  return {
    prompt,
    negative_prompt: typeof args.negative_prompt === 'string' ? args.negative_prompt : '',
    width: boundedInteger(args.width, 512, 256, 1024),
    height: boundedInteger(args.height, 512, 256, 1024),
    steps: boundedInteger(args.steps, 24, 1, 60),
    cfg_scale: typeof args.cfg_scale === 'number' && Number.isFinite(args.cfg_scale)
      ? Math.max(1, Math.min(20, args.cfg_scale))
      : 7,
    seed: boundedInteger(args.seed, -1, -1, 2147483647),
    model_file: typeof args.model_file === 'string' ? args.model_file.trim() : undefined,
  }
}

async function generateWithJan(
  ctx: InternalExtensionContext,
  input: unknown
): Promise<MCPToolCallResult> {
  const args = parseGenerateArgs(input)
  if (!args) {
    const message = 'Expected a non-empty prompt plus optional negative_prompt, width, height, steps, cfg_scale, seed and model_file.'
    return { error: message, content: [{ type: 'text', text: message }] }
  }

  try {
    const configuredModel = await ctx.settings.get('image_default_model')
    const modelFile = args.model_file || (typeof configuredModel === 'string' ? configuredModel.trim() : '')
    const path = await ctx.internal.nativeCommands.invoke<string>('generate_image', {
      prompt: args.prompt,
      negativePrompt: args.negative_prompt ?? '',
      modelFile: modelFile || undefined,
      width: args.width,
      height: args.height,
      steps: args.steps,
      cfgScale: args.cfg_scale,
      seed: args.seed,
    })
    const imageUrl = ctx.internal.nativeCommands.convertFileSrc(path)
    return {
      error: '',
      content: [{
        type: 'text',
        text: 'Generated locally with Jan’s built-in image engine.\n\n![Generated image](' + imageUrl + ')\n\nSaved to: ' + path,
      }],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('[Jan Image Engine] generation failed:', message)
    return {
      error: message,
      content: [{ type: 'text', text: 'Jan image generation failed: ' + message }],
    }
  }
}

async function listModels(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const [models, status] = await Promise.all([
      ctx.internal.nativeCommands.invoke<unknown[]>('list_image_models'),
      ctx.internal.nativeCommands.invoke<JsonObject>('image_engine_status'),
    ])
    const rows = (models ?? []).map((item) => {
      const model = asObject(item) ?? {}
      return '- ' + String(model.name ?? model.filename ?? 'Unknown model') +
        ' (' + String(model.format ?? 'unknown') + ', ' +
        (model.installed ? 'installed' : 'not installed') + ')'
    })
    const message = [
      'Jan image engine: ' + (status.available ? 'ready' : 'missing from this installation'),
      'Models folder: ' + String(status.modelsDirectory ?? 'unknown'),
      rows.length ? 'Installed image models:\n' + rows.join('\n') : 'No image models are installed yet.',
      'To install Stable Diffusion 1.5 use model_id "sd15-fp16"; to install the multi-file FLUX.1-schnell Q2_K profile use model_id "flux1-schnell-q2_k" for Schnell or "flux1-dev-q2_k" for Dev. FLUX.1-dev uses a non-commercial license; check its terms before use. FLUX downloads several GB of weights and text encoders.',
    ].join('\n\n')
    return { error: '', content: [{ type: 'text', text: message }] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: message, content: [{ type: 'text', text: message }] }
  }
}

async function downloadModel(ctx: InternalExtensionContext, input: unknown): Promise<MCPToolCallResult> {
  const args = asObject(input)
  const modelId = typeof args?.model_id === 'string' ? args.model_id : ''
  if (modelId !== 'sd15-fp16' && modelId !== 'flux1-schnell-q2_k' && modelId !== 'flux1-dev-q2_k') {
    const message = 'Available model IDs: "sd15-fp16", "flux1-schnell-q2_k", and "flux1-dev-q2_k".'
    return { error: message, content: [{ type: 'text', text: message }] }
  }
  try {
    const model = await ctx.internal.nativeCommands.invoke<JsonObject>('download_image_model', { modelId })
    return {
      error: '',
      content: [{
        type: 'text',
        text: 'Image model installed in Jan: ' + String(model.name ?? model.filename) +
          '\nFile: ' + String(model.filename) +
          '\nSize: ' + String(model.sizeBytes ?? 'unknown') + ' bytes',
      }],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: message, content: [{ type: 'text', text: 'Image model download failed: ' + message }] }
  }
}

async function imageEngineStatus(ctx: InternalExtensionContext): Promise<MCPToolCallResult> {
  try {
    const status = await ctx.internal.nativeCommands.invoke<JsonObject>('image_engine_status')
    return {
      error: '',
      content: [{
        type: 'text',
        text: [
          'Engine: ' + String(status.engine ?? 'unknown'),
          'Available: ' + (status.available ? 'yes' : 'no'),
          'Models directory: ' + String(status.modelsDirectory ?? ''),
          'Generated images directory: ' + String(status.outputDirectory ?? ''),
          status.available ? '' : 'Engine executable not found: ' + String(status.executable ?? ''),
        ].filter(Boolean).join('\n'),
      }],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: message, content: [{ type: 'text', text: message }] }
  }
}

function registerTool(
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

export function registerImageGenerationTools(ctx: InternalExtensionContext): void {
  registerTool(
    ctx,
    GENERATE_TOOL,
    'Generate an image locally using Jan’s bundled native image-generation engine. No ComfyUI, Python, browser, or external application is required. Use when the user asks to create, draw, paint, render, illustrate, or generate an image. A model must be downloaded into Jan first. Provide a detailed prompt and optional negative_prompt, width, height, steps, cfg_scale, seed, or model_file.',
    {
      prompt: { type: 'string', description: 'Detailed visual prompt.' },
      negative_prompt: { type: 'string', description: 'Optional content to avoid.' },
      width: { type: 'integer', minimum: 256, maximum: 1024, description: 'Output width; default 512.' },
      height: { type: 'integer', minimum: 256, maximum: 1024, description: 'Output height; default 512.' },
      steps: { type: 'integer', minimum: 1, maximum: 60, description: 'Sampling steps; default 24.' },
      cfg_scale: { type: 'number', minimum: 1, maximum: 20, description: 'Guidance scale; default 7.' },
      seed: { type: 'integer', minimum: -1, description: 'Random seed; -1 selects a random seed.' },
      model_file: { type: 'string', description: 'Optional exact model filename already installed in Jan.' },
    },
    ['prompt'],
    (args) => generateWithJan(ctx, args)
  )

  registerTool(
    ctx,
    LIST_TOOL,
    'List Jan’s curated image-model catalogue, including downloadable and installed models, plus locally imported files. Also check whether Jan’s bundled image engine is available.',
    {},
    [],
    () => listModels(ctx)
  )

  registerTool(
    ctx,
    DOWNLOAD_TOOL,
    'Download an image model into Jan’s own model folder. Call only when the user explicitly asks to install or download an image model. Available model IDs: sd15-fp16 (Stable Diffusion 1.5 FP16), flux1-schnell-q2_k (FLUX.1-schnell Q2_K), and flux1-dev-q2_k (FLUX.1-dev Q2_K; non-commercial license). Both FLUX profiles download the required FP8 T5, CLIP-L, and VAE components.',
    {
      model_id: { type: 'string', enum: ['sd15-fp16', 'flux1-schnell-q2_k', 'flux1-dev-q2_k'], description: 'Model identifier: sd15-fp16, flux1-schnell-q2_k, or flux1-dev-q2_k.' },
    },
    ['model_id'],
    (args) => downloadModel(ctx, args)
  )

  registerTool(
    ctx,
    STATUS_TOOL,
    'Check whether Jan’s built-in native image-generation engine is installed and show its model/output folders.',
    {},
    [],
    () => imageEngineStatus(ctx)
  )
}
