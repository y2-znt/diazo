import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  hasLocalRepo,
  linkLocalProject,
  refreshLocalRepo,
  repoDeviceId,
  unlinkLocalProject,
  useLocalRepo,
} from '../lib/localRepo'
import { FolderIcon, FolderPlusIcon } from './ui/icons'
import { Dot } from './ui/dot'
import type { GuidelineDoc, MemoryProposal, MemoryReference } from '../../shared/types'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { api, errorMessage } from '../lib/api'
import { timeAgo } from '../lib/time'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Field } from './ui/field'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { PanelBody } from './ui/panel'
import { ListHint, ListItem, ListMeta, ListRow, ListSection, ListSummary, ListTitle } from './ui/list'
import { MarkdownBlock, Modal, ModalActions, ModalLede, ModalSpacer, ModalTitle } from './ui/modal'
import { ConfirmDialog } from './ui/alert-dialog'
import { Skeleton } from './ui/skeleton'
import { FailureLine } from './FailureLine'
import { SkillModal } from './SkillModal'
import { getLocale, t as translate, useT } from '@/lib/i18n'

const MAX_GUIDELINE_CHARS = 24_000
const MAX_TITLE_CHARS = 80

/* Timestamp/author line under a modal heading. */
const meta = 'mt-1 text-caption text-ink-2'

/* An action on a section line: its label ends where the rows' text does. */
const SECTION_ACTION = '-my-1 -mr-[9px] flex-none'

/** Pretty display name: explicit title, else the prettified slug. */
function guideTitle(doc: Pick<GuidelineDoc, 'name' | 'title'>): string {
  return doc.title ?? doc.name.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function summarize(markdown: string): string {
  for (const raw of markdown.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim()
    if (line) return line.length > 90 ? line.slice(0, 87) + '…' : line
  }
  return ''
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/** The Memory tab in the side panel: the canvas's design brain. References
 *  (pinned exemplar frames), Rules (the style guides), Decisions (captured
 *  feedback) — plus pending distiller proposals to accept or dismiss. */
export function MemoryPanel() {
  const canvasId = useStore((s) => s.canvas?.id)
  const docs = useStore((s) => s.canvas?.guidelines ?? [])
  const skills = useStore((s) => s.canvas?.skills ?? [])
  const references = useStore((s) => s.canvas?.references ?? [])
  const decisions = useStore((s) => s.decisions)
  const proposals = useStore((s) => s.proposals)
  /* view and comment links read Memory; they do not curate it */
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  /** slug of the open guide, '' = create a new one, null = closed */
  const [openGuide, setOpenGuide] = useState<string | null>(null)
  const [openRef, setOpenRef] = useState<string | null>(null)
  /** name of the open skill, '' = create a new one, null = closed */
  const [openSkill, setOpenSkill] = useState<string | null>(null)
  const t = useT()

  if (!canvasId) return null

  const pending = readOnly ? [] : proposals.filter((p) => p.status === 'pending')
  const empty = docs.length === 0 && references.length === 0 && decisions.length === 0 && pending.length === 0

  return (
    <PanelBody className="flex flex-col py-2 [&>*]:flex-none">
      {empty && (
        <div className="mx-3 mt-1 mb-2 flex flex-col gap-2 rounded-card bg-fill p-3">
          <p className="m-0 text-body font-medium text-ink">{t('panels.memoryIntro')}</p>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-caption text-ink-2">
            <li>
              <span className="font-medium text-ink">{t('panels.memoryReferences')}</span>{' '}
              {t('panels.memoryIntroReferences')}
            </li>
            <li>
              <span className="font-medium text-ink">{t('panels.memoryRules')}</span> {t('panels.memoryIntroRules')}
            </li>
            <li>
              <span className="font-medium text-ink">{t('panels.memoryDecisions')}</span>{' '}
              {t('panels.memoryIntroDecisions')}
            </li>
          </ul>
        </div>
      )}

      {pending.map((p) => (
        <SuggestionCard key={p.id} canvasId={canvasId} proposal={p} />
      ))}

      <LocalProjectRow canvasId={canvasId} />

      <ListSection>
        <span>{t('panels.memoryReferences')}</span>
      </ListSection>
      {references.length === 0 ? (
        <ListHint>{t('panels.memoryNoReferences')}</ListHint>
      ) : (
        references.map((r) => (
          <ListRow key={r.id} onClick={() => setOpenRef(r.id)}>
            <RefPreview reference={r} maxHeight={150} className="overflow-hidden rounded-control" />
            <ListTitle className="mt-1.5" title={r.title}>
              {r.title}
            </ListTitle>
            <ListMeta>
              {r.pinnedBy} · {timeAgo(r.pinnedAt)}
            </ListMeta>
          </ListRow>
        ))
      )}

      <ListSection>
        <span>{t('panels.memoryRules')}</span>
        {!readOnly && (
          <Button variant="ghost" size="sm" className={SECTION_ACTION} onClick={() => setOpenGuide('')}>
            {t('panels.memoryNew')}
          </Button>
        )}
      </ListSection>
      {docs.length === 0 && <ListHint>{t('panels.memoryRulesHint')}</ListHint>}
      {docs.map((d) => (
        <ListRow key={d.name} onClick={() => setOpenGuide(d.name)}>
          <ListTitle>{guideTitle(d)}</ListTitle>
          <ListSummary>{summarize(d.markdown)}</ListSummary>
          <ListMeta>
            {d.updatedBy} · {timeAgo(d.updatedAt)}
          </ListMeta>
        </ListRow>
      ))}

      <ListSection>
        <span>{t('panels.skills')}</span>
        {!readOnly && (
          <Button variant="ghost" size="sm" className={SECTION_ACTION} onClick={() => setOpenSkill('')}>
            {t('panels.memoryNew')}
          </Button>
        )}
      </ListSection>
      {skills.length === 0 && <ListHint>{t('panels.skillsHint')}</ListHint>}
      {skills.map((skill) => (
        <ListRow key={skill.name} onClick={() => setOpenSkill(skill.name)}>
          <ListTitle>/{skill.name}</ListTitle>
          <ListSummary>{skill.description}</ListSummary>
          <ListMeta>
            {skill.updatedBy} · {timeAgo(skill.updatedAt)}
          </ListMeta>
        </ListRow>
      ))}

      {decisions.length > 0 && (
        <>
          <ListSection>
            <span>{t('panels.memoryDecisions')}</span>
          </ListSection>
          {decisions.slice(0, 20).map((d) => (
            <ListItem
              key={d.id}
              className="flex-none gap-0.5 border-b-0 py-2"
              title={d.summary ? `${d.from}: “${d.text}”` : undefined}
            >
              <span className="text-body break-words text-ink">{d.summary ?? `“${d.text}”`}</span>
              <ListMeta>
                {d.from}
                {d.agentName ? ` ${t('panels.memoryToAgent', { agent: d.agentName })}` : ''} · {timeAgo(d.at)}
                {d.distilledAt ? ` · ${t('panels.memoryDistilled')}` : ''}
              </ListMeta>
            </ListItem>
          ))}
        </>
      )}

      {openGuide !== null && (
        <GuideModal canvasId={canvasId} name={openGuide || null} onClose={() => setOpenGuide(null)} />
      )}
      {openSkill !== null && (
        <SkillModal canvasId={canvasId} name={openSkill || null} onClose={() => setOpenSkill(null)} />
      )}
      {openRef !== null && (
        <RefModal
          canvasId={canvasId}
          reference={references.find((r) => r.id === openRef) ?? null}
          onClose={() => setOpenRef(null)}
        />
      )}
    </PanelBody>
  )
}

/** A rule the distiller proposes from repeated feedback: an agent's
 *  suggestion, so it wears the agent tone, on an ordinary card. An answer that
 *  did not go through says so here, and the card stays. */
function SuggestionCard({ canvasId, proposal }: { canvasId: string; proposal: MemoryProposal }) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const guide = proposal.guideTitle ?? guideTitle({ name: proposal.guideName })

  function answer(accept: boolean) {
    setBusy(true)
    setFailed(false)
    api
      .resolveProposal(canvasId, proposal.id, accept)
      .catch((error: unknown) => {
        console.error(error)
        setFailed(true)
      })
      .finally(() => setBusy(false))
  }

  return (
    <section
      aria-label={t('panels.memorySuggestion')}
      className="mx-3 mt-1 mb-2 flex flex-none flex-col gap-2 rounded-card bg-fill p-3"
    >
      <Badge tone="agent" className="self-start">
        {t('panels.memorySuggestion')}
      </Badge>
      <p className="m-0 text-body font-medium break-words text-ink">{proposal.rule.replace(/^-\s*/, '')}</p>
      <p className="m-0 text-caption break-words text-ink-2">{proposal.rationale}</p>
      <p className="m-0 truncate text-caption text-ink-2" title={guide}>
        {t('panels.memoryFromDecisions', { count: proposal.basedOn.length })} ·{' '}
        <span className="font-medium text-ink">{guide}</span>
      </p>
      {failed && <FailureLine>{t('panels.memoryAnswerFailed')}</FailureLine>}
      <div className="flex flex-wrap justify-end gap-1.5">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => answer(false)}>
          {t('panels.memoryDismiss')}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => answer(true)}>
          {t('panels.memoryAddToRules')}
        </Button>
      </div>
    </section>
  )
}

/** A pinned reference live: its snapshotted HTML fitted to the width of the
 *  box (never enlarged, a narrow one is centred), the box cut at `maxHeight`. */
function RefPreview({
  reference,
  maxHeight,
  className,
}: {
  reference: MemoryReference
  maxHeight: number
  className?: string
}) {
  const box = useRef<HTMLSpanElement>(null)
  const [width, setWidth] = useState(264)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const watch = new ResizeObserver(() => el.clientWidth && setWidth(el.clientWidth))
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  const scale = Math.min(1, width / reference.width)
  const height = reference.height * scale
  return (
    <span
      ref={box}
      className={cn('block w-full bg-fill-2 shadow-ring', className)}
      style={{ height: Math.min(height, maxHeight) }}
    >
      <span className="mx-auto block overflow-hidden" style={{ width: reference.width * scale, height }}>
        <iframe
          className="pointer-events-none block origin-top-left border-0"
          title={reference.title}
          srcDoc={reference.html}
          sandbox=""
          tabIndex={-1}
          style={{ width: reference.width, height: reference.height, transform: `scale(${scale})` }}
        />
      </span>
    </span>
  )
}

/** One pinned reference in a modal: full-size preview + unpin. */
function RefModal({
  canvasId,
  reference,
  onClose,
}: {
  canvasId: string
  reference: MemoryReference | null
  onClose: () => void
}) {
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const t = useT()
  if (!reference) {
    return (
      <Modal size="xl" onClose={onClose}>
        <ModalTitle className="sr-only">{t('panels.memoryReference')}</ModalTitle>
        <ModalLede>{t('panels.memoryReferenceGone')}</ModalLede>
        <ModalActions>
          <Button variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
        </ModalActions>
      </Modal>
    )
  }
  return (
    <Modal size="xl" onClose={onClose}>
      <>
        <ModalTitle
          className="break-words"
          context={`${Math.round(reference.width)} × ${Math.round(reference.height)}`}
        >
          {reference.title}
        </ModalTitle>
        <div className={meta}>
          {t('panels.memoryPinnedBy', {
            name: reference.pinnedBy,
            date: new Date(reference.pinnedAt).toLocaleString(getLocale()),
          })}
        </div>
        <RefPreview
          reference={reference}
          maxHeight={window.innerHeight * 0.55}
          className="mt-3.5 overflow-x-hidden overflow-y-auto rounded-card"
        />
        {failed && <FailureLine className="mt-3">{t('panels.memoryUnpinFailed')}</FailureLine>}
        <ModalActions>
          {!readOnly && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setBusy(true)
                setFailed(false)
                api
                  .unpinReference(canvasId, reference.id)
                  .then(onClose)
                  .catch((error: unknown) => {
                    console.error(error)
                    setFailed(true)
                  })
                  .finally(() => setBusy(false))
              }}
            >
              {t('panels.memoryUnpin')}
            </Button>
          )}
          <ModalSpacer />
          <Button variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
        </ModalActions>
      </>
    </Modal>
  )
}

type Mode = 'read' | 'edit' | 'history'

/** One design guide in a modal: read, edit (title + markdown), version
 *  history with restore, delete. name = null opens in create mode. */
function GuideModal({ canvasId, name, onClose }: { canvasId: string; name: string | null; onClose: () => void }) {
  const doc = useStore((s) => s.canvas?.guidelines?.find((d) => d.name === name) ?? null)
  const creating = name === null
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const [mode, setMode] = useState<Mode>('read')
  const [titleDraft, setTitleDraft] = useState('')
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const t = useT()

  async function save(slug: string, markdown: string, title?: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.setGuideline(canvasId, slug, markdown, title)
      if (markdown.trim() && !creating) setMode('read')
      else onClose()
    } catch (e) {
      setError(errorMessage(e, t('panels.memorySaveFailed')))
    } finally {
      setBusy(false)
    }
  }

  const editing = creating || mode === 'edit'

  return (
    <Modal size="xl" onClose={() => !busy && onClose()}>
      <>
        {editing ? (
          <>
            <ModalTitle>{creating ? t('panels.memoryNewRule') : t('panels.memoryEditRule')}</ModalTitle>
            <div className="mt-3 flex flex-col gap-3">
              <Field
                labelVariant="form"
                label={t('panels.memoryName')}
                hint={`${t('panels.memoryId')} ${creating ? slugify(titleDraft) || '…' : (doc?.name ?? '')}`}
              >
                <Input
                  variant="well"
                  aria-label={t('panels.memoryName')}
                  autoFocus={creating}
                  placeholder={t('panels.memoryNamePlaceholder')}
                  value={titleDraft}
                  maxLength={MAX_TITLE_CHARS}
                  disabled={busy}
                  onChange={(e) => setTitleDraft(e.target.value)}
                />
              </Field>
              <Field labelVariant="form" label={t('panels.memoryRule')}>
                <Textarea
                  variant="well"
                  className="min-h-[38dvh] resize-y px-3.5 py-3 font-mono leading-[1.65] md:text-label md:leading-[1.65]"
                  aria-label={t('panels.memoryRule')}
                  autoFocus={!creating}
                  placeholder={t('panels.memoryRulePlaceholder')}
                  value={draft}
                  maxLength={MAX_GUIDELINE_CHARS}
                  disabled={busy}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </Field>
            </div>
            {error && <FailureLine className="mt-3">{error}</FailureLine>}
            <ModalActions>
              <span className="text-caption whitespace-nowrap text-ink-2 tabular-nums">
                {draft.length.toLocaleString(getLocale())} / {MAX_GUIDELINE_CHARS.toLocaleString(getLocale())}
              </span>
              <ModalSpacer />
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setError(null)
                  if (creating) onClose()
                  else setMode('read')
                }}
              >
                {t('common.cancel')}
              </Button>
              <Button
                variant="action"
                disabled={busy || !draft.trim() || (creating && !slugify(titleDraft))}
                onClick={() =>
                  creating
                    ? save(slugify(titleDraft), draft, titleDraft.trim())
                    : save(doc!.name, draft, titleDraft.trim() || undefined)
                }
              >
                {busy ? t('panels.memorySaving') : t('common.save')}
              </Button>
            </ModalActions>
          </>
        ) : !doc ? (
          /* deleted while open (possibly by someone else) */
          <>
            <ModalTitle className="sr-only">{t('panels.memoryRule')}</ModalTitle>
            <ModalLede>{t('panels.memoryGuideGone')}</ModalLede>
            <ModalActions>
              <Button variant="ghost" onClick={onClose}>
                {t('common.close')}
              </Button>
            </ModalActions>
          </>
        ) : mode === 'history' ? (
          <GuideHistory
            canvasId={canvasId}
            doc={doc}
            busy={busy}
            onRestore={(markdown) => save(doc.name, markdown)}
            onBack={() => setMode('read')}
          />
        ) : (
          <>
            <ModalTitle className="break-words" context={doc.name}>
              {guideTitle(doc)}
            </ModalTitle>
            <div className={meta}>
              {t('panels.memoryEditedBy', {
                name: doc.updatedBy,
                date: new Date(doc.updatedAt).toLocaleString(getLocale()),
              })}
            </div>
            <MarkdownBlock>{doc.markdown}</MarkdownBlock>
            {error && <FailureLine className="mt-3">{error}</FailureLine>}
            <ModalActions>
              {!readOnly && (
                <Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  {t('common.delete')}
                </Button>
              )}
              <ConfirmDialog
                open={confirmDelete}
                onOpenChange={setConfirmDelete}
                title={t('panels.memoryDeleteTitle', { title: guideTitle(doc) })}
                description={t('panels.memoryDeleteDescription')}
                confirmLabel={t('panels.memoryDeleteConfirm')}
                destructive
                onConfirm={() => save(doc.name, '')}
              />
              <ModalSpacer />
              <Button variant="ghost" disabled={busy} onClick={onClose}>
                {t('common.close')}
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setMode('history')}>
                {t('panels.memoryHistory')}
              </Button>
              {!readOnly && (
                <Button
                  variant="action"
                  disabled={busy}
                  onClick={() => {
                    setTitleDraft(guideTitle(doc))
                    setDraft(doc.markdown)
                    setError(null)
                    setMode('edit')
                  }}
                >
                  {t('panels.memoryEdit')}
                </Button>
              )}
            </ModalActions>
          </>
        )}
      </>
    </Modal>
  )
}

function GuideHistory({
  canvasId,
  doc,
  busy,
  onRestore,
  onBack,
}: {
  canvasId: string
  doc: GuidelineDoc
  busy: boolean
  onRestore: (markdown: string) => void
  onBack: () => void
}) {
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const [versions, setVersions] = useState<{ markdown: string; savedAt: number; savedBy: string }[] | null>(null)
  const [previewIdx, setPreviewIdx] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const t = useT()

  useEffect(() => {
    let alive = true
    api
      .guidelineHistory(canvasId, doc.name)
      .then((h) => alive && setVersions(h))
      .catch((e: unknown) => alive && setError(errorMessage(e, translate('panels.memoryHistoryFailed'))))
    return () => {
      alive = false
    }
  }, [canvasId, doc.name])

  const preview = previewIdx !== null ? versions?.[previewIdx] : undefined

  return (
    <>
      <ModalTitle className="break-words" context={t('panels.memoryHistory')}>
        {guideTitle(doc)}
      </ModalTitle>
      {error && <FailureLine className="mt-3">{error}</FailureLine>}
      {preview ? (
        <>
          <div className={meta}>
            {t(preview.markdown ? 'panels.memorySavedBy' : 'panels.memoryDeletedBy', {
              name: preview.savedBy,
              date: new Date(preview.savedAt).toLocaleString(getLocale()),
            })}
          </div>
          {preview.markdown ? (
            <MarkdownBlock>{preview.markdown}</MarkdownBlock>
          ) : (
            <ModalLede>{t('panels.memoryDeletionVersion')}</ModalLede>
          )}
          <ModalActions>
            <Button variant="ghost" disabled={busy} onClick={() => setPreviewIdx(null)}>
              {t('common.back')}
            </Button>
            <ModalSpacer />
            {!readOnly && (
              <Button
                variant="action"
                disabled={busy || !preview.markdown || preview.markdown === doc.markdown}
                onClick={() => onRestore(preview.markdown)}
              >
                {busy ? t('panels.memoryRestoring') : t('panels.memoryRestore')}
              </Button>
            )}
          </ModalActions>
        </>
      ) : (
        <>
          {versions?.length === 0 && <ModalLede>{t('panels.memoryNoVersions')}</ModalLede>}
          <div
            className="mt-3 -mx-4 flex max-h-[52vh] flex-col overflow-y-auto"
            aria-busy={(!versions && !error) || undefined}
          >
            {!versions &&
              !error &&
              [0, 1, 2].map((i) => <Skeleton key={i} index={i} shape="row" className="mx-4 mb-1.5 flex-none" />)}
            {(versions ?? []).map((v, i) => (
              <ListRow key={v.savedAt + v.savedBy} onClick={() => setPreviewIdx(i)}>
                <ListTitle>
                  {v.markdown === ''
                    ? t('panels.memoryVersionDeleted')
                    : v.markdown === doc.markdown
                      ? t('panels.memoryVersionCurrent')
                      : `v${(versions?.length ?? 0) - i}`}
                </ListTitle>
                {v.markdown && <ListSummary>{summarize(v.markdown)}</ListSummary>}
                <ListMeta>
                  {v.savedBy} · {new Date(v.savedAt).toLocaleString(getLocale())}
                </ListMeta>
              </ListRow>
            ))}
          </div>
          <ModalActions>
            <Button variant="ghost" disabled={busy} onClick={onBack}>
              {t('common.back')}
            </Button>
            <ModalSpacer />
          </ModalActions>
        </>
      )}
    </>
  )
}

/**
 * The project folder section of Memory: the caller's own link between
 * this canvas and a folder on their computer. On the desktop app it offers
 * the native picker (repo.rs asks consent and keeps the path on-device); on
 * the web it only reports the link — the picker needs the shell. Agent reads
 * ride while the app holding the grant is open.
 */
function LocalProjectRow({ canvasId }: { canvasId: string }) {
  const t = useT()
  const canEdit = useStore(canEditOpenCanvas)
  const status = useLocalRepo((s) => s.status[canvasId])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const desktop = hasLocalRepo()

  useEffect(() => {
    void refreshLocalRepo(canvasId).catch(() => {})
  }, [canvasId])

  if (!status) return null
  const link = status.link
  /* view-only visitors with nothing linked see nothing */
  if (!link && !canEdit) return null

  const run = async (change: () => Promise<unknown>) => {
    setBusy(true)
    setFailed(false)
    try {
      await change()
    } catch (error) {
      console.error('local project', error)
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const pick = () => run(() => linkLocalProject(canvasId))
  const unlink = () => run(async () => link && unlinkLocalProject(canvasId, link.id))

  return (
    <section aria-label={t('panels.localProjectTitle')} className="flex flex-none flex-col pb-1">
      <ListSection>
        <span>{t('panels.localProjectTitle')}</span>
      </ListSection>
      {!link && !desktop ? (
        <ListHint>{t('panels.localProjectDesktopOnly')}</ListHint>
      ) : !link ? (
        <div className="px-4 pt-0.5 pb-1.5">
          <Button size="sm" disabled={busy} onClick={() => void pick()}>
            <FolderPlusIcon className="size-3.5" />
            {t('panels.localProjectLink')}
          </Button>
        </div>
      ) : (
        <div className="mx-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 px-2.5 py-1.5 text-body">
          <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            <span className="grid size-4 flex-none place-items-center">
              <FolderIcon className="size-3.5 text-ink-2" />
            </span>
            <span className="truncate font-medium text-ink" title={link.name}>
              {link.name}
            </span>
          </span>
          {canEdit && (
            <Button variant="ghost" size="sm" className={SECTION_ACTION} disabled={busy} onClick={() => void unlink()}>
              {t('panels.localProjectUnlink')}
            </Button>
          )}
          <span className="col-span-2 flex min-w-0 items-center gap-1.5 pl-[22px] text-caption text-ink-2">
            <Dot size="sm" tone={status.online ? 'done' : 'muted'} />
            {status.deviceMismatch
              ? t('panels.localProjectMismatch')
              : status.online
                ? desktop && repoDeviceId() === link.deviceId
                  ? t('panels.localProjectServed')
                  : t('panels.localProjectOnline')
                : t('panels.localProjectOffline')}
            {status.deviceMismatch && desktop && canEdit && (
              <Button variant="link" size="inline" disabled={busy} onClick={() => void pick()}>
                {t('panels.localProjectLinkHere')}
              </Button>
            )}
          </span>
        </div>
      )}
      {failed && <FailureLine className="px-4 pb-1.5">{t('panels.localProjectFailed')}</FailureLine>}
    </section>
  )
}
