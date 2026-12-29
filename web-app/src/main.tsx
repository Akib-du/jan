import '@/lib/zodCsp'
import { Component, StrictMode, useEffect, type ErrorInfo, type ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import { RouterProvider, createRouter } from '@tanstack/react-router'
import { invoke } from '@tauri-apps/api/core'
import {
  pruneLocalStorageByFlags,
  type WebdataResetFlags,
} from '@/services/app/reset-localstorage'
import { installConsoleLogForwarding } from '@/services/app/console-logger'

import './index.css'

// Mobile-specific viewport and styling setup
const setupMobileViewport = () => {
  // Check if running on mobile platform (iOS/Android via Tauri)
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
                   window.matchMedia('(max-width: 768px)').matches

  if (isMobile) {
    // Update viewport meta tag to disable zoom
    const viewportMeta = document.querySelector('meta[name="viewport"]')
    if (viewportMeta) {
      viewportMeta.setAttribute('content',
        'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover'
      )
    }

    // Add mobile-specific styles for status bar
    const style = document.createElement('style')
    style.textContent = `
      body {
        padding-top: env(safe-area-inset-top);
        padding-bottom: env(safe-area-inset-bottom);
        padding-left: env(safe-area-inset-left);
        padding-right: env(safe-area-inset-right);
      }

      #root {
        min-height: calc(100vh - env(safe-area-inset-top) - env(safe-area-inset-bottom));
      }

      /* Prevent zoom on input focus */
      input, textarea, select {
        font-size: 16px !important;
      }
    `
    document.head.appendChild(style)
  }
}

// Prevent browser from opening dropped files
const preventDefaultFileDrop = () => {
  document.addEventListener('dragover', (e) => {
    e.preventDefault()
  })
  document.addEventListener('drop', (e) => {
    e.preventDefault()
  })
}

// Register the router instance for type safety
declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createRouter>
  }
}

// Consume a pending factory-reset sentinel and prune persisted UI state BEFORE
// any store module loads (Zustand persist hydrates synchronously at import).
// This is the only race-free, cross-platform way to clear webview localStorage.
const consumePendingWebdataReset = async () => {
  try {
    const flags = await invoke<WebdataResetFlags | null>(
      'take_pending_webdata_reset'
    )
    if (flags) pruneLocalStorageByFlags(flags)
  } catch {
    // Non-Tauri (web) build or no sentinel — nothing to do.
  }
}

const boot = async () => {
  installConsoleLogForwarding()
  setupMobileViewport()
  preventDefaultFileDrop()

  await consumePendingWebdataReset()

  // Dynamic imports keep store hydration AFTER the localStorage prune above.
  const { StartupProvider } = await import('./providers/StartupProvider')
  const { routeTree } = await import('./routeTree.gen')
  await import('./i18n')

  const router = createRouter({ routeTree })

  const rootElement = document.getElementById('root')!
  if (!rootElement.innerHTML) {
    const root = ReactDOM.createRoot(rootElement)
    root.render(
      <StrictMode>
        <StartupErrorBoundary>
          <StartupProvider>
            <RouterProvider router={router} />
            <AppReady />
          </StartupProvider>
        </StartupErrorBoundary>
      </StrictMode>
    )
  }
}

function AppReady() {
  useEffect(() => {
    document.documentElement.classList.add('loaded')
  }, [])
  return null
}

class StartupErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Jan interface failed to render:', error, info)
  }

  render() {
    if (this.state.error) return <BootFailure error={this.state.error} />
    return this.props.children
  }
}

function BootFailure({ error }: { error: Error }) {
  useEffect(() => document.documentElement.classList.add('loaded'), [])
  return (
    <main style={{ minHeight: '100dvh', padding: 24, display: 'grid', placeContent: 'center', gap: 12, background: '#171717', color: '#fff', fontFamily: 'system-ui, sans-serif' }}>
      <h1 style={{ fontSize: 22, margin: 0 }}>Jan could not start</h1>
      <p style={{ maxWidth: 520, margin: 0, color: '#ccc' }}>The app interface encountered a startup error. Restart Jan; if it continues, share the error details below.</p>
      <pre style={{ maxWidth: 520, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', padding: 12, borderRadius: 8, background: '#292929', fontSize: 12 }}>{error.message}</pre>
      <button onClick={() => window.location.reload()} style={{ padding: '12px 16px', border: 0, borderRadius: 8, background: '#e87535', color: '#fff', fontSize: 15 }}>Restart Jan</button>
    </main>
  )
}

function showBootFailure(error: unknown) {
  console.error('Failed to boot Jan:', error)
  const root = document.getElementById('root')
  if (!root) return
  const message = error instanceof Error ? error.message : String(error)
  document.documentElement.classList.add('loaded')
  const panel = document.createElement('main')
  panel.style.cssText = 'min-height:100dvh;padding:24px;display:grid;place-content:center;gap:12px;background:#171717;color:#fff;font:14px system-ui,sans-serif'
  const title = document.createElement('h1')
  title.textContent = 'Jan could not start'
  title.style.cssText = 'font-size:22px;margin:0'
  const detail = document.createElement('pre')
  detail.textContent = message
  detail.style.cssText = 'max-width:520px;white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;border-radius:8px;background:#292929;font-size:12px'
  const retry = document.createElement('button')
  retry.textContent = 'Restart Jan'
  retry.style.cssText = 'padding:12px 16px;border:0;border-radius:8px;background:#e87535;color:#fff;font-size:15px'
  retry.onclick = () => window.location.reload()
  panel.append(title, detail, retry)
  root.replaceChildren(panel)
}

boot().catch(showBootFailure)
