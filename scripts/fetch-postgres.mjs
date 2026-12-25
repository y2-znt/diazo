/* Downloads the Postgres that comes with Diazo (ADR 0018), checks it, and
   leaves out what Diazo does not run. Prints its `bin` folder, the value for
   EMBEDDED_POSTGRES_BIN.
     node scripts/fetch-postgres.mjs [folder] */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '18.7.0'
const SOURCE = 'https://github.com/theseus-rs/postgresql-binaries/releases/download'
const TARGETS = {
  'darwin-arm64': ['aarch64-apple-darwin', '86456c0ed99d2466524eaa074db6580cf7d748b91042e252c83eaca9a9d216e7'],
  'darwin-x64': ['x86_64-apple-darwin', '9cd649259d6bf4af60a235e772c83853df215b63f4c1967c2eed7f9376aefb89'],
  'linux-arm64': ['aarch64-unknown-linux-gnu', '6fcf45163aa044fe58597885b0e27c4b1614c53ad088d4d0ebbbfdf5df510eaf'],
  'linux-x64': ['x86_64-unknown-linux-gnu', '53ca01952cb581145e4fb16b6b3b675da345a82879f350707b9f65863a0642f4'],
}
const PROGRAMS = ['postgres', 'initdb', 'pg_dump', 'pg_restore']
/* building against it, the languages Postgres can run inside, and what only psql needs */
const UNUSED =
  /^(bitcode|cmake|pgxs|pkgconfig|python.*|libpython.*|Python|libLLVM.*|llvmjit.*|.*plpython.*|libreadline.*|.*\.a)$/

const cache = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '.cache')
const folder = path.resolve(process.argv[2] ?? path.join(cache, `postgres-${VERSION}`))

if (!existsSync(path.join(folder, 'bin', 'postgres'))) {
  const platform = `${process.platform}-${process.arch}`
  const target = TARGETS[platform]
  if (!target) throw new Error(`No Postgres for ${platform}. Leave EMBEDDED_POSTGRES_BIN unset.`)
  const [name, checksum] = target
  const archive = `postgresql-${VERSION}-${name}`
  const response = await fetch(`${SOURCE}/${VERSION}/${archive}.tar.gz`)
  if (!response.ok) throw new Error(`${response.url}: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const found = createHash('sha256').update(bytes).digest('hex')
  if (found !== checksum) throw new Error(`${archive}: checksum ${found}, expected ${checksum}`)

  mkdirSync(path.dirname(folder), { recursive: true })
  const draft = mkdtempSync(`${folder}-`)
  try {
    writeFileSync(path.join(draft, 'archive'), bytes)
    execFileSync('tar', ['-xzf', 'archive'], { cwd: draft })
    const unpacked = path.join(draft, archive)
    const remove = (inside, unused) => {
      for (const file of readdirSync(path.join(unpacked, inside))) {
        if (unused(file)) rmSync(path.join(unpacked, inside, file), { recursive: true })
      }
    }
    remove('bin', (file) => !PROGRAMS.includes(file))
    remove('lib', (file) => UNUSED.test(file))
    rmSync(path.join(unpacked, 'include'), { recursive: true, force: true })
    renameSync(unpacked, folder)
  } finally {
    rmSync(draft, { recursive: true, force: true })
  }
}
console.log(path.join(folder, 'bin'))
