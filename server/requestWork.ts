import type { Response } from 'express'

type RequestWorkLocals = {
  holdCanvasWork?: () => () => void
  finishCanvasWork?: () => void
}

/** Keep a request counted past its response while a handler (an MCP tool)
 *  still runs, so a client that cuts the connection cannot free its work
 *  before the handler finishes. */
export function holdRequestWork(res: Response): () => void {
  return (res.locals as RequestWorkLocals).holdCanvasWork?.() ?? (() => {})
}

/** The handler finished even though the response never ended (client cut). */
export function finishRequestWork(res: Response): void {
  ;(res.locals as RequestWorkLocals).finishCanvasWork?.()
}
