import { colorFor, type Canvas, type ElementComment, type Frame } from '../../shared/types'
import { canvasPages, framePageId } from '../../shared/pages'
import { isCanvasComment } from '../../shared/comments'
import type { Review } from '../../shared/reviewInk'
import { useStore } from './store'

/** The colour of whoever wrote a comment: their account's, as on their face
 *  everywhere else. An agent, or a comment from before accounts were kept, goes
 *  by name. */
export const authorColor = (c: Pick<ElementComment, 'from' | 'fromUserId'>) => colorFor(c.fromUserId ?? c.from)

/** One comment thread: its root pin plus the replies under it. */
export interface CommentThreadGroup {
  root: ElementComment
  /** oldest → newest */
  replies: ElementComment[]
  /** the frame the thread is pinned to; absent when it is pinned to the canvas */
  frame?: Frame
  /** when the thread last moved: the newest reply, or the root itself */
  lastAt: number
}

export type ThreadState = 'open' | 'resolved'

export function threadState(thread: Pick<CommentThreadGroup, 'root'>): ThreadState {
  return thread.root.resolvedAt ? 'resolved' : 'open'
}

/** The threads on one page — pinned to its frames or to the canvas itself —
 *  newest activity first. Replies whose root is not in `comments` (the store
 *  keeps a bounded window) are dropped rather than shown as headless threads,
 *  and so are the marks of a draft review (they live in the Review island
 *  until sent). */
export function pageThreads(
  comments: ElementComment[],
  canvas: Pick<Canvas, 'id' | 'pages' | 'frames'> | null,
  pageId: string | null,
  reviews: readonly Review[] = [],
): CommentThreadGroup[] {
  if (!canvas) return []
  const page = pageId ?? canvasPages(canvas)[0]!.id
  const frames = new Map(canvas.frames.filter((f) => framePageId(canvas, f) === page).map((f) => [f.id, f]))
  const replies = new Map<string, ElementComment[]>()
  for (const c of comments) {
    if (!c.parentId) continue
    const list = replies.get(c.parentId) ?? []
    list.push(c)
    replies.set(c.parentId, list)
  }
  const threads: CommentThreadGroup[] = []
  const drafts = new Set(reviews.filter((r) => r.status === 'draft').map((r) => r.id))
  for (const root of comments) {
    if (root.parentId || (root.reviewId && drafts.has(root.reviewId))) continue
    let frame: Frame | undefined
    if (isCanvasComment(root)) {
      if (root.pageId !== page) continue
    } else {
      frame = root.frameId ? frames.get(root.frameId) : undefined
      if (!frame) continue
    }
    const own = (replies.get(root.id) ?? []).sort((a, b) => a.at - b.at)
    const lastAt = own.length ? own[own.length - 1]!.at : root.at
    threads.push({ root, replies: own, ...(frame ? { frame } : {}), lastAt })
  }
  return threads.sort((a, b) => b.lastAt - a.lastAt)
}

/** How many threads on the page are still open. */
export function openThreadCount(
  comments: ElementComment[],
  canvas: Pick<Canvas, 'id' | 'pages' | 'frames'> | null,
  pageId: string | null,
  reviews: readonly Review[] = [],
): number {
  return pageThreads(comments, canvas, pageId, reviews).filter((t) => threadState(t) === 'open').length
}

/** Open threads on the page in view, told in the editor bar's menu. */
export function useOpenThreadCount(): number {
  return useStore((s) => openThreadCount(s.comments, s.canvas, s.activePageId, s.reviews))
}
