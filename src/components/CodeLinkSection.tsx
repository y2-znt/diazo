import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import { codeLinkLabel, type CodeLink, type CodeLinkKind } from '../../shared/codeLinks'
import type { CodeSuggestion } from '../../shared/codeSuggest'
import { api, errorMessage } from '../lib/api'
import { t as translate, useT } from '../lib/i18n'
import { Button } from './ui/button'
import { LinkIcon } from './ui/icons'
import { Input } from './ui/input'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

/* The Inspector's "Code" line: where this frame — or the component it is the
   main of — lives in the linked repo, and the button that opens the choices
   (type a file, look for one, remove the link). A suggestion comes from the
   caller's own linked project (repo_search + repo_list, server-side); saving
   only stores the mapping, the repo is never written.

   On a phone the choices unfold under the line, in the sheet itself: a popover
   would sit outside the sheet, whose focus trap takes every field in it back,
   so no file could be typed (`PagesFoot` does the same). */

export interface CodeLinkTarget {
  kind: CodeLinkKind
  id: string
  /** shown for a component target: "Component “Button”" */
  name?: string
}

/** The canvas listens on window: a key pressed on a button here is not a tool. */
function keepKeys(e: KeyboardEvent) {
  e.stopPropagation()
}

/** The choices open at the foot of the sheet, often under its fold. */
function bringIntoView(choices: HTMLElement | null) {
  choices?.scrollIntoView({ block: 'nearest' })
}

export function CodeLinkSection({
  canvasId,
  target,
  canEdit,
  inSheet = false,
}: {
  canvasId: string
  target: CodeLinkTarget
  canEdit: boolean
  /** the Inspector fills a phone's sheet */
  inSheet?: boolean
}) {
  const t = useT()
  const choicesId = useId()
  const [link, setLink] = useState<CodeLink | null>(null)
  const [open, setOpen] = useState(false)
  const [path, setPath] = useState('')
  const [exportName, setExportName] = useState('')
  const [suggestions, setSuggestions] = useState<CodeSuggestion[] | null>(null)
  const [repo, setRepo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    /* the parent keys this section by target, so a new target starts fresh */
    let live = true
    api
      .codeLinks(canvasId)
      .then(({ links }) => {
        if (!live) return
        setLink(links.find((l) => l.targetKind === target.kind && l.targetId === target.id) ?? null)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [canvasId, target.kind, target.id])

  async function save(next: { path: string; exportName: string | null; source: CodeLink['source'] }) {
    setBusy(true)
    setError(null)
    try {
      const res = await api.putCodeLink(canvasId, { targetKind: target.kind, targetId: target.id, ...next })
      setLink(res.link)
      setOpen(false)
    } catch (e) {
      setError(errorMessage(e, translate('inspector.codeLinkFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setBusy(true)
    try {
      await api.deleteCodeLink(canvasId, target.kind, target.id)
      setLink(null)
      setOpen(false)
    } catch (e) {
      setError(errorMessage(e, translate('inspector.codeLinkFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function suggest() {
    setBusy(true)
    setError(null)
    try {
      const res = await api.suggestCodeLinks(canvasId, target.kind, target.id)
      setSuggestions(res.suggestions)
      setRepo(res.repo)
    } catch (e) {
      setError(errorMessage(e, translate('inspector.codeLinkFailed')))
    } finally {
      setBusy(false)
    }
  }

  /* each opening starts from what is saved */
  function toggle(next: boolean) {
    if (next) {
      setPath(link?.path ?? '')
      setExportName(link?.exportName ?? '')
      setSuggestions(null)
      setError(null)
    }
    setOpen(next)
  }

  const label = link ? codeLinkLabel(link) : null
  const file = label ? label.lastIndexOf('/') + 1 : 0
  const opener = 'h-7 rounded-pill max-md:h-10'
  const openerLabel = (
    <>
      {!label && <LinkIcon className="size-3.5" />}
      {label ? t('inspector.codeLinkEdit') : t('inspector.codeLinkAdd')}
    </>
  )
  const choices = (
    <>
      {target.kind === 'component' && target.name && (
        <p className="text-caption text-ink-3">{t('inspector.codeLinkComponent', { name: target.name })}</p>
      )}
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (path.trim()) void save({ path, exportName: exportName.trim() || null, source: 'manual' })
        }}
      >
        <Input
          aria-label={t('inspector.codeLinkPath')}
          className="max-md:h-10"
          placeholder="src/components/Button.tsx"
          value={path}
          onChange={(e) => setPath(e.target.value)}
        />
        <Input
          aria-label={t('inspector.codeLinkExport')}
          className="max-md:h-10"
          placeholder="Button"
          value={exportName}
          onChange={(e) => setExportName(e.target.value)}
        />
        <div className="flex items-center gap-1.5">
          <Button type="submit" className="rounded-pill max-md:h-10" disabled={busy || !path.trim()}>
            {t('inspector.codeLinkSave')}
          </Button>
          {link ? (
            <Button variant="ghost" className="rounded-pill max-md:h-10" disabled={busy} onClick={() => void remove()}>
              {t('inspector.codeLinkRemove')}
            </Button>
          ) : (
            <Button
              variant="ghost"
              className="rounded-pill max-md:h-10"
              disabled={busy}
              title={t('inspector.codeLinkSuggestTitle')}
              onClick={() => void suggest()}
            >
              {busy ? t('inspector.codeLinkSuggesting') : t('inspector.codeLinkSuggest')}
            </Button>
          )}
        </div>
      </form>
      {suggestions && suggestions.length === 0 && (
        <p className="text-caption text-ink-3">{t('inspector.codeLinkNoSuggestions', { repo })}</p>
      )}
      {suggestions && suggestions.length > 0 && (
        <ul className="flex list-none flex-col gap-1">
          {suggestions.map((s) => (
            <li key={s.path} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-caption text-ink-2" title={s.path}>
                {codeLinkLabel(s)}
              </span>
              <Button
                size="sm"
                className="rounded-pill max-md:h-10"
                disabled={busy}
                onClick={() => void save({ path: s.path, exportName: s.exportName, source: 'suggested' })}
              >
                {t('inspector.codeLinkUse')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-caption text-danger">{error}</p>}
    </>
  )
  return (
    <>
      <div className="flex min-h-7 items-center gap-2" data-testid="code-link">
        {label ? (
          /* the folders give way first: the file is the part that says which */
          <p className="flex min-w-0 flex-1 font-mono text-micro text-ink" title={label}>
            <span className="min-w-0 truncate text-ink-3">{label.slice(0, file)}</span>
            <span className="min-w-0 max-w-full shrink-0 truncate">{label.slice(file)}</span>
          </p>
        ) : (
          <p className="min-w-0 flex-1 truncate text-body text-ink-2">{t('inspector.codeLinkNone')}</p>
        )}
        {canEdit && inSheet && (
          <Button
            className={opener}
            aria-expanded={open}
            aria-controls={open ? choicesId : undefined}
            onClick={() => toggle(!open)}
          >
            {openerLabel}
          </Button>
        )}
        {canEdit && !inSheet && (
          <Popover open={open} onOpenChange={toggle}>
            <PopoverTrigger asChild>
              <Button className={opener}>{openerLabel}</Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className="flex flex-col gap-2 p-3"
              data-testid="code-link-choices"
              onKeyDown={keepKeys}
              onEscapeKeyDown={(e) => e.stopPropagation()}
            >
              {choices}
            </PopoverContent>
          </Popover>
        )}
      </div>
      {inSheet && open && (
        <div
          id={choicesId}
          ref={bringIntoView}
          className="flex scroll-mb-3.5 flex-col gap-2 pt-2.5"
          data-testid="code-link-choices"
          onKeyDown={keepKeys}
        >
          {choices}
        </div>
      )}
    </>
  )
}
