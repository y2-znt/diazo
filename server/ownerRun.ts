import { nanoid } from 'nanoid'
import type { Canvas, CanvasPageInfo, ElementComment, Frame } from '../shared/types.ts'
import type { DesignToken, TokenEdit, TokenResult } from '../shared/designTokens.ts'
import type { FrameLint } from '../shared/slopRules.ts'
import * as runFrames from './runFrames.ts'
import {
  CanvasOwnerError,
  editOwnerCanvas,
  ownerUnavailable,
  readOwnerCanvas,
  readOwnerComments,
} from './canvasOwner.ts'
import { maxPages } from './store.ts'
import { pageList } from './pageTools.ts'

/**
 * One resident run's view of a canvas the Rust owner holds (DIA-60-9).
 * Reads come from the owner's snapshot and writes go through its per-canvas
 * queue; the local copy only carries what the run last read or wrote.
 */
export class OwnerRunCanvas {
  unavailable?: string

  comments: ElementComment[] = []

  private constructor(
    readonly canvasId: string,
    public canvas: Canvas,
    readonly agentName: string,
    readonly runId: string,
  ) {}

  static async load(canvasId: string, agentName: string, runId: string): Promise<OwnerRunCanvas> {
    const [canvas, comments] = await Promise.all([
      readOwnerCanvas(canvasId),
      readOwnerComments(canvasId).catch((error: unknown) => {
        if (ownerUnavailable(error)) throw error
        return []
      }),
    ])
    const owner = new OwnerRunCanvas(canvasId, canvas, agentName, runId)
    owner.comments = comments
    return owner
  }

  findComment(commentId: string): ElementComment | undefined {
    return this.comments.find((comment) => comment.id === commentId)
  }

  frame(frameId: string): Frame | undefined {
    return this.canvas.frames.find((frame) => frame.id === frameId)
  }

  private async edit(op: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    try {
      return await editOwnerCanvas(this.canvasId, { name: this.agentName, runId: this.runId }, op, payload)
    } catch (error) {
      if (ownerUnavailable(error)) this.unavailable = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  async refresh(): Promise<Canvas> {
    try {
      this.canvas = await readOwnerCanvas(this.canvasId)
      return this.canvas
    } catch (error) {
      if (ownerUnavailable(error)) this.unavailable = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  private replaceFrame(value: Record<string, unknown>): Frame {
    const frame = value as unknown as Frame
    const at = this.canvas.frames.findIndex((item) => item.id === frame.id)
    if (at >= 0) this.canvas.frames[at] = frame
    else this.canvas.frames.push(frame)
    const beforeVersionId = typeof value.beforeVersionId === 'string' ? value.beforeVersionId : undefined
    if (beforeVersionId) runFrames.noteWritten(this.runId, frame, beforeVersionId)
    return frame
  }

  async createFrame(input: Record<string, unknown>): Promise<Frame> {
    const value = await this.edit('create_frame', { frame: input })
    const frame = this.replaceFrame(value)
    runFrames.noteCreated(this.runId, frame)
    return frame
  }

  async setFrameHtml(frameId: string, html: string): Promise<Frame> {
    const value = await this.edit('update_frame', { frameId, patch: { html } })
    return this.replaceFrame(value)
  }

  async editFrameHtml(frameId: string, find: string, replace: string): Promise<Frame> {
    const value = await this.edit('edit_html', { frameId, find, replace })
    return this.replaceFrame(value)
  }

  async updateFrameMeta(frameId: string, patch: Record<string, unknown>): Promise<Frame> {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
    const value = await this.edit('update_frame', { frameId, patch: clean })
    return this.replaceFrame(value)
  }

  async deleteFrame(frameId: string): Promise<void> {
    await this.edit('delete_frame', { frameId })
    this.canvas.frames = this.canvas.frames.filter((frame) => frame.id !== frameId)
  }

  async lintFrame(frameId: string, lint: FrameLint): Promise<void> {
    try {
      await this.edit('lint_frame', { frameId, lint })
    } catch (error) {
      /* the frame moved on since this score: it is not stored, and the write it follows still stands */
      if (!(error instanceof CanvasOwnerError) || error.status !== 409) throw error
      return
    }
    const frame = this.frame(frameId)
    if (frame) frame.lint = lint
  }

  async setPages(expectedPages: CanvasPageInfo[], pages: CanvasPageInfo[]): Promise<CanvasPageInfo[]> {
    const saved = await this.edit('set_pages', {
      body: { pages, expectedPages: expectedPages.map(({ id, name }) => ({ id, name })) },
    })
    const next = saved as unknown as CanvasPageInfo[]
    this.canvas.pages = next
    return next
  }

  async createPage(name: string): Promise<{ page: CanvasPageInfo; pages: CanvasPageInfo[] }> {
    const previous = pageList(this.canvas)
    if (previous.length >= maxPages(this.canvas))
      throw new CanvasOwnerError(400, `A canvas holds at most ${maxPages(this.canvas).toLocaleString('en-US')} pages.`)
    const page = { id: nanoid(10), name }
    const pages = await this.setPages(previous, [...previous, page])
    return { page: pages.find((item) => item.id === page.id) ?? page, pages }
  }

  async createTokens(tokens: unknown[]): Promise<TokenResult[]> {
    const saved = await this.edit('create_tokens', { tokens })
    const results = Array.isArray(saved.results) ? (saved.results as TokenResult[]) : []
    if (Array.isArray(saved.tokens)) this.canvas.tokens = saved.tokens as DesignToken[]
    await this.refresh()
    return results
  }

  async setTokens(edits: TokenEdit[]): Promise<TokenResult[]> {
    const results: TokenResult[] = []
    let touched = false
    for (const edit of edits) {
      try {
        if (edit.delete) {
          const saved = await this.edit('delete_token', { name: edit.name })
          if (Array.isArray(saved.tokens)) this.canvas.tokens = saved.tokens as DesignToken[]
          results.push({ name: edit.name, result: 'deleted' })
        } else {
          const saved = await this.edit('update_token', { name: edit.name, body: edit })
          if (saved.result && typeof saved.result === 'object') results.push(saved.result as TokenResult)
          if (Array.isArray(saved.tokens)) this.canvas.tokens = saved.tokens as DesignToken[]
        }
        touched = true
      } catch (error) {
        if (ownerUnavailable(error) || !(error instanceof CanvasOwnerError) || error.status >= 500) throw error
        results.push({ name: edit.name, result: 'error', message: error.message })
      }
    }
    if (touched) await this.refresh()
    return results
  }

  async replyComment(commentId: string, text: string): Promise<ElementComment> {
    const value = await this.edit('reply_comment', { commentId, body: { text } })
    const reply = value as unknown as ElementComment
    this.comments.push(reply)
    return reply
  }

  async createComment(frameId: string | undefined, body: Record<string, unknown>): Promise<ElementComment> {
    const value = await this.edit('create_comment', { ...(frameId ? { frameId } : {}), body })
    const comment = value as unknown as ElementComment
    this.comments.push(comment)
    return comment
  }

  async setTokenThemes(themes: string[], renames: unknown[]): Promise<string[]> {
    const saved = await this.edit('set_token_themes', { body: { themes, renames } })
    const next = Array.isArray(saved.themes) ? (saved.themes as string[]) : themes
    this.canvas.tokenThemes = next
    await this.refresh()
    return next
  }
}
