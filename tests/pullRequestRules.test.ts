import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The rules for branch names and pull request descriptions (CONTRIBUTING.md).
 * The hook is the real one, run by a real `git push` to a local bare
 * repository. The check runs the command of the workflow file, on Bun, with the
 * pull request in the environment.
 */

const workflow = readFileSync('.github/workflows/pull-request.yml', 'utf8')
const template = readFileSync('.github/pull_request_template.md', 'utf8')
const checkCommand = /^ +run: (.+)$/m.exec(workflow)?.[1] ?? 'exit 99'

const PARTS = ['Why', 'What changes', 'Pictures', 'Try it', 'Risk']

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) {
  const { status, stdout, stderr } = spawnSync(command, args, { ...options, encoding: 'utf8' })
  return { status, output: stdout + stderr }
}

/* up to eleven git commands in a test, each push with its hook: 5 s is short on a busy machine */
describe('the pre-push hook', { timeout: 30_000 }, () => {
  let directory: string
  let repository: string
  let env: NodeJS.ProcessEnv

  const git = (...args: string[]) => run('git', args, { cwd: repository, env })
  const remoteHas = (ref: string) => git('ls-remote', '--exit-code', 'origin', ref).status === 0

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'diazo-pre-push-'))
    repository = join(directory, 'work')
    /* nothing of this machine's git: no GIT_* left by a hook that runs the
       suite, no user or system configuration, no ~/.config/husky */
    env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|HUSKY|XDG_)/.test(name)))
    Object.assign(env, { HOME: directory, GIT_CONFIG_GLOBAL: join(directory, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' })
    writeFileSync(join(directory, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.com\n')

    mkdirSync(join(repository, '.husky'), { recursive: true })
    mkdirSync(join(repository, 'scripts'))
    for (const file of ['.husky/pre-push', 'scripts/pull-request-rules.mjs']) cpSync(file, join(repository, file))
    const must = (command: string, ...args: string[]) => execFileSync(command, args, { cwd: repository, env })
    must('git', 'init', '--quiet', '--bare', '../remote.git')
    must('git', 'init', '--quiet', '--initial-branch=dev')
    must('git', 'remote', 'add', 'origin', '../remote.git')
    must('git', 'commit', '--quiet', '--allow-empty', '--message=first')
    must(process.execPath, resolve('node_modules/husky/bin.js'))
  })

  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  /* one push for each list: the hook names every wrong branch, and one wrong name stops them all */
  const refused = [
    'BRYANN2K/skippy-dia-87',
    'feat/Dia-90-Colours',
    'feature/dia-90-agent-colours',
    'feat/dia-90',
    'feat/dia-91-colours',
    'feat/dia-090-agent-colours',
    'feat/colours',
    'feat/one-two-three-four-five-six',
    'feat/dia-90-one-two-three-four-five-six',
    'feat/agent_colours',
    'feat/agent--colours',
    'feat/agent-colours/again',
    'agent-colours',
    'development',
    'release-please',
  ]
  it('refuses new branches whose name breaks the rule', () => {
    for (const name of refused) git('branch', name)
    const { status, output } = git('push', 'origin', ...refused)
    expect(status).not.toBe(0)
    expect(output).toContain('Expected: type/dia-N-short-topic, or type/short-topic')
    expect(output).toContain('Example:  feat/dia-90-agent-colours')
    const renames = [...output.matchAll(/git branch -m (\S+) type\/dia-N-short-topic/g)].map(([, name]) => name)
    expect(renames.sort()).toEqual([...refused].sort())
    expect(git('ls-remote', 'origin').output).toBe('')
  })

  const accepted = [
    'feat/dia-90-agent-colours',
    'docs/paper-reading',
    'fix/one-two-three-four-five',
    'perf/dia-1-one-two-three-four-five',
    'refactor/tool-registry',
    'test/dia-22-restart-ports',
    'ci/dia-120-pull-request-rules',
    'chore/upstream-pr-299',
    'dev',
    'staging',
    'main',
    'release-please--branches--main',
  ]
  it('lets new branches with a right name through, and the long-lived ones', () => {
    for (const name of accepted) if (name !== 'dev') git('branch', name)
    expect(git('push', 'origin', ...accepted)).toMatchObject({ status: 0 })
    const onRemote = git('ls-remote', 'origin').output.match(/(?<=refs\/heads\/).+/g)
    expect(onRemote?.sort()).toEqual([...accepted].sort())
  })

  it('reads the name on the remote, not the local one', () => {
    git('branch', 'my-draft')
    expect(git('push', 'origin', 'my-draft:refs/heads/docs/remote-name')).toMatchObject({ status: 0 })

    git('branch', 'docs/local-name')
    const { status, output } = git('push', 'origin', 'docs/local-name:refs/heads/my-draft')
    expect(status).not.toBe(0)
    expect(output).toContain('The branch name my-draft breaks the rule.')
    expect(output).toContain('git branch -m docs/local-name type/dia-N-short-topic')
    expect(output).toContain('the name on the remote is the one that counts')
  })

  it('gives a command that fits a push of HEAD or of a bare commit', () => {
    const head = git('push', 'origin', 'HEAD:refs/heads/from-head')
    expect(head.status).not.toBe(0)
    expect(head.output).toContain('git branch -m type/dia-N-short-topic')

    const oid = git('rev-parse', 'HEAD').output.trim()
    const commit = git('push', 'origin', `${oid}:refs/heads/from-commit`)
    expect(commit.status).not.toBe(0)
    expect(commit.output).toContain(`git branch type/dia-N-short-topic ${oid}`)

    const spaced = git('push', 'origin', 'HEAD@{1 second ago}:refs/heads/from-the-past')
    expect(spaced.status).not.toBe(0)
    expect(spaced.output).toContain('The branch name from-the-past breaks the rule.')
  })

  it('refuses the whole push for one wrong name among several', () => {
    git('branch', 'fix/right-name')
    git('branch', 'wrong-one')
    git('branch', 'wrong-two')
    const { status, output } = git('push', 'origin', 'fix/right-name', 'wrong-one', 'wrong-two')
    expect(status).not.toBe(0)
    expect(output).toContain('git branch -m wrong-one ')
    expect(output).toContain('git branch -m wrong-two ')
    expect(output).not.toContain('git branch -m fix/right-name')
    expect(remoteHas('refs/heads/fix/right-name')).toBe(false)
  })

  it('lets a push with nothing in it through', () => {
    expect(git('push', 'origin', 'dev')).toMatchObject({ status: 0 })
    expect(git('push', 'origin', 'dev')).toMatchObject({ status: 0, output: expect.stringContaining('up-to-date') })
  })

  it('lets a branch that is already on the remote through, then its deletion', () => {
    git('branch', 'BRYANN2K/old-name')
    git('push', '--no-verify', 'origin', 'BRYANN2K/old-name')
    git('switch', '--quiet', 'BRYANN2K/old-name')
    git('commit', '--quiet', '--allow-empty', '--message=more')
    const update = git('push', 'origin', 'BRYANN2K/old-name')
    git('switch', '--quiet', 'dev')
    expect(update).toMatchObject({ status: 0 })
    expect(git('push', 'origin', '--delete', 'BRYANN2K/old-name')).toMatchObject({ status: 0 })
    expect(remoteHas('refs/heads/BRYANN2K/old-name')).toBe(false)
  })

  it('works for an app that does not find Bun', () => {
    const bin = join(directory, 'bin')
    mkdirSync(bin)
    for (const tool of ['git', 'node', 'sh', 'dirname', 'basename']) {
      const path = tool === 'node' ? process.execPath : run('which', [tool], {}).output.trim()
      symlinkSync(path, join(bin, tool))
    }
    const without = { cwd: repository, env: { ...env, PATH: bin } }
    expect(run('sh', ['-c', 'command -v bun'], without).status).not.toBe(0)
    git('branch', 'wrong-without-bun')
    git('branch', 'fix/without-bun')
    expect(run('git', ['push', 'origin', 'wrong-without-bun'], without).output).toContain('breaks the rule.')
    expect(run('git', ['push', 'origin', 'fix/without-bun'], without)).toMatchObject({ status: 0 })
  })

  it('lets a tag through', () => {
    git('tag', 'V1_any-Name')
    expect(git('push', 'origin', 'V1_any-Name')).toMatchObject({ status: 0 })
    expect(remoteHas('refs/tags/V1_any-Name')).toBe(true)
  })

  it('quotes a name for the shell', () => {
    const name = `it's;$(touch pwned)\`touch pwned\`"x"`.replaceAll(' ', '${IFS}')
    git('branch', name)
    const { status, output } = git('push', 'origin', name)
    expect(status).not.toBe(0)
    const command = /Rename: +(.+)/.exec(output)?.[1] ?? ''
    const renamed = run('sh', ['-c', command.replace('type/dia-N-short-topic', 'fix/quoted-name')], {
      cwd: repository,
      env,
    })
    expect(renamed).toEqual({ status: 0, output: '' })
    expect(git('rev-parse', '--verify', 'refs/heads/fix/quoted-name').status).toBe(0)
    expect(git('status', '--short', 'pwned').output).toBe('')
  })
})

describe('the GitHub check', () => {
  const RIGHT: Record<string, string> = {
    Why: 'A wrong name is seen too late.',
    'What changes': '- One script.',
    Pictures: 'None: no screen changes.',
    'Try it': '```sh\ngit push\n```',
    Risk: 'A right name could be refused. Revert the commit.',
  }
  const ENDING = '<details>\n<summary>Criteria</summary>\n\nAll passed.\n\n</details>\n\nFixes DIA-120\n'

  function describeWith(changes: Record<string, string> = {}, order = PARTS): string {
    return order.map((name) => `## ${name}\n\n${{ ...RIGHT, ...changes }[name]}\n\n`).join('') + ENDING
  }

  function check(changes: Record<string, string> = {}) {
    const pullRequest = {
      PR_NUMBER: '133',
      PR_BASE: 'dev',
      PR_HEAD: 'feat/dia-90-agent-colours',
      PR_DRAFT: 'false',
      PR_BODY: describeWith(),
    }
    return run('sh', ['-c', checkCommand], { env: { PATH: process.env.PATH, ...pullRequest, ...changes } })
  }

  const passes = expect.objectContaining({ status: 0 })
  const namedParts = (output: string) => PARTS.filter((name) => output.includes(`  "## ${name}" `))

  it('passes a right name and a right description', () => {
    expect(check()).toEqual(passes)
    expect(check({ PR_HEAD: 'docs/paper-reading' })).toEqual(passes)
  })

  it.each(['BRYANN2K/skippy-dia-87', 'feat/Dia-90-Colours', 'feature/dia-90-agent-colours'])(
    'refuses the name %s, on a draft too',
    (PR_HEAD) => {
      for (const PR_DRAFT of ['true', 'false']) {
        const { status, output } = check({ PR_HEAD, PR_DRAFT })
        expect(status).toBe(1)
        expect(output).toContain('Expected: type/dia-N-short-topic')
      }
    },
  )

  it('names the five parts of the template as it is', () => {
    const { status, output } = check({ PR_BODY: template })
    expect(status).toBe(1)
    expect(namedParts(output)).toEqual(PARTS)
    expect(output.match(/holds only the hint/g)).toHaveLength(5)
  })

  it('names the five parts of a description that is not there', () => {
    const { status, output } = check({ PR_BODY: '' })
    expect(status).toBe(1)
    expect(output.match(/is missing/g)).toHaveLength(5)
  })

  it.each(PARTS)('names "%s" when it is missing, empty, or only a comment', (name) => {
    const others = PARTS.filter((part) => part !== name)
    const missing = check({ PR_BODY: describeWith({}, others) })
    expect(missing.status).toBe(1)
    expect(missing.output).toContain(`"## ${name}" is missing.`)
    expect(namedParts(missing.output)).toEqual([name])

    for (const content of [
      '',
      '<!-- Say more -->',
      '<!--\nSay more\n## Not a part\n![x](y.png)\nNone: this\n-->',
      '-',
    ]) {
      const empty = check({ PR_BODY: describeWith({ [name]: content }) })
      expect(empty.status).toBe(1)
      expect(empty.output).toContain(`"## ${name}" is empty`)
      expect(namedParts(empty.output)).toEqual([name])
    }
  })

  it.each(PARTS)('names "%s" as empty when it holds an image that does not show', (name) => {
    for (const image of [
      '<img>',
      '<img alt=x>',
      '<img alt="x">',
      '![x](file:///Users/me/a.png)',
      '<img src="data:image/png;base64,AA">',
    ]) {
      const { status, output } = check({ PR_BODY: describeWith({ [name]: image }) })
      expect(status).toBe(1)
      expect(output).toContain(`"## ${name}" is empty`)
      expect(namedParts(output)).toEqual([name])
    }
    expect(check({ PR_BODY: describeWith({ [name]: '<img src="a.png">' }) })).toEqual(passes)
  })

  it('does not take the issue line for what the last part says', () => {
    const body = describeWith({ Risk: '' }).replace(/<details>[^]*<\/details>/, '')
    expect(namedParts(check({ PR_BODY: body }).output)).toEqual(['Risk'])
    for (const line of ['- Fixes DIA-120', '**Fixes DIA-120**']) {
      expect(namedParts(check({ PR_BODY: body.replace('Fixes DIA-120', line) }).output)).toEqual(['Risk'])
    }
    expect(check({ PR_BODY: describeWith({ Why: 'Fixes DIA-12 for good: it came back.' }) })).toEqual(passes)
  })

  it.each([
    [
      ['What changes', 'Pictures', 'Try it', 'Risk', 'Why'],
      '"## Why" is out of order: it goes before "## What changes"',
    ],
    [['Risk', 'Why', 'What changes', 'Pictures', 'Try it'], '"## Risk" is out of order: it goes after "## Try it"'],
    [
      ['Why', 'Pictures', 'Try it', 'What changes', 'Risk'],
      '"## What changes" is out of order: it goes after "## Why"',
    ],
  ])('names the part that is out of order in %j', (order, message) => {
    const { status, output } = check({ PR_BODY: describeWith({}, order) })
    expect(status).toBe(1)
    expect(output).toContain(message)
    expect(output.match(/is out of order/g)).toHaveLength(1)
  })

  it.each([
    ['an image', '![The bar, in dark](https://example.com/a.png)'],
    ['an image tag', '| Before | After |\n| --- | --- |\n| <img src="https://example.com/a.png"> | |'],
    ['an image tag on two lines', '<img width="400"\nsrc="https://example.com/a.png">'],
    ['an image in a link', '[![x](a.png)](https://example.com)'],
    ['an image that has a name', '![x][shot]\n\n[shot]: https://example.org/a.png'],
    ['an image under a hint', '<!-- hint -->\n![x](a.png)'],
    ['an image after a line of HTML', '<details>\n<summary>Dark</summary>\n\n| ![x](a.png) |\n\n</details>'],
    ['an image under a list item', '1. The bar:\n\n    ![x](a.png)'],
    ['a name whose address is in a list', '![x][shot]\n\n- [shot]: a.png'],
    ['a None: line in bold', '**None:** no screen changes.'],
    ['a None: line after a line break', 'Nothing to see.<br>None: only the server changes.'],
    ['a None: line', 'Nothing to see.\nNone: only the server changes.'],
    ['a None: line whose reason is code', 'None: `server/`'],
    ['an image in a folded block', '<details>\n\n![Dark](https://example.com/a.png)\n\n</details>'],
  ])('accepts Pictures with %s', (_, Pictures) => {
    expect(check({ PR_BODY: describeWith({ Pictures }) })).toEqual(passes)
  })

  it.each([
    ['only words', 'No screen changes.'],
    ['None: inside a line', 'Pictures? None: no screen changes.'],
    ['None: without a reason', 'None:'],
    ['None: with a sign for a reason', 'None: -'],
    ['None: with an image without a source', 'None: <img>'],
    ['None: with only the description of an image', 'None: <img alt="x">'],
    ['None: with a line break', 'None: <br>'],
    ['None: with the reason after a line break', 'None: <br>no screen changes.'],
    ['None: between quotes', '"None: no screen changes."'],
    ['None: with an escaped sign for a reason', 'None: & < "'],
    ['None: with the reason on the next line', 'None:\nno screen changes.'],
    ['None: in a list, a quote or a heading', '- None: a\n\n> b\n> None: c\n\n### None: d'],
    ['a plain link', '[The bar](https://example.com/a.png)'],
    ['an image that is not closed', '![x](https://example.com/a.png'],
    ['an image without an address', '![x]() ![x](<>) ![x]( "A title" extra)'],
    ['an address cut by a space', '![x](my picture.png)'],
    ['an image tag without a source', 'Soon. <img alt=x>'],
    ['an image tag with an empty source', `Soon. <img src=""> <img src=''> <img src=" "> <img src> <img src=>`],
    ['an image tag that is not closed', '<img src="a.png"'],
    ['an image cut by a blank line', '![x](url\n\n) ![x\n\ny](a.png) ![x](a.png "a\n\nb")'],
    ['an image tag cut by a blank line', '<img width="400"\n\nsrc="a.png">'],
    ['a name without an address', '![x][shot] ![shot][] ![shot]\n\n[shot]:\n\n[other]: a.png'],
    ['an address in a code block', '![shot]\n\n```\n[shot]: a.png\n```\n\n    [shot]: a.png'],
    ['an address in a comment', '![shot]\n\n<!--\n[shot]: a.png\n-->'],
    ['an image on the line where a hint ends', '<!--\nhint\n-->![x](a.png)'],
    ['an image in HTML, without a blank line', '<details>\n<summary>Dark</summary>\n| ![x](a.png) |\n</details>'],
    ['an image in a block of indented code', 'Dark:\n\n    ![x](a.png)'],
    ['an image five spaces after a dash', '-     ![x](a.png)'],
    ['an image in a code block', '```md\n![x](https://example.com/a.png)\nNone: code\n```'],
    ['an image in inline code', 'Write `![x](https://example.com/a.png)` or `<img src="a.png">`.'],
    ['an image in a comment', 'Soon. <!-- ![x](https://example.com/a.png) -->'],
  ])('refuses Pictures with %s', (_, Pictures) => {
    const { status, output } = check({ PR_BODY: describeWith({ Pictures }) })
    expect(status).toBe(1)
    expect(output).toContain('"## Pictures" has no image')
    expect(namedParts(output)).toEqual(['Pictures'])
  })

  it('finds the address of a named image under another heading', () => {
    const Pictures = '![Dark][shot]'
    expect(check({ PR_BODY: describeWith({ Pictures }) }).status).toBe(1)
    expect(check({ PR_BODY: `${describeWith({ Pictures })}\n[shot]: a.png\n` })).toEqual(passes)
    expect(check({ PR_BODY: describeWith({ Pictures, Risk: 'None.\n\n[shot]: a.png' }) })).toEqual(passes)
  })

  it('does not take a heading in a code block or a comment for a part', () => {
    for (const hidden of [
      '```md\n## Risk\n\ntext\n```',
      '~~~~\n```\n## Risk\ntext\n~~~\n~~~~',
      '<!--\n## Risk\ntext\n-->',
    ]) {
      const body = describeWith({ 'Try it': `Look.\n\n${hidden}` })
      expect(check({ PR_BODY: body })).toEqual(passes)
      const { output } = check({ PR_BODY: body.replace(/\n## Risk\n\nA right[^]*/, '') })
      expect(output).toContain('"## Risk" is missing.')
    }
  })

  it('does not take a heading in a list or a quote for a part', () => {
    for (const quoted of ['> ## Risk\n> text', '- ## Risk\n  text']) {
      const body = describeWith({ Why: `It said:\n\n${quoted}` })
      expect(check({ PR_BODY: body })).toEqual(passes)
      const { output } = check({ PR_BODY: body.replace(/\n## Risk\n\nA right[^]*/, '') })
      expect(output).toContain('"## Risk" is missing.')
    }
  })

  it('reads the parts after a word between < and >', () => {
    expect(check({ PR_BODY: describeWith({ Why: 'Run it with <name>.\n\n<name>\n\nDone.' }) })).toEqual(passes)
  })

  it('reads the headings the page shows, which a missing blank line can change', () => {
    const image = '<img src="a.png">'
    expect(check({ PR_BODY: describeWith({ Pictures: image }) })).toEqual(passes)
    const glued = describeWith({ Pictures: image }).replace(`${image}\n\n`, `${image}\n`)
    expect(check({ PR_BODY: glued }).output).toContain('"## Try it" is missing.')

    /* words right above "---" are a heading */
    expect(check({ PR_BODY: describeWith({ Why: 'Words.\n\n---' }) })).toEqual(passes)
    expect(check({ PR_BODY: describeWith({ Why: 'Words.\n---' }) }).output).toContain('"## Why" is empty')
  })

  it('reads a heading right under a table, or after an empty task', () => {
    for (const Why of ['| a |\n| --- |\n| b |', '- [ ] a\n- [ ]\n']) {
      expect(check({ PR_BODY: describeWith({ Why }).replace(`${Why}\n\n`, `${Why}\n`) })).toEqual(passes)
    }
  })

  it('does not take a comment written as code for a comment', () => {
    const What = 'The hint is `<!-- a hint`, as in:\n\n1. ```html\n   <!-- a hint\n   ```'
    expect(check({ PR_BODY: describeWith({ 'What changes': What }) })).toEqual(passes)
  })

  it('accepts an extra part, and says nothing of how much a part holds', () => {
    const long = Array.from({ length: 9 }, (_, i) => `${i + 1}. A step.`).join('\n')
    const body = describeWith({ 'What changes': `${long}\n\n## Notes\n\n### Small`, 'Try it': long })
    expect(check({ PR_BODY: `${body}\n## After\n` })).toEqual(passes)
  })

  it('reads the line ends GitHub sends', () => {
    expect(check({ PR_BODY: describeWith({ Why: '<!--\nhint\n-->\nWords.' }).replaceAll('\n', '\r\n') })).toEqual(
      passes,
    )
    const { output } = check({ PR_BODY: template.replaceAll('\n', '\r\n') })
    expect(namedParts(output)).toEqual(PARTS)
  })

  it('reads only the name of a draft, or of a pull request that does not go into dev', () => {
    expect(check({ PR_DRAFT: 'true', PR_BODY: '' })).toEqual(passes)
    expect(check({ PR_BASE: 'feat/dia-89-thin-line', PR_BODY: '' })).toEqual(passes)
    expect(check({ PR_BASE: 'feat/dia-89-thin-line', PR_HEAD: 'wrong' }).status).toBe(1)
  })

  it('passes the pull requests up to #132, the promotions and the releases', () => {
    expect(check({ PR_NUMBER: '132', PR_HEAD: 'BRYANN2K/skippy-dia-87', PR_BODY: '' })).toEqual(passes)
    expect(check({ PR_NUMBER: '133', PR_HEAD: 'BRYANN2K/skippy-dia-87', PR_BODY: '' }).status).toBe(1)
    expect(check({ PR_BASE: 'staging', PR_HEAD: 'dev', PR_BODY: '' })).toEqual(passes)
    expect(check({ PR_BASE: 'main', PR_HEAD: 'staging', PR_BODY: '' })).toEqual(passes)
    for (const PR_BASE of ['main', 'dev']) {
      expect(check({ PR_BASE, PR_HEAD: 'release-please--branches--main', PR_BODY: '' })).toEqual(passes)
    }
  })

  it('never prints what the author wrote', () => {
    const command = '::error::from the author'
    const { status, output } = check({
      PR_HEAD: `wrong\n${command}`,
      PR_BODY: `${command}\n## Why\n${command}\n## ${command}\n## Pictures\n${command}\n$(echo from the author)`,
    })
    expect(status).toBe(1)
    expect(output).not.toContain('from the author')
    expect(output).not.toMatch(/^\s*::/m)
  })

  it('says that it needs Bun, in one sentence', () => {
    const { status, output } = run(process.execPath, ['scripts/pull-request-rules.mjs', 'check'], {})
    expect(status).toBe(1)
    expect(output).toBe('This check needs Bun, in the version that package.json names, to read the description.\n')
  })

  it('fails when the workflow does not say which pull request it is', () => {
    for (const name of ['PR_NUMBER', 'PR_BASE', 'PR_HEAD', 'PR_DRAFT']) expect(check({ [name]: '' }).status).toBe(2)
  })
})

describe('the files', () => {
  it('runs the check on its own, with read-only rights and no secret', () => {
    const code = workflow.replace(/^\s*#.*$/gm, '')
    expect(/^on:\n([^]*?)\n\n/m.exec(code)?.[1]).toBe(
      '  pull_request:\n    types: [opened, reopened, synchronize, edited, ready_for_review, converted_to_draft]',
    )
    expect(code.match(/permissions:[^]*?\n\n/g)).toEqual(['permissions:\n  contents: read\n\n'])
    expect(code).not.toMatch(/secrets|github\.token/)
    expect(code).toContain('persist-credentials: false')
    /* the version is the one of package.json, which setup-bun reads by itself */
    expect(code.match(/\buses:.*/g)).toEqual(['uses: actions/checkout@v4', 'uses: oven-sh/setup-bun@v2'])
    expect(JSON.parse(readFileSync('package.json', 'utf8')).packageManager).toMatch(/^bun@/)
    expect(code.match(/\brun:.*/g)).toEqual(['run: bun scripts/pull-request-rules.mjs check'])
    const fields = [...code.matchAll(/^ +(PR_\w+): \$\{\{ github\.event\.pull_request\.([\w.]+) \}\}$/gm)]
    expect(Object.fromEntries(fields.map(([, name, field]) => [name, field]))).toEqual({
      PR_NUMBER: 'number',
      PR_BASE: 'base.ref',
      PR_HEAD: 'head.ref',
      PR_DRAFT: 'draft',
      PR_BODY: 'body',
    })
    /* without `types`, ci.yml does not run on an edit or a change of draft */
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toMatch(/\n {2}pull_request:\n\n/)
  })

  it('has a hint for each part of the template, then the folded block and the issue', () => {
    const outline = template.match(/^## .+|^<!--|^<details>|^<\/details>|^Fixes DIA-n$/gm)
    expect(outline).toEqual([
      ...PARTS.flatMap((name) => [`## ${name}`, '<!--']),
      ...['<details>', '<!--', '</details>', '<!--', 'Fixes DIA-n'],
    ])
  })

  it('states the rule in the guide as the script holds it', () => {
    const guide = readFileSync('CONTRIBUTING.md', 'utf8')
    const script = readFileSync('scripts/pull-request-rules.mjs', 'utf8')
    const types = [...(/const TYPES = \[(.+)\]/.exec(script)?.[1] ?? '').matchAll(/\w+/g)].map(
      ([type]) => `\`${type}\``,
    )
    expect(guide).toContain(`\`type\` is one of ${types.join(', ')}.`)
    expect([...guide.matchAll(/^\d\. `## (.+?)`/gm)].map(([, name]) => name)).toEqual(PARTS)
    const agents = readFileSync('AGENTS.md', 'utf8')
    expect(agents).toContain('(CONTRIBUTING.md#branches)')
    expect(agents).toContain('(CONTRIBUTING.md#pull-requests)')
    expect(agents).not.toMatch(/`(feat|fix|docs|chore)\/(\*|dia-)/)
  })
})
