import { createServer } from 'node:net'

const isFreeOn = (port: number, host?: string) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })

/**
 * Both: a Mac lets a server listen on every address while another program holds
 * the port on 127.0.0.1, and that program would get our requests.
 */
export const isFree = async (port: number) => (await isFreeOn(port)) && (await isFreeOn(port, '127.0.0.1'))

/**
 * A port nobody uses, for a child to bind, and to bind again after a restart.
 * The system draws the ports of its own connections and of every `listen(0)`
 * from 32768 up (49152 on a Mac): one of those can be gone before a server is
 * back. So these are lower. The remainder by 16 is the number of the test
 * process: two that run together never draw the same port.
 */
export async function freePort(): Promise<number> {
  const own = Number(process.env.VITEST_POOL_ID ?? 0) % 16
  for (;;) {
    const port = 12_000 + 16 * Math.floor(Math.random() * 1_290) + own
    if (await isFree(port)) return port
  }
}
