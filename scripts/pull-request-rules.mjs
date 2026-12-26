#!/usr/bin/env node
// scripts/pull-request-rules.mjs
//
// Holds the rules of CONTRIBUTING.md for the name of a branch and the
// description of a pull request. No package to install.
//
//   pre-push  .husky/pre-push, on Node 18+: an app that pushes may not find Bun.
//             Reads on stdin the lines git gives the hook, one per ref: local
//             ref, local oid, remote ref, remote oid.
//   check     .github/workflows/pull-request.yml, on Bun, which turns the
//             description into the page a reader sees. Reads PR_NUMBER, PR_BASE,
//             PR_HEAD, PR_DRAFT and PR_BODY.
//
// Exits 1 when a rule is broken. Names and descriptions are written by anyone,
// and GitHub runs a log line that starts with "::" as a command: the check
// prints neither of them.

import { readFileSync } from 'node:fs'

// ================================= RULES =================================

const TYPES = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'ci', 'chore']
const LONG_LIVED_BRANCHES = ['dev', 'staging', 'main']
const RELEASE_PREFIX = 'release-please--'
const PARTS = ['Why', 'What changes', 'Pictures', 'Try it', 'Risk']

// The rules came after this pull request: it and the ones before it pass.
const LAST_EXEMPT_PULL_REQUEST = 132

// "dia-" and a digit always opens an issue number, so "feat/dia-90" has no
// topic, rather than the topic "dia-90".
const BRANCH_RE = new RegExp(`^(?:${TYPES.join('|')})/(?:dia-[1-9]\\d*-)?(?!dia-\\d)[a-z0-9]+(?:-[a-z0-9]+){1,4}$`)

const EXPECTED_NAME = `  Expected: type/dia-N-short-topic, or type/short-topic when there is no issue.
            type is ${TYPES.join(', ')}.
            The topic is two to five lowercase words, joined by hyphens.
  Example:  feat/dia-90-agent-colours`

const isRelease = (name) => name.startsWith(RELEASE_PREFIX)
const isAcceptedName = (name) => LONG_LIVED_BRANCHES.includes(name) || isRelease(name) || BRANCH_RE.test(name)

// ============================== DESCRIPTION ==============================

const ISSUE_LINE_RE = /^[\s<]*fixes dia-(?:\d+|n)(?:,\s*dia-\d+)*\.?\s*$/i
// "None:", then why, on the same line: one word at least.
const NONE_RE = /^\s*None:.*[\p{L}\p{N}]/mu

// What the text of a part keeps of the page's tags. The author cannot write
// these: every "<" of the author's own is taken out. None holds a letter or a
// digit, which would pass for a word.
const IMAGE = '<*>'
// GitHub shows an image from the web or from the repository, not from a disk or from data in the text.
const SHOWN_SOURCE_RE = /^\s*(?:https?:|(?![\w+.-]*:)[^\s#])/i
const FOLD = '<+>'
const NOT_PLAIN = '<'
const NOT_PLAIN_TAGS = 'li, blockquote, pre, code, table, summary, h1, h3, h4, h5, h6'

// Bun takes a heading right under a table for a row of it, and one after an empty
// "- [ ]" for its text. GitHub does not, so both are left as plain lines.
const PAGE_OPTIONS = { tagFilter: true, tables: false, tasklists: false }

/**
 * The parts of a description, in the order the page shows them: each `h2`, and
 * the text under it without the comments. A line inside a list, a quote, code or
 * a heading starts with NOT_PLAIN, so it is never a "None:" line.
 */
function readParts(markdown) {
  const { Bun, HTMLRewriter } = globalThis
  const parts = []
  const add = (text) => {
    if (parts.length > 0) parts.at(-1).text += text
  }
  let isQuoted = false
  let isPart = false
  let isName = false
  let isPlain = true

  // Handlers run in this order for one element or text, the document's last.
  new HTMLRewriter()
    .on('li h2, blockquote h2', { element: () => void (isQuoted = true) })
    .on('h2', {
      element() {
        isPart = !isQuoted
        isQuoted = false
        if (isPart) parts.push({ name: '', text: '' })
      },
      text: () => void (isName = isPart),
    })
    .on('details', { element: () => add(FOLD) })
    .on('br', { element: () => add('\n') })
    .on('img', { element: (image) => add(SHOWN_SOURCE_RE.test(image.getAttribute('src') ?? '') ? IMAGE : '') })
    .on(NOT_PLAIN_TAGS, { text: () => void (isPlain = false) })
    .onDocument({
      text(chunk) {
        const text = chunk.text.replaceAll('<', '&')
        if (isName) parts.at(-1).name += text
        else add(isPlain ? text : text.replace(/^(?=.)/gm, NOT_PLAIN))
        isName = false
        isPlain = true
      },
    })
    .transform(Bun.markdown.html(markdown, PAGE_OPTIONS))
  // What is left of the entities is signs: &amp; &lt; &quot;
  return parts.map(({ name, text }) => ({ name: name.trim(), text: text.replace(/&#?\w+;/g, '&') }))
}

const saysSomething = (text) =>
  text.includes(IMAGE) || text.split('\n').some((line) => !ISSUE_LINE_RE.test(line) && /[\p{L}\p{N}]/u.test(line))

/** The longest run of names that already follows PARTS: a name outside it is the one to move. */
function inOrder(names) {
  let best = []
  const endingAt = names.map(() => [])
  names.forEach((name, i) => {
    for (let j = 0; j < i; j++) {
      const follows = PARTS.indexOf(names[j]) < PARTS.indexOf(name)
      if (follows && endingAt[j].length > endingAt[i].length) endingAt[i] = endingAt[j]
    }
    endingAt[i] = [...endingAt[i], name]
    if (endingAt[i].length > best.length) best = endingAt[i]
  })
  return best
}

function descriptionProblems(markdown) {
  const found = new Map()
  for (const { name, text } of readParts(markdown)) {
    if (PARTS.includes(name) && !found.has(name)) found.set(name, text)
  }
  const names = [...found.keys()]
  const ordered = inOrder(names)

  return PARTS.flatMap((name, i) => {
    const heading = `"## ${name}"`
    if (!found.has(name)) return [`${heading} is missing.`]
    const problems = []
    if (!ordered.includes(name)) {
      const place = i > 0 ? `after "## ${PARTS[i - 1]}"` : `before "## ${PARTS[1]}"`
      problems.push(`${heading} is out of order: it goes ${place}.`)
    }
    // The folded block and the issue line come after the five parts: they are not what the last one says.
    const text = name === names.at(-1) ? found.get(name).split(FOLD)[0] : found.get(name)
    if (!saysSomething(text)) problems.push(`${heading} is empty, or holds only the hint of the template.`)
    else if (name === 'Pictures' && !text.includes(IMAGE) && !NONE_RE.test(text)) {
      problems.push(`${heading} has no image, and no line that starts with "None:" and says why.`)
    }
    return problems
  })
}

// ================================= HOOK ==================================

const NEW_NAME = 'type/dia-N-short-topic'
const HEADS = 'refs/heads/'

const isAbsent = (oid) => /^0+$/.test(oid)
const shellQuote = (value) => (/^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`)

/** How to get a right name, whatever was pushed: a branch, HEAD, or a commit that no branch names. */
function renameCommand(localRef) {
  if (localRef.startsWith(HEADS)) return `git branch -m ${shellQuote(localRef.slice(HEADS.length))} ${NEW_NAME}`
  if (localRef === 'HEAD') return `git branch -m ${NEW_NAME}`
  return `git branch ${NEW_NAME} ${shellQuote(localRef)}`
}

function refusal({ localRef, remoteRef }) {
  const lines = [
    `The branch name ${shellQuote(remoteRef.slice(HEADS.length))} breaks the rule.`,
    EXPECTED_NAME,
    `  Rename:   ${renameCommand(localRef)}`,
  ]
  if (localRef.startsWith(HEADS) && localRef !== remoteRef) {
    lines.push('            Then push it without ":" and another name: the name on the remote is the one that counts.')
  }
  return lines.join('\n')
}

function prePush() {
  const refused = readFileSync(0, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      // From the right: what was typed as the local ref can hold spaces.
      const [remoteOid, remoteRef, localOid, ...local] = line.split(' ').reverse()
      return { localRef: local.reverse().join(' '), localOid, remoteRef, remoteOid }
    })
    .filter(({ localOid, remoteOid }) => isAbsent(remoteOid) && !isAbsent(localOid))
    .filter(({ remoteRef }) => remoteRef.startsWith(HEADS) && !isAcceptedName(remoteRef.slice(HEADS.length)))
  if (refused.length === 0) return 0
  console.error(
    `${refused.map(refusal).join('\n\n')}\n\nNothing was pushed. The rule is in CONTRIBUTING.md, "Branches".`,
  )
  return 1
}

// ================================= CHECK =================================

function check() {
  if (!globalThis.Bun?.markdown) {
    console.error('This check needs Bun, in the version that package.json names, to read the description.')
    return 1
  }
  const { PR_NUMBER = '', PR_BASE = '', PR_HEAD = '', PR_DRAFT = '', PR_BODY = '' } = process.env
  if (!/^\d+$/.test(PR_NUMBER) || !PR_BASE || !PR_HEAD || !/^(?:true|false)$/.test(PR_DRAFT)) {
    console.error('PR_NUMBER, PR_BASE, PR_HEAD and PR_DRAFT must describe the pull request.')
    return 2
  }
  if (Number(PR_NUMBER) <= LAST_EXEMPT_PULL_REQUEST) {
    console.log(`Not checked: the rules start after pull request #${LAST_EXEMPT_PULL_REQUEST}.`)
    return 0
  }

  const nameIsRight = isAcceptedName(PR_HEAD)
  if (nameIsRight) console.log('Branch name: right.')
  else {
    console.log(`Branch name: it breaks the rule.\n${EXPECTED_NAME}`)
    console.log('  GitHub can close a pull request when its branch is renamed: push a new branch and open a new one.')
  }

  let problems = []
  if (PR_BASE !== 'dev') console.log('Description: not checked, the pull request does not go into dev.')
  else if (isRelease(PR_HEAD)) console.log('Description: not checked on a release.')
  else if (PR_DRAFT === 'true')
    console.log('Description: not checked on a draft. It is once the pull request is ready.')
  else {
    problems = descriptionProblems(PR_BODY)
    console.log(problems.length === 0 ? 'Description: right.' : 'Description: these parts need work.')
    for (const problem of problems) console.log(`  ${problem}`)
    if (problems.length > 0) console.log(`  The order is: ${PARTS.join(', ')}.`)
  }

  if (nameIsRight && problems.length === 0) return 0
  console.log('The rules are in CONTRIBUTING.md, "Branches" and "Pull requests".')
  return 1
}

const command = { 'pre-push': prePush, check }[process.argv[2]]
if (!command)
  console.error('Usage: node scripts/pull-request-rules.mjs pre-push, or bun scripts/pull-request-rules.mjs check')
process.exitCode = command ? command() : 2
