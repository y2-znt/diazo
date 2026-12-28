import https from 'node:https'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import process from 'node:process'
const real = https.request
https.request = (o, ...r) => {
  const host = o?.host ?? o?.hostname ?? ''
  if (!String(host).includes('stripe.com')) return real(o, ...r)
  const q = http.request(
    {
      method: o.method,
      path: o.path,
      headers: o.headers,
      host: '127.0.0.1',
      port: Number(process.env.FAKE_STRIPE_PORT),
    },
    ...r,
  )
  q.once('socket', (s) => s.once('connect', () => s.emit('secureConnect')))
  return q
}
syncBuiltinESMExports()
