import { createFileRoute } from '@tanstack/react-router'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { route } from '@/constants/routes'
import SettingsMenu from '@/containers/SettingsMenu'
import HeaderPage from '@/containers/HeaderPage'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { toast } from 'sonner'
import { IconDownload, IconRefresh, IconSearch, IconCheck, IconPhoto } from '@tabler/icons-react'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.image_models as any)({
  component: ImageModelHub,
})

type ImageModel = {
  id: string
  name: string
  filename: string
  sizeBytes: number
  installed: boolean
  format: string
}

type DownloadProgress = {
  modelId: string
  filename?: string
  downloadedBytes: number
  totalBytes: number
  percentage: number
}

type EngineStatus = {
  available: boolean
  engine: string
  modelsDirectory: string
  outputDirectory: string
}

const MODEL_DETAILS: Record<string, { family: string; description: string; license: string; recommended: string }> = {
  'sd15-fp16': {
    family: 'Stable Diffusion 1.5',
    description: 'A compact, widely supported text-to-image model. Good starting point for local image generation.',
    license: 'CreativeML OpenRAIL-M',
    recommended: 'Lower memory use',
  },
  'flux1-schnell-q2_k': {
    family: 'FLUX.1-schnell',
    description: 'Fast FLUX model in Q2_K quantization. Requires shared FP8 text encoders and VAE components.',
    license: 'Apache 2.0',
    recommended: 'Fast FLUX generation',
  },
  'flux1-dev-q2_k': {
    family: 'FLUX.1-dev',
    description: 'Higher-quality FLUX development model in Q2_K quantization. Requires shared FP8 text encoders and VAE components.',
    license: 'Non-commercial',
    recommended: 'Non-commercial use only',
  },
}

function formatBytes(bytes: number): string {
  if (!bytes) return 'Downloaded size varies'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = bytes
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${size.toFixed(unit > 1 ? 1 : 0)} ${units[unit]}`
}

function ImageModelHub() {
  const [models, setModels] = useState<ImageModel[]>([])
  const [engine, setEngine] = useState<EngineStatus | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'available' | 'installed'>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const [listed, status] = await Promise.all([
        invoke<ImageModel[]>('list_image_models'),
        invoke<EngineStatus>('image_engine_status'),
      ])
      setModels(listed)
      setEngine(status)
    } catch (error) {
      toast.error('Could not load the image model catalogue', {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    let unlisten: UnlistenFn | undefined
    listen<DownloadProgress>('image-model-download-progress', (event) => {
      setProgress(event.payload)
    }).then((dispose) => { unlisten = dispose })
    return () => { unlisten?.() }
  }, [refresh])

  const visibleModels = useMemo(() => models.filter((model) => {
    const matchesQuery = [model.name, model.filename, model.format, MODEL_DETAILS[model.id]?.family]
      .filter(Boolean).join(' ').toLowerCase().includes(query.toLowerCase())
    const matchesFilter = filter === 'all' ||
      (filter === 'installed' ? model.installed : !model.installed)
    return matchesQuery && matchesFilter
  }), [models, query, filter])

  const download = async (model: ImageModel) => {
    if (busyId) return
    setBusyId(model.id)
    setProgress({ modelId: model.id, downloadedBytes: 0, totalBytes: 0, percentage: 0 })
    try {
      await invoke<ImageModel>('download_image_model', { modelId: model.id })
      toast.success(`${model.name} installed`)
      await refresh()
    } catch (error) {
      toast.error(`Could not install ${model.name}`, {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setBusyId(null)
      setProgress(null)
    }
  }

  return (
    <div className="flex h-svh w-full flex-col">
      <HeaderPage>
        <div className="flex w-full items-center gap-2">
          <IconPhoto size={19} className="text-muted-foreground" />
          <span className="font-medium text-base font-studio">Image Model Hub</span>
          <div className="ml-auto">
            <Button size="sm" variant="outline" onClick={() => void refresh()} disabled={refreshing}>
              <IconRefresh size={15} className={refreshing ? 'animate-spin' : ''} />
              Refresh
            </Button>
          </div>
        </div>
      </HeaderPage>
      <div className="flex h-[calc(100%-60px)] min-h-0">
        <SettingsMenu />
        <main className="w-full overflow-y-auto p-4 pt-0">
          <div className="mx-auto flex max-w-5xl flex-col gap-4">
            <section className="rounded-lg border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-semibold">Native image generation</h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Browse compatible models and install them directly into Jan. No ComfyUI or separate model manager required.
                  </p>
                </div>
                <span className={`rounded-md px-2 py-1 text-xs ${engine?.available ? 'bg-green-500/10 text-green-600' : 'bg-yellow-500/10 text-yellow-600'}`}>
                  {engine?.available ? 'Engine ready' : 'Engine unavailable'}
                </span>
              </div>
              {engine && (
                <p className="mt-3 break-all text-xs text-muted-foreground">
                  Model folder: {engine.modelsDirectory}
                </p>
              )}
              <p className="mt-2 text-xs text-muted-foreground">
                Compatibility is architecture-specific. A .safetensors extension alone does not guarantee that a checkpoint can run in the bundled engine.
              </p>
            </section>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-48 flex-1">
                <IconSearch size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search image models..." className="pl-9" />
              </div>
              <div className="flex rounded-md border p-1">
                {(['all', 'available', 'installed'] as const).map((value) => (
                  <Button key={value} size="sm" variant={filter === value ? 'secondary' : 'ghost'} onClick={() => setFilter(value)}>
                    {value === 'all' ? 'All models' : value === 'available' ? 'Available' : 'Installed'}
                  </Button>
                ))}
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              {visibleModels.map((model) => {
                const details = MODEL_DETAILS[model.id]
                const downloading = busyId === model.id
                const currentProgress = progress?.modelId === model.id ? progress : null
                return (
                  <article key={model.id} className="flex flex-col gap-3 rounded-lg border bg-card p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="font-semibold">{details?.family ?? model.name}</h3>
                        <p className="mt-1 text-xs text-muted-foreground">{model.format} · {formatBytes(model.sizeBytes)}</p>
                      </div>
                      {model.installed ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-green-500/10 px-2 py-1 text-xs text-green-600">
                          <IconCheck size={13} /> Installed
                        </span>
                      ) : (
                        <span className="shrink-0 rounded-md bg-secondary px-2 py-1 text-xs text-muted-foreground">Available</span>
                      )}
                    </div>
                    <p className="min-h-10 text-sm text-muted-foreground">
                      {details?.description ?? 'A locally imported image model detected in your Jan model folder.'}
                    </p>
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      {details && <span className="rounded bg-secondary px-2 py-1">{details.recommended}</span>}
                      {details && <span className="rounded bg-secondary px-2 py-1">License: {details.license}</span>}
                      <span className="rounded bg-secondary px-2 py-1">{model.filename}</span>
                    </div>
                    {downloading && (
                      <div className="space-y-1">
                        <div className="flex justify-between text-xs text-muted-foreground">
                          <span>Downloading {currentProgress?.filename ?? 'model components'}...</span>
                          <span>{Math.round(currentProgress?.percentage ?? 0)}%</span>
                        </div>
                        <Progress value={currentProgress?.percentage ?? 0} className="h-1.5" />
                      </div>
                    )}
                    <div className="mt-auto flex justify-end">
                      {details && !model.installed && (
                        <Button size="sm" onClick={() => void download(model)} disabled={Boolean(busyId) || !engine?.available}>
                          <IconDownload size={15} /> {downloading ? 'Installing...' : 'Download & install'}
                        </Button>
                      )}
                      {model.installed && <span className="text-xs text-muted-foreground">Ready to select for generation</span>}
                    </div>
                  </article>
                )
              })}
            </div>
            {visibleModels.length === 0 && (
              <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
                No models match this filter. Try another search or import a compatible model file into the image-model folder.
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              FLUX.1-dev is restricted to non-commercial use. Review each model's license before using it. Model downloads are hosted by Hugging Face.
            </p>
          </div>
        </main>
      </div>
    </div>
  )
}
