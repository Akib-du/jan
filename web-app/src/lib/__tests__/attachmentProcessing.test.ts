import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  applyIngestionChoices,
  isRasterGisAttachment,
  needsIngestionChoice,
  parseModeForModel,
  processAttachmentsForSend,
  promptIngestionChoices,
  resolveAutoInlineBudget,
  type AttachmentProcessingResult,
} from '../attachmentProcessing'
import type { Attachment } from '@/types/attachment'
import type { ServiceHub } from '@/services'
import { useAttachmentIngestionPrompt } from '@/hooks/useAttachmentIngestionPrompt'

// Minimal mock for ServiceHub methods used by processAttachmentsForSend
const createMockServiceHub = (overrides: Record<string, unknown> = {}) => ({
  uploads: () => ({
    ingestImage: vi
      .fn()
      .mockResolvedValue({ id: 'img-1', size: 100 }),
    ingestFileAttachment: vi
      .fn()
      .mockResolvedValue({ id: 'doc-1', size: 500, chunkCount: 3 }),
    ingestFileAttachmentForProject: vi
      .fn()
      .mockResolvedValue({ id: 'proj-doc-1', size: 500, chunkCount: 5 }),
    ...overrides,
  }),
  rag: () => ({
    parseDocument: vi.fn().mockResolvedValue('parsed document text'),
  }),
})

const getModelPropsMock = vi.fn()
let propsExtensionAvailable = true
vi.mock('@/lib/llamacppRouterProps', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/llamacppRouterProps')>()),
  getLocalPropsExtension: (provider: string) =>
    propsExtensionAvailable &&
    (provider === 'llamacpp' || provider === 'mlx')
      ? { getModelProps: getModelPropsMock }
      : undefined,
}))

const modelWithCtx = (value: string | number): Model => ({
  id: 'm1',
  settings: {
    ctx_len: {
      key: 'ctx_len',
      title: 'Context Size',
      description: '',
      controller_type: 'input',
      controller_props: { value },
    },
  },
})

const docAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  name: 'report.pdf',
  type: 'document',
  path: '/tmp/report.pdf',
  fileType: 'pdf',
  ...overrides,
})

const imageAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  name: 'photo.jpg',
  type: 'image',
  base64: 'abc123',
  mimeType: 'image/jpeg',
  ...overrides,
})

describe('processAttachmentsForSend', () => {
  const threadId = 'thread-1'

  describe('images', () => {
    it('ingests unprocessed images and returns them with id', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment()

      const result = await processAttachmentsForSend({
        attachments: [img],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments).toHaveLength(1)
      expect(result.processedAttachments[0].id).toBe('img-1')
      expect(result.processedAttachments[0].processed).toBe(true)
    })

    it('skips already-processed images', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment({ processed: true, id: 'existing-id' })

      const result = await processAttachmentsForSend({
        attachments: [img],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].id).toBe('existing-id')
      expect(hub.uploads().ingestImage).not.toHaveBeenCalled()
    })
  })

  describe('raster GIS attachments', () => {
    it.each([
      ['surface.tif', 'tif', 'application/octet-stream'],
      ['surface.TIFF', 'tiff', 'image/tiff'],
      ['surface.geotiff', 'geotiff', 'application/geotiff'],
      ['surface.jp2', 'jp2', 'image/jp2'],
    ])('recognizes %s as a raster input', (name, fileType, mimeType) => {
      expect(isRasterGisAttachment(docAttachment({ name, fileType, mimeType }))).toBe(true)
    })

    it('does not classify ordinary documents as rasters', () => {
      expect(isRasterGisAttachment(docAttachment())).toBe(false)
      expect(isRasterGisAttachment(docAttachment({ name: 'table.csv', fileType: 'csv', mimeType: 'text/csv' }))).toBe(false)
    })

    it('passes GeoTIFF through without calling the text parser or RAG indexer', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({
        name: 'ndvi_2025.tif',
        path: 'C:/GIS/ndvi_2025.tif',
        fileType: 'tif',
        mimeType: 'image/tiff',
        parseMode: 'embeddings',
      })
      const updateFn = vi.fn()
      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        updateAttachmentProcessing: updateFn,
      })

      expect(result.processedAttachments).toHaveLength(1)
      expect(result.processedAttachments[0]).toMatchObject({
        processed: true,
        injectionMode: 'inline',
        inlineContent: expect.stringContaining('C:/GIS/ndvi_2025.tif'),
      })
      expect(result.hasEmbeddedDocuments).toBe(false)
      expect(hub.rag().parseDocument).not.toHaveBeenCalled()
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
      expect(updateFn).toHaveBeenCalledWith(
        'ndvi_2025.tif',
        'done',
        expect.objectContaining({ processed: true, injectionMode: 'inline' })
      )
    })

    it('fails clearly if a raster attachment has no local path', async () => {
      await expect(processAttachmentsForSend({
        attachments: [docAttachment({ name: 'missing.tif', fileType: 'tif', path: undefined })],
        threadId,
        serviceHub: createMockServiceHub() as any,
        parsePreference: 'auto',
      })).rejects.toThrow(/raster attachment has no local file path/)
    })
  })

  describe('documents — parseMode routing', () => {
    it('uses inline mode when parseMode is "inline"', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.processedAttachments[0].inlineContent).toBe(
        'parsed document text'
      )
      expect(result.hasEmbeddedDocuments).toBe(false)
    })

    it('uses embeddings mode when parseMode is "embeddings"', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'embeddings' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.processedAttachments[0].id).toBe('doc-1')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })

    it('falls back to embeddings when inline parsing fails', async () => {
      const failingParse = vi.fn().mockRejectedValue(new Error('parse failed'))
      const hub = {
        ...createMockServiceHub(),
        rag: () => ({ parseDocument: failingParse }),
      }
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      // Falls back to embeddings since parsedContent is absent
      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })

    it('rejects a document that cannot be read as text for a model without tool support', async () => {
      const failingParse = vi.fn().mockRejectedValue(new Error('parse failed'))
      const hub = {
        ...createMockServiceHub(),
        rag: () => ({ parseDocument: failingParse }),
      }
      const doc = docAttachment({ parseMode: 'inline' })

      await expect(
        processAttachmentsForSend({
          attachments: [doc],
          threadId,
          serviceHub: hub as unknown as ServiceHub,
          parsePreference: 'auto',
          modelSupportsTools: false,
        })
      ).rejects.toThrow(/can't search files/)
    })

    it('inlines a large document for a model without tool support whatever the budget', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'auto' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as unknown as ServiceHub,
        parsePreference: 'auto',
        contextThreshold: 1,
        modelSupportsTools: false,
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.hasEmbeddedDocuments).toBe(false)
    })

    it('skips already-processed documents', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({
        processed: true,
        id: 'existing-doc',
        injectionMode: 'embeddings',
      })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].id).toBe('existing-doc')
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
    })

    it('forces embeddings for project files', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        projectId: 'proj-1',
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.processedAttachments[0].id).toBe('proj-doc-1')
    })

    it('inlines project documents for a model without tool support', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        projectId: 'proj-1',
        // The mock implements only the slice of ServiceHub this path touches.
        serviceHub: hub as unknown as ServiceHub,
        parsePreference: 'auto',
        modelSupportsTools: false,
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.processedAttachments[0].inlineContent).toBe(
        'parsed document text'
      )
      expect(result.hasEmbeddedDocuments).toBe(false)
    })
  })

  describe('callbacks', () => {
    it('calls updateAttachmentProcessing for each document', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'embeddings' })
      const updateFn = vi.fn()

      await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        updateAttachmentProcessing: updateFn,
      })

      // Called with 'processing' then 'done'
      expect(updateFn).toHaveBeenCalledWith('report.pdf', 'processing')
      expect(updateFn).toHaveBeenCalledWith(
        'report.pdf',
        'done',
        expect.objectContaining({ processed: true, injectionMode: 'embeddings' })
      )
    })

    it('fires onIngestProgress for multi-file uploads', async () => {
      const hub = createMockServiceHub()
      const docs = [
        docAttachment({ name: 'a.pdf', path: '/a.pdf', parseMode: 'embeddings' }),
        docAttachment({ name: 'b.pdf', path: '/b.pdf', parseMode: 'embeddings' }),
      ]
      const progressFn = vi.fn()

      await processAttachmentsForSend({
        attachments: docs,
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        onIngestProgress: progressFn,
      })

      // Initial: {completed: 0, total: 2}, then increments
      expect(progressFn).toHaveBeenCalledWith({ completed: 0, total: 2 })
      expect(progressFn).toHaveBeenCalledWith({ completed: 1, total: 2 })
      expect(progressFn).toHaveBeenCalledWith({ completed: 2, total: 2 })
    })
  })

  describe('mixed attachments', () => {
    it('processes images and documents together', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment()
      const doc = docAttachment({ parseMode: 'embeddings' })

      const result = await processAttachmentsForSend({
        attachments: [img, doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments).toHaveLength(2)
      expect(result.processedAttachments[0].type).toBe('image')
      expect(result.processedAttachments[1].type).toBe('document')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })
  })

  // #9363: a document is read back through the retrieval tool when it is
  // embedded, so a model that cannot call tools gets it in the prompt instead.
  describe('parseModeForModel', () => {
    it('keeps the preference for a model that can call tools', () => {
      for (const pref of ['auto', 'inline', 'embeddings', 'prompt'] as const) {
        expect(parseModeForModel(pref, true)).toBe(pref)
      }
    })

    it('puts the document in the prompt for a model that cannot, whatever the preference', () => {
      for (const pref of ['auto', 'inline', 'embeddings', 'prompt'] as const) {
        expect(parseModeForModel(pref, false)).toBe('inline')
      }
    })
  })

  describe('resolveAutoInlineBudget', () => {
    beforeEach(() => {
      getModelPropsMock.mockReset()
      propsExtensionAvailable = true
    })

    it('scales the configured ctx_len by the ratio', async () => {
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0.75)
      ).resolves.toBe(6144)
      await expect(
        resolveAutoInlineBudget(modelWithCtx('16384'), 'llamacpp', 0.5)
      ).resolves.toBe(8192)
      expect(getModelPropsMock).not.toHaveBeenCalled()
    })

    it('falls back to the launched window when ctx_len is left to auto-fit', async () => {
      getModelPropsMock.mockResolvedValue({ nCtx: 4096 })
      await expect(
        resolveAutoInlineBudget(modelWithCtx(''), 'llamacpp', 0.75)
      ).resolves.toBe(3072)
      expect(getModelPropsMock).toHaveBeenCalledWith('m1')
    })

    it('leaves out what the conversation already uses', async () => {
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0.75, 5000)
      ).resolves.toBe(1144)
    })

    it('is undefined once the conversation has used up the budget', async () => {
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0.75, 7000)
      ).resolves.toBeUndefined()
    })

    it('is undefined when the local model is not loaded yet', async () => {
      getModelPropsMock.mockRejectedValue(new Error('not loaded'))
      await expect(
        resolveAutoInlineBudget(modelWithCtx(''), 'llamacpp', 0.75)
      ).resolves.toBeUndefined()
    })

    it('is undefined for cloud models, which report no context window', async () => {
      await expect(
        resolveAutoInlineBudget({ id: 'gpt' }, 'openai', 0.75)
      ).resolves.toBeUndefined()
    })

    it('is undefined without a model or with a non-positive ratio', async () => {
      await expect(
        resolveAutoInlineBudget(undefined, 'llamacpp', 0.75)
      ).resolves.toBeUndefined()
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0)
      ).resolves.toBeUndefined()
    })
  })

  describe('needsIngestionChoice', () => {
    it('asks in prompt mode regardless of the budget', () => {
      expect(needsIngestionChoice(docAttachment(), 'prompt', true)).toBe(true)
    })

    it('decides auto mode by size when a budget is known', () => {
      expect(needsIngestionChoice(docAttachment(), 'auto', true)).toBe(false)
    })

    it('asks in auto mode only when no budget is known', () => {
      expect(needsIngestionChoice(docAttachment(), 'auto', false)).toBe(true)
    })

    it('asks for a document recorded as auto when the budget is gone', () => {
      expect(
        needsIngestionChoice(docAttachment({ parseMode: 'auto' }), 'inline', false)
      ).toBe(true)
    })

    it('never asks for explicit modes or already-routed documents', () => {
      expect(needsIngestionChoice(docAttachment(), 'inline', false)).toBe(false)
      expect(
        needsIngestionChoice(docAttachment({ parseMode: 'embeddings' }), 'prompt', false)
      ).toBe(false)
      expect(
        needsIngestionChoice(docAttachment({ injectionMode: 'inline' }), 'prompt', false)
      ).toBe(false)
    })
  })

  describe('promptIngestionChoices', () => {
    const answerNextPrompt = async (choice: 'inline' | 'embeddings' | undefined) => {
      await vi.waitFor(() =>
        expect(useAttachmentIngestionPrompt.getState().isModalOpen).toBe(true)
      )
      const state = useAttachmentIngestionPrompt.getState()
      if (choice) state.choose(choice)
      else state.cancel()
    }

    it('collects one choice per document, keyed by path', async () => {
      const docs = [
        docAttachment({ path: '/a.pdf' }),
        docAttachment({ path: '/b.pdf' }),
      ]
      const pending = promptIngestionChoices(docs)
      await answerNextPrompt('inline')
      await answerNextPrompt('embeddings')
      const choices = await pending
      expect([...(choices ?? [])]).toEqual([
        ['/a.pdf', 'inline'],
        ['/b.pdf', 'embeddings'],
      ])
    })

    it('is undefined as soon as the user cancels', async () => {
      const pending = promptIngestionChoices([
        docAttachment({ path: '/a.pdf' }),
        docAttachment({ path: '/b.pdf' }),
      ])
      await answerNextPrompt(undefined)
      await expect(pending).resolves.toBeUndefined()
      expect(useAttachmentIngestionPrompt.getState().isModalOpen).toBe(false)
    })

    it('records each choice as the document parse mode', () => {
      const docs = [
        docAttachment({ path: '/a.pdf', parseMode: 'auto' }),
        docAttachment({ path: '/b.pdf', parseMode: 'auto' }),
        imageAttachment(),
      ]
      const applied = applyIngestionChoices(
        docs,
        new Map([['/a.pdf', 'inline' as const]])
      )
      expect(applied.map((a) => a.parseMode)).toEqual(['inline', 'auto', undefined])
    })
  })
})
