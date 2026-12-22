import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComponentDef } from '../../shared/components'
import { api, type ComponentCandidate, type ComponentLibrary } from '../lib/api'
import {
  COMPONENT_DRAG_TYPE,
  goToMain,
  makeComponent,
  placeComponent,
  removeComponent,
  renameComponent,
} from '../lib/components'
import { useT } from '../lib/i18n'
import { cn } from '@/lib/utils'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import {
  ComponentIcon,
  EditIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  TargetIcon,
  TrashIcon,
  UpdateIcon,
} from './ui/icons'
import { IconButton } from './ui/icon-button'
import { Input } from './ui/input'
import { Pressable } from './ui/pressable'
import { SearchField } from './ui/search-field'
import { FailureLine } from './FailureLine'
import { MenuGlyph } from './MainMenu'

/** A component's sheet in an inert iframe: no scripts, no clicks, scaled to the card. */
function ComponentThumb({ def, canvasId }: { def: ComponentDef; canvasId: string }) {
  const t = useT()
  const [sheet, setSheet] = useState<{ key: string; html: string; width: number; height: number } | null>(null)
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const key = `${def.id}:${def.rev}`
  /* the panel is resizable, so the sheet scales to the card it is in */
  const box = useRef<HTMLDivElement>(null)
  const [boxWidth, setBoxWidth] = useState(0)
  useEffect(() => {
    if (!box.current) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBoxWidth(entry.contentRect.width)
    })
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    let live = true
    api
      .componentPreview(canvasId, def.id)
      .then((next) => {
        if (live) setSheet({ key, ...next })
      })
      .catch(() => {
        if (live) setFailedKey(key)
      })
    return () => {
      live = false
    }
  }, [canvasId, def.id, key])
  const ready = sheet?.key === key && boxWidth > 0
  const scale = ready ? boxWidth / sheet.width : 1
  return (
    <div ref={box} className="w-full">
      {ready ? (
        <div className="overflow-hidden rounded-row bg-surface shadow-ring" style={{ height: sheet.height * scale }}>
          <iframe
            title={t('components.previewTitle', { name: def.name })}
            sandbox=""
            srcDoc={sheet.html}
            tabIndex={-1}
            className="pointer-events-none origin-top-left border-0"
            style={{ width: sheet.width, height: sheet.height, transform: `scale(${scale})` }}
          />
        </div>
      ) : (
        <div className="grid h-16 place-items-center rounded-row bg-fill px-2 text-caption text-ink-2">
          {failedKey === key && t('components.previewUnavailable')}
        </div>
      )}
    </div>
  )
}

/** The card's name as a field: Enter or a blur saves, Escape puts it back. */
function ComponentNameInput({ def, onDone }: { def: ComponentDef; onDone: () => void }) {
  const t = useT()
  const finished = useRef(false)
  function finish(input: HTMLInputElement, save: boolean) {
    if (finished.current) return
    finished.current = true
    if (save) void renameComponent(def, input.value)
    onDone()
  }
  return (
    <Input
      autoFocus
      aria-label={t('components.nameAria')}
      variant="bare"
      inputSize="auto"
      className="h-5 min-w-0 flex-1 rounded-tag bg-fill px-1 text-ink shadow-field-focus md:text-body"
      defaultValue={def.name}
      onFocus={(event) => event.target.select()}
      onBlur={(event) => finish(event.currentTarget, true)}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
        event.preventDefault()
        finish(event.currentTarget, event.key === 'Enter')
      }}
    />
  )
}

/** A row of a card's "…": the glyph column of the editor's menus, then the label. */
function CardMenuRow({
  icon,
  label,
  tone,
  onSelect,
}: {
  icon: ReactNode
  label: string
  tone?: 'danger'
  onSelect: () => void
}) {
  return (
    <DropdownMenuItem
      tone={tone}
      className={tone === 'danger' ? '[&>[aria-hidden]]:text-danger' : undefined}
      onSelect={onSelect}
    >
      <MenuGlyph>{icon}</MenuGlyph>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </DropdownMenuItem>
  )
}

/** The library rail: what this canvas has, what it could turn into components,
 *  and what other canvases offer. */
export function ComponentsPanel() {
  const t = useT()
  const canvasId = useStore((s) => s.canvas?.id)
  const components = useStore((s) => s.canvas?.components)
  const canEdit = useStore(canEditOpenCanvas)
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState<ComponentCandidate[] | null>(null)
  const [libraries, setLibraries] = useState<ComponentLibrary[] | null>(null)
  /* the two lists asked for below the cards, while they load and if they fail */
  const [asking, setAsking] = useState<'candidates' | 'libraries' | null>(null)
  const [failed, setFailed] = useState<{ candidates?: boolean; libraries?: boolean }>({})
  const [confirmDelete, setConfirmDelete] = useState<ComponentDef | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  /* Rename picked from the menu opens the field once the menu has closed, in
     place of the focus it would hand back to its trigger, which would blur the
     new field at once */
  const renameFromMenu = useRef(false)

  const shown = useMemo(() => {
    const wanted = query.trim().toLowerCase()
    return [...(components ?? [])]
      .filter((def) => !wanted || `${def.name} ${def.description}`.toLowerCase().includes(wanted))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [components, query])

  if (!canvasId) return null
  async function ask<T>(list: 'candidates' | 'libraries', request: Promise<T>, show: (answer: T | null) => void) {
    setAsking(list)
    setFailed((now) => ({ ...now, [list]: false }))
    try {
      show(await request)
    } catch {
      show(null)
      setFailed((now) => ({ ...now, [list]: true }))
    } finally {
      setAsking((now) => (now === list ? null : now))
    }
  }
  const scan = () => ask('candidates', api.componentCandidates(canvasId), setCandidates)
  const browse = () => ask('libraries', api.componentLibraries(canvasId), setLibraries)
  const convert = async (candidate: ComponentCandidate) => {
    const frame = useStore.getState().canvas?.frames.find((f) => f.id === candidate.example.frame_id)
    if (!frame) return
    await makeComponent(frame, candidate.example.element, candidate.suggested_name, true)
    await scan()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-3" data-slot="components-panel">
      <SearchField
        className="flex-none max-md:h-10"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('components.search')}
      />
      {shown.length === 0 && (
        <p className="m-0 px-3 py-6 text-center text-label text-ink-3">
          {components?.length ? t('components.noMatch') : t('components.empty')}
        </p>
      )}
      {shown.map((def) => (
        <article key={def.id} className="mb-1.5 flex flex-none flex-col gap-0.5" data-component-card={def.name}>
          {/* the card is picked up and dropped onto the canvas; the menu holds the rest */}
          <div
            draggable={canEdit && renaming !== def.id}
            aria-label={canEdit ? t('components.dragHint', { name: def.name }) : def.name}
            className={cn('flex w-full flex-col gap-1.5 text-left', canEdit && 'cursor-grab active:cursor-grabbing')}
            onDragStart={(event) => {
              event.dataTransfer.setData(COMPONENT_DRAG_TYPE, def.id)
              event.dataTransfer.effectAllowed = 'copy'
            }}
          >
            <ComponentThumb def={def} canvasId={canvasId} />
            <span className="flex min-w-0 items-center gap-1.5 pl-1.5 text-body text-ink">
              <ComponentIcon size="rail" className="flex-none text-signal" />
              {renaming === def.id ? (
                <ComponentNameInput def={def} onDone={() => setRenaming(null)} />
              ) : (
                <span
                  className="truncate"
                  title={def.name}
                  onDoubleClick={canEdit ? () => setRenaming(def.id) : undefined}
                >
                  {def.name}
                </span>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    size="sm"
                    className="ml-auto flex-none"
                    aria-label={t('components.moreActions', { name: def.name })}
                    data-component-menu
                  >
                    <MoreHorizontalIcon size="rail" aria-hidden />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  width="md"
                  onCloseAutoFocus={(event) => {
                    if (!renameFromMenu.current) return
                    renameFromMenu.current = false
                    event.preventDefault()
                    setRenaming(def.id)
                  }}
                >
                  {canEdit && (
                    <CardMenuRow
                      icon={<PlusIcon />}
                      label={t('components.insertInstance')}
                      onSelect={() => void placeComponent(def)}
                    />
                  )}
                  {canEdit && (
                    <CardMenuRow
                      icon={<EditIcon />}
                      label={t('components.rename')}
                      onSelect={() => {
                        renameFromMenu.current = true
                      }}
                    />
                  )}
                  <CardMenuRow icon={<TargetIcon />} label={t('components.goToMain')} onSelect={() => goToMain(def)} />
                  {canEdit && def.source && (
                    <CardMenuRow
                      icon={<UpdateIcon />}
                      label={t('components.pullUpdate')}
                      onSelect={() => {
                        const notice = useStore.getState().pushNotice
                        api
                          .syncComponent(canvasId, def.id)
                          .then(({ updated }) =>
                            notice(updated ? t('components.pulled', { name: def.name }) : t('components.upToDate')),
                          )
                          .catch(() => notice(t('components.pullFailed', { name: def.name })))
                      }}
                    />
                  )}
                  {canEdit && (
                    <>
                      <DropdownMenuSeparator />
                      <CardMenuRow
                        tone="danger"
                        icon={<TrashIcon />}
                        label={t('components.deleteComponent')}
                        onSelect={() => setConfirmDelete(def)}
                      />
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          </div>
          {def.description && <p className="m-0 line-clamp-2 px-1.5 text-caption text-ink-2">{def.description}</p>}
        </article>
      ))}
      <ConfirmDialog
        open={!!confirmDelete}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title={t('components.deleteConfirmTitle', { name: confirmDelete?.name ?? '' })}
        description={t('components.deleteConfirmDescription')}
        confirmLabel={t('components.deleteComponent')}
        destructive
        onConfirm={() => {
          const target = confirmDelete
          setConfirmDelete(null)
          if (target) void removeComponent(target)
        }}
      />
      {canEdit && (
        <div className="flex flex-none flex-col gap-1.5 border-t border-line-soft pt-3">
          <Button size="sm" className="max-md:h-10" disabled={asking === 'candidates'} onClick={() => void scan()}>
            <SearchIcon size="rail" /> {t('components.findRepeated')}
          </Button>
          {failed.candidates && <FailureLine className="px-1.5 py-1">{t('components.scanFailed')}</FailureLine>}
          {candidates?.length === 0 && (
            <p className="m-0 px-1.5 py-1 text-caption text-ink-2">{t('components.nothingRepeats')}</p>
          )}
          {candidates?.map((candidate) => (
            <div
              key={`${candidate.example.frame_id}:${candidate.example.element}`}
              className="flex flex-col items-start gap-0.5 rounded-row bg-fill px-2.5 py-2"
            >
              <span className="max-w-full truncate text-body text-ink" title={candidate.suggested_name}>
                {candidate.suggested_name}
              </span>
              <span className="line-clamp-2 max-w-full break-words text-caption text-ink-2">
                {t('components.copiesInFrames', { copies: candidate.occurrences, count: candidate.frames })}
                {candidate.sample_text ? `, “${candidate.sample_text.trim()}”` : ''}
              </span>
              <Button size="inline" variant="link" className="mt-1" onClick={() => void convert(candidate)}>
                {t('components.makeAndLink')}
              </Button>
            </div>
          ))}
          <Button size="sm" className="max-md:h-10" disabled={asking === 'libraries'} onClick={() => void browse()}>
            <PlusIcon size="rail" /> {t('components.importFromCanvas')}
          </Button>
          {failed.libraries && <FailureLine className="px-1.5 py-1">{t('components.librariesFailed')}</FailureLine>}
          {libraries?.length === 0 && (
            <p className="m-0 px-1.5 py-1 text-caption text-ink-2">{t('components.noLibraries')}</p>
          )}
          {libraries?.map((library) => (
            <div key={library.id} className="flex flex-col">
              <span className="truncate px-1.5 pt-1.5 pb-1 text-caption text-ink-3" title={library.name}>
                {library.name}
              </span>
              {library.components.map((entry) => (
                <Pressable
                  key={entry.id}
                  title={entry.name}
                  className="flex h-[30px] items-center gap-1.5 rounded-row px-1.5 text-body max-md:h-10 text-ink transition-colors duration-fast hover:bg-fill-2 hover:duration-instant"
                  onClick={() => {
                    api
                      .importComponent(canvasId, library.id, entry.id)
                      .then(() => useStore.getState().pushNotice(t('components.imported', { name: entry.name })))
                      .catch((error: unknown) =>
                        useStore
                          .getState()
                          .pushNotice(error instanceof Error ? error.message : t('components.importFailed')),
                      )
                  }}
                >
                  <ComponentIcon size="rail" className="flex-none text-signal" />
                  <span className="truncate">{entry.name}</span>
                </Pressable>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
