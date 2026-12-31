import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Request, Response } from 'express'
import { expect, it } from 'vitest'
import { endStreams, streamCount, subscribe } from '../server/userEvents.ts'

it('answers a page that connects during the stop with a stream that is over, so that it tries again', async () => {
  const server = createServer((req, res) =>
    subscribe(Object.assign(req, { user: { id: 'late' } }) as unknown as Request, res as unknown as Response),
  ).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  try {
    endStreams()
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('text/event-stream')
    expect(await answer.text()).toBe('retry: 5000\n\n')
    expect(streamCount('late')).toBe(0)
  } finally {
    server.close()
  }
})
