import {
  RAG_INTERNAL_SERVER,
  type InternalExtensionContext,
  type MCPTool,
  type MCPToolCallResult,
} from '@janhq/core'

const TOOL_NAME = 'generate_image_with_comfyui'
const DEFAULT_BASE_URL = 'http://127.0.0.1:8188'
const MAX_PROMPT_LENGTH = 12000
const MAX_WORKFLOW_LENGTH = 1_000_000
const DEFAULT_TIMEOUT_MS = 180_000

type JsonObject = Record<string, unknown>

interface GenerateArgs {
  prompt: string
  negative_prompt?: string
  width?: number
  height?: number
  steps?: number
  seed?: number
  model?: string
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function imageDimension(value: unknown): number {
  const bounded = boundedInteger(value, 1024, 64, 2048)
  // ComfyUI latent-image nodes generally require dimensions divisible by 8.
  return Math.max(64, Math.min(2048, Math.round(bounded / 8) * 8))
}

function parseArgs(input: unknown): GenerateArgs | undefined {
  const args = asObject(input)
  if (!args || typeof args.prompt !== 'string') return undefined
  const prompt = args.prompt.trim()
  if (!prompt || prompt.length > MAX_PROMPT_LENGTH) return undefined
  if (args.negative_prompt !== undefined && typeof args.negative_prompt !== 'string') {
    return undefined
  }
  if (args.model !== undefined && typeof args.model !== 'string') return undefined
  return {
    prompt,
    negative_prompt: typeof args.negative_prompt === 'string' ? args.negative_prompt : '',
    width: imageDimension(args.width),
    height: imageDimension(args.height),
    steps: boundedInteger(args.steps, 24, 1, 100),
    seed: boundedInteger(args.seed, Math.floor(Math.random() * 2 ** 31), 0, 2 ** 31 - 1),
    model: typeof args.model === 'string' ? args.model.trim() : undefined,
  }
}

function loopbackBaseUrl(raw: unknown): URL {
  const url = new URL(typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_BASE_URL)
  const host = url.hostname.toLowerCase()
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host) ||
    url.username ||
    url.password
  ) {
    throw new Error('ComfyUI URL must be a local loopback address, for example http://127.0.0.1:8188')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  url.search = ''
  url.hash = ''
  return url
}

async function requestJson(
  ctx: InternalExtensionContext,
  base: URL,
  path: string,
  init?: RequestInit
): Promise<unknown> {
  const url = new URL(path.replace(/^\/+/, ''), base.href.replace(/\/$/, '') + '/')
  const response = await ctx.internal.loopbackFetch(url, init)
  const body = await response.text()
  if (!response.ok) {
    throw new Error(`ComfyUI returned HTTP ${response.status}: ${body.slice(0, 500)}`)
  }
  try {
    return JSON.parse(body)
  } catch {
    throw new Error(`ComfyUI returned invalid JSON from ${path}`)
  }
}

function defaultCheckpointWorkflow(
  args: GenerateArgs,
  model: string
): JsonObject {
  return {
    '4': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: model },
    },
    '5': {
      class_type: 'CLIPTextEncode',
      inputs: { text: args.prompt, clip: ['4', 1] },
    },
    '6': {
      class_type: 'CLIPTextEncode',
      inputs: { text: args.negative_prompt ?? '', clip: ['4', 1] },
    },
    '7': {
      class_type: 'EmptyLatentImage',
      inputs: { width: args.width, height: args.height, batch_size: 1 },
    },
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: args.seed,
        steps: args.steps,
        cfg: 7,
        sampler_name: 'dpmpp_2m',
        scheduler: 'karras',
        denoise: 1,
        model: ['4', 0],
        positive: ['5', 0],
        negative: ['6', 0],
        latent_image: ['7', 0],
      },
    },
    '8': {
      class_type: 'VAEDecode',
      inputs: { samples: ['3', 0], vae: ['4', 2] },
    },
    '9': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: 'Jan_ComfyUI', images: ['8', 0] },
    },
  }
}

function applyWorkflowVariables(value: unknown, variables: Record<string, string | number>): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => applyWorkflowVariables(entry, variables))
  }
  if (value !== null && typeof value === 'object') {
    const out: JsonObject = {}
    for (const [key, entry] of Object.entries(value as JsonObject)) {
      out[key] = applyWorkflowVariables(entry, variables)
    }
    return out
  }
  if (typeof value !== 'string') return value
  if (Object.prototype.hasOwnProperty.call(variables, value)) return variables[value]
  return value.replace(/\{\{(prompt|negative_prompt|seed|width|height|steps|model)\}\}/g, (_match, key: string) =>
    String(variables[`{{${key}}}`] ?? '')
  )
}

function outputImageLinks(base: URL, outputs: JsonObject): string[] {
  const links: string[] = []
  for (const key of Object.keys(outputs)) {
    const images = asObject(outputs[key])?.images
    if (!Array.isArray(images)) continue
    for (const image of images) {
      const item = asObject(image)
      if (!item || typeof item.filename !== 'string') continue
      const query = new URLSearchParams({
        filename: item.filename,
        subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
        type: typeof item.type === 'string' ? item.type : 'output',
      })
      links.push(new URL(`view?${query.toString()}`, base.href.replace(/\/$/, '') + '/').toString())
    }
  }
  return links
}

async function waitForImages(
  ctx: InternalExtensionContext,
  base: URL,
  promptId: string
): Promise<string[]> {
  const started = Date.now()
  while (Date.now() - started < DEFAULT_TIMEOUT_MS) {
    const history = asObject(await requestJson(ctx, base, `history/${encodeURIComponent(promptId)}`))
    const task = asObject(history?.[promptId])
    if (task) {
      const status = asObject(task.status)
      if (status?.status_str === 'error' || status?.completed === false && status?.messages) {
        throw new Error('ComfyUI reported that the image workflow failed. Check the ComfyUI console for node errors.')
      }
      const outputs = asObject(task.outputs)
      if (outputs) {
        const links = outputImageLinks(base, outputs)
        if (links.length) return links
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error('Timed out waiting for ComfyUI. The workflow may still be running; check its queue in ComfyUI.')
}

async function generate(
  ctx: InternalExtensionContext,
  input: unknown
): Promise<MCPToolCallResult> {
  const args = parseArgs(input)
  if (!args) {
    const message = 'Expected prompt plus optional negative_prompt, width, height, steps, seed and model.'
    return { error: message, content: [{ type: 'text', text: message }] }
  }

  try {
    const configuredUrl = await ctx.settings.get('comfyui_base_url')
    const configuredModel = await ctx.settings.get('comfyui_default_model')
    const configuredWorkflow = await ctx.settings.get('comfyui_api_workflow')
    const base = loopbackBaseUrl(configuredUrl)
    const system = await requestJson(ctx, base, 'system_stats')
    if (!asObject(system)) throw new Error('ComfyUI is not responding with a valid system status.')

    const workflowText = typeof configuredWorkflow === 'string' ? configuredWorkflow.trim() : ''
    let workflow: JsonObject
    const selectedModel = args.model || (typeof configuredModel === 'string' ? configuredModel.trim() : '')
    if (workflowText) {
      if (workflowText.length > MAX_WORKFLOW_LENGTH) {
        throw new Error('The configured ComfyUI API workflow is larger than 1 MB.')
      }
      const parsed = asObject(JSON.parse(workflowText))
      if (!parsed || Object.keys(parsed).length === 0) {
        throw new Error('The configured workflow must be a non-empty ComfyUI API-format JSON object.')
      }
      workflow = applyWorkflowVariables(parsed, {
        '{{prompt}}': args.prompt,
        '{{negative_prompt}}': args.negative_prompt ?? '',
        '{{seed}}': args.seed ?? 0,
        '{{width}}': args.width ?? 1024,
        '{{height}}': args.height ?? 1024,
        '{{steps}}': args.steps ?? 24,
        '{{model}}': selectedModel,
      }) as JsonObject
    } else {
      const objectInfo = asObject(await requestJson(ctx, base, 'object_info/CheckpointLoaderSimple'))
      const nodeInfo = asObject(objectInfo?.CheckpointLoaderSimple)
      const nodeInputs = asObject(nodeInfo?.input)
      const requiredInputs = asObject(nodeInputs?.required)
      const rawChoices = requiredInputs?.ckpt_name
      const choices =
        Array.isArray(rawChoices) && Array.isArray(rawChoices[0]) ? rawChoices[0] : []
      const models = choices.filter((choice): choice is string => typeof choice === 'string')
      if (models.length === 0) {
        throw new Error('No ComfyUI checkpoint is installed. Add an SD/SDXL checkpoint under ComfyUI/models/checkpoints, or configure an API-format workflow in Jan Settings > Extensions > Jan Assistant.')
      }
      const model = selectedModel || models[0]
      if (!models.includes(model)) {
        throw new Error(`Checkpoint "${model}" was not found in ComfyUI. Available models: ${models.slice(0, 12).join(', ')}`)
      }
      workflow = defaultCheckpointWorkflow(args, model)
    }

    const queued = asObject(await requestJson(ctx, base, 'prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow }),
    }))
    const promptId = typeof queued?.prompt_id === 'string' ? queued.prompt_id : ''
    if (!promptId) {
      const detail = JSON.stringify(queued?.node_errors ?? queued?.error ?? queued ?? {})
      throw new Error(`ComfyUI did not queue the workflow: ${detail.slice(0, 900)}`)
    }

    const images = await waitForImages(ctx, base, promptId)
    const markdown = images
      .map((url, index) => `![Generated image ${index + 1}](${url})`)
      .join('\n\n')
    return {
      error: '',
      content: [{
        type: 'text',
        text: `Generated with ComfyUI (job ${promptId}).\n\n${markdown}\n\n[Open image in ComfyUI](${images[0]})`,
      }],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.log.error('[ComfyUI] image generation failed:', message)
    return { error: message, content: [{ type: 'text', text: `ComfyUI image generation failed: ${message}` }] }
  }
}

export function registerComfyUITools(ctx: InternalExtensionContext): void {
  const tool: MCPTool = {
    name: TOOL_NAME,
    description:
      'Generate an image with the local ComfyUI image-generation backend. Call this tool whenever the user asks to create, draw, paint, render, illustrate, or generate an image,  Do not use it for questions merely discussing images. The image-generation model is run by ComfyUI; the current chat model should not pretend to create images itself. Provide a clear positive prompt and, when useful, negative_prompt, width, height, steps, seed, or model. Returns the generated image preview and a ComfyUI link.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed visual prompt for the image to generate.' },
        negative_prompt: { type: 'string', description: 'Optional things to avoid in the image.' },
        width: { type: 'integer', minimum: 64, maximum: 2048, description: 'Image width in pixels; default 1024.' },
        height: { type: 'integer', minimum: 64, maximum: 2048, description: 'Image height in pixels; default 1024.' },
        steps: { type: 'integer', minimum: 1, maximum: 100, description: 'Sampling steps; default 24.' },
        seed: { type: 'integer', minimum: 0, maximum: 2147483647, description: 'Optional fixed seed.' },
        model: { type: 'string', description: 'Optional ComfyUI checkpoint name, e.g. a file under models/checkpoints.' },
      },
      required: ['prompt'],
    },
    server: RAG_INTERNAL_SERVER,
  }
  ctx.subscriptions.add(ctx.internal.tools.register({
    name: TOOL_NAME,
    definition: () => tool,
    call: (args) => generate(ctx, args),
  }))

  ctx.subscriptions.add(ctx.commands.registerCommand('comfyui.testConnection', async () => {
    try {
      const raw = await ctx.settings.get('comfyui_base_url')
      const base = loopbackBaseUrl(raw)
      await requestJson(ctx, base, 'system_stats')
      ctx.ui.notify({ level: 'success', message: 'ComfyUI is reachable and ready.' })
      return 'ComfyUI connection successful'
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.ui.notify({ level: 'error', message })
      return message
    }
  }))
}
