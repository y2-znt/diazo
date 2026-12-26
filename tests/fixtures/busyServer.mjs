import process from 'node:process'
import { writeFileSync } from 'node:fs'
import { ServerResponse } from 'node:http'

// Hold the event loop after the acknowledged edit, before its debounced save.
const end = ServerResponse.prototype.end
ServerResponse.prototype.end = function (...args) {
  if (this.req.headers['x-test-busy-after-response'] === 'yes') {
    this.once('finish', () => {
      writeFileSync('busy', String(process.pid))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
    })
  }
  return end.apply(this, args)
}
