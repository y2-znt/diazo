import type { Server, ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import type { WebSocketServer } from 'ws'
import { endStreams } from './userEvents.ts'

/** What the requests under way get to finish. */
export const HTTP_CLOSE_MS = 1_000

/** Returns what closes the server for good: afterwards no request or room
 *  message can change anything, so what is saved next is everything. */
export function httpCloser(server: Server, rooms: WebSocketServer): () => Promise<void> {
  const open = new Set<ServerResponse>()
  server.prependListener('request', (_req, res: ServerResponse) => {
    open.add(res)
    res.once('close', () => open.delete(res))
  })
  return async () => {
    server.close()
    for (const client of rooms.clients) client.terminate()
    endStreams()
    const deadline = Date.now() + HTTP_CLOSE_MS
    while (open.size && Date.now() < deadline) await sleep(10)
    server.closeAllConnections()
  }
}
