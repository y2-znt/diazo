import { useEffect, useMemo, useRef, useState } from 'react'
import type { Canvas, CanvasMeta, WorkspaceSummary } from '../../shared/types'
import { colorFor } from '../../shared/types'
import { api, errorMessage, paywalledWorkspace } from '../lib/api'
import { useUserEvents } from '../hooks/use-user-events'
import { navigate } from '../App'
import { timeAgo } from '../lib/time'
import { useStore } from '../lib/store'
import { isResidentLimit } from '../components/TeamAllowance'
import { canvasNameFromPrompt, draftsCardTitle, type DraftCount } from '../lib/homePrompt'
import { usePromptBoxHidden } from '../lib/homePreferences'
import { currentRunnerPick } from '../lib/runnerPick'
import { AgentIcon } from '../components/AgentIcon'
import { AsciiJellyfish } from '../components/abyss/AsciiJellyfish'
import { AppRail, LIVE_WINDOW, railLayout } from '../components/AppRail'
import { ConnectModal } from '../components/ConnectModal'
import { FramePreview, FrameThumb } from '../components/FramePreview'
import { HomeHero } from '../components/HomeHero'
import { SourcePicker } from '../components/ImportSources'
import { importSources } from '../components/importSourceList'
import { WorkspaceSwitcher, type Space } from '../components/WorkspaceSwitcher'
import { Modal } from '../components/ui/modal'
import { ShareModal } from '../components/ShareModal'
import { CreateWorkspaceModal, MoveCanvasModal, UpgradeModal } from '../components/WorkspaceModals'
import { posthog } from '../lib/posthog'
import { closeTab, openCanvasTab, pruneTabs } from '../lib/desktop'
import { AvatarStack } from '../components/ui/avatar'
import { Button } from '../components/ui/button'
import { IconButton } from '../components/ui/icon-button'
import { Kbd } from '../components/ui/kbd'
import { MenuButton } from '../components/ui/menu-button'
import { Pressable } from '../components/ui/pressable'
import { Badge } from '../components/ui/badge'
import { MetaLine } from '../components/ui/tile'
import { Skeleton } from '../components/ui/skeleton'
import { Callout } from '../components/ui/callout'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
import {
  BuildingIcon,
  CopyIcon,
  GridIcon,
  ListViewIcon,
  MoreHorizontalIcon,
  PlusIcon,
  ShareIcon,
  TrashIcon,
} from '../components/ui/icons'
import { ConfirmDialog } from '../components/ui/alert-dialog'
import { Toast } from '../components/ui/toast'
import { DashHeader, DashLayout, DashMain } from '../components/ui/dash'
import { useT, type PlainMessageKey } from '../lib/i18n'
import { prefetchWorkspace } from '../lib/workspaceCache'
import { cn } from '@/lib/utils'

/** whose canvases: every one, the ones I own, or the ones shared with me */
type Scope = 'all' | 'mine' | 'shared'
const SCOPES: Record<Scope, PlainMessageKey> = {
  all: 'home.scopeAll',
  mine: 'home.ownedByMe',
  shared: 'home.sharedWithMe',
}

/** how the list is ordered; the default is what the server already sends */
type Sort = 'updated' | 'name' | 'created'
const SORT_LABELS: Record<Sort, PlainMessageKey> = {
  updated: 'home.sortUpdated',
  name: 'home.sortName',
  created: 'home.sortCreated',
}
const isSort = (value: string): value is Sort => Object.hasOwn(SORT_LABELS, value)

function workspaceOf(space: Space): string | undefined {
  return space.startsWith('ws:') ? space.slice(3) : undefined
}

/* the rail on another page sends people here with ?scope=mine|shared|ws:<id> */
function scopeFromUrl(): { scope: Scope; space: Space } {
  const wanted = new URLSearchParams(location.search).get('scope')
  if (wanted?.startsWith('ws:')) return { scope: 'all', space: wanted as Space }
  return { scope: wanted === 'mine' || wanted === 'shared' ? wanted : 'all', space: 'all' }
}

/** the N shortcut makes a canvas, unless the keyboard is busy elsewhere */
function typingElsewhere(e: KeyboardEvent): boolean {
  const target = e.target instanceof Element ? e.target : null
  return (
    !!target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"]') ||
    !!document.querySelector('[role="dialog"], [role="alertdialog"]')
  )
}

/* the approved Home composition (Abyss mockup 03): two large jellies either side of the
   composer, smaller ones behind them; then they rise and return like any shoal */
const HOME_JELLIES = [
  { x: 0.13, y: 0.62, R: 104, depth: 1 },
  { x: 0.27, y: 0.26, R: 62, depth: 0.6 },
  { x: 0.84, y: 0.66, R: 112, depth: 1 },
  { x: 0.95, y: 0.2, R: 56, depth: 0.55, tint: 1 },
  { x: 0.72, y: 0.98, R: 70, depth: 0.7 },
] as const

export function Home() {
  const [canvases, setCanvases] = useState<CanvasMeta[] | null>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([])
  /* an empty list is an answer too: someone removed from their last workspace */
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false)
  const [initial] = useState(scopeFromUrl)
  const [scope, setScope] = useState<Scope>(initial.scope)
  const [space, setSpace] = useState<Space>(initial.space)
  const [sort, setSort] = useState<Sort>('updated')
  const [view, setView] = useState<'grid' | 'list'>('grid')
  const [shareCanvas, setShareCanvas] = useState<Canvas | null>(null)
  const [deleteCanvas, setDeleteCanvas] = useState<CanvasMeta | null>(null)
  const [moveCanvas, setMoveCanvas] = useState<CanvasMeta | null>(null)
  const [creatingWorkspace, setCreatingWorkspace] = useState(
    () => new URLSearchParams(location.search).get('workspace') === 'new',
  )
  const [showConnect, setShowConnect] = useState(false)
  const [importing, setImporting] = useState(false)
  /* the upgrade wall, aimed at one workspace, with what they were doing */
  const [upgrade, setUpgrade] = useState<{ workspaceId: string; reason?: string } | null>(null)
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null)
  /* a prompt or import on its way to a fresh canvas */
  const [starting, setStarting] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  /* ⌘/ hands the keyboard to the composer */
  const [composerFocusAt, setComposerFocusAt] = useState(0)
  const promptHidden = usePromptBoxHidden()
  const t = useT()
  /* a clock the render can read: a canvas an agent just worked on shows it */
  const [now, setNow] = useState(0)
  useEffect(() => {
    const start = window.setTimeout(() => setNow(Date.now()), 0)
    const tick = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      window.clearTimeout(start)
      window.clearInterval(tick)
    }
  }, [])

  useEffect(() => {
    /* the scope or request in the URL comes off once read, so a reload does
       not replay it */
    const url = new URL(location.href)
    if (url.searchParams.has('scope') || url.searchParams.has('workspace')) {
      url.searchParams.delete('scope')
      url.searchParams.delete('workspace')
      history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }
    reload()
  }, [])

  /* a canvas shared with (or taken from) this account, elsewhere: refetch so
     "Shared with me" follows without a reload */
  useUserEvents((event) => {
    if (event.type === 'canvases') reload()
  })

  /* ⌘/ hands the keyboard to the composer; ⌘K opens the rail's search */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === '/' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setComposerFocusAt(Date.now())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* N makes a new canvas, as the button's key cap says; re-bound each render
     so it files the canvas in the workspace in view */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== 'n' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return
      if (typingElsewhere(e)) return
      e.preventDefault()
      void createCanvas()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  /* inside a workspace view the new canvas is filed there — and a workspace
     without a plan answers with the wall instead */
  async function createCanvas() {
    const workspaceId = workspaceOf(space)
    try {
      const canvas = await api.createCanvas('Untitled canvas', workspaceId)
      posthog.capture('canvas_created', { workspace: !!workspaceId })
      open(canvas.id, canvas.name)
    } catch (error) {
      const walled = paywalledWorkspace(error)
      if (walled) setUpgrade({ workspaceId: walled, reason: t('home.reasonAddCanvas') })
      else showToast(errorMessage(error, t('home.createCanvasFailed')))
    }
  }

  /** The composer: a fresh canvas named after the brief, the brief queued as
   *  its first card, and the canvas opened so the drafts stream in on-screen.
   *  A card that will not queue (an allowance that ran out) still opens the
   *  canvas — the brief is not lost, the wall there explains. */
  async function promptCanvas(text: string, drafts: DraftCount) {
    if (starting) return
    setStarting(true)
    const workspaceId = workspaceOf(space)
    try {
      const canvas = await api.createCanvas(canvasNameFromPrompt(text), workspaceId)
      try {
        await api.addCard(canvas.id, draftsCardTitle(text, drafts), ['doop'], undefined, undefined, currentRunnerPick())
        posthog.capture('home_prompt_submitted', { drafts, workspace: !!workspaceId })
      } catch (error) {
        /* the brief — with its draft count — rides along as the canvas
           composer's draft so a retry is one click; a toast here would vanish
           with the navigation. An exhausted allowance raises the wall there,
           any other failure shows as the composer's error. */
        const store = useStore.getState()
        store.setComposerDraft(canvas.id, draftsCardTitle(text, drafts))
        if (isResidentLimit(error)) store.setLimitWall(true)
        else {
          console.error(error)
          store.setComposerSend({
            canvasId: canvas.id,
            status: 'error',
            message: errorMessage(error, t('home.briefNotQueued')),
            at: Date.now(),
          })
        }
      }
      open(canvas.id, canvas.name)
    } catch (error) {
      const walled = paywalledWorkspace(error)
      if (walled) setUpgrade({ workspaceId: walled, reason: t('home.reasonAddCanvas') })
      else showToast(errorMessage(error, t('home.startCanvasFailed')))
    } finally {
      setStarting(false)
    }
  }

  /** Import: the picker opens here; the chosen source lands on a fresh canvas,
   *  which opens straight on that source's screen. */
  async function importInto(source: string) {
    if (starting) return
    setStarting(true)
    const workspaceId = workspaceOf(space)
    try {
      const canvas = await api.createCanvas('Imported design', workspaceId)
      posthog.capture('canvas_created', { workspace: !!workspaceId, via: 'import', source })
      setImporting(false)
      navigate(`/c/${canvas.id}?import=${encodeURIComponent(source)}`)
    } catch (error) {
      const walled = paywalledWorkspace(error)
      if (walled) setUpgrade({ workspaceId: walled, reason: t('home.reasonAddCanvas') })
      else showToast(errorMessage(error, t('home.startImportFailed')))
    } finally {
      setStarting(false)
    }
  }

  function workspaceName(id: string | undefined): string | undefined {
    return id ? workspaces.find((w) => w.id === id)?.name : undefined
  }

  /** delete and move are the owner's — and, in a workspace, its admins' */
  function canManage(c: CanvasMeta): boolean {
    if (!c.ownerId) return false
    if (!c.shared) return true
    const ws = c.workspaceId ? workspaces.find((w) => w.id === c.workspaceId) : undefined
    return !!ws && ws.role !== 'member'
  }

  async function duplicate(canvas: CanvasMeta) {
    if (duplicatingId) return
    setDuplicatingId(canvas.id)
    try {
      const copy = await api.duplicateCanvas(canvas.id)
      posthog.capture('canvas_duplicated')
      reload()
      open(copy.id, copy.name)
    } catch (error) {
      console.error(error)
      showToast(t('home.duplicateFailed'))
    } finally {
      setDuplicatingId(null)
    }
  }

  async function share(canvas: CanvasMeta) {
    try {
      setShareCanvas(await api.getCanvas(canvas.id))
    } catch (error) {
      console.error(error)
      showToast(t('home.shareFailed'))
    }
  }

  function showToast(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(null), 2400)
  }

  /* Figma-style in the desktop shell: the canvas gets its own tab and Home
     stays put. In the browser it's a plain in-page navigation. */
  function open(id: string, title?: string) {
    if (!openCanvasTab(id, title)) navigate(`/c/${id}`)
  }

  /* pings can start overlapping reloads; a response older than one already
     shown is dropped, or an invite's slow answer would bring back a canvas
     removed after it */
  const reloadSeq = useRef(0)
  const shown = useRef({ canvases: 0, workspaces: 0 })

  function reload() {
    const seq = ++reloadSeq.current
    api
      .listCanvases()
      .then((list) => {
        if (seq < shown.current.canvases) return
        shown.current.canvases = seq
        setCanvases(list)
        /* every fresh list is a chance to drop tabs for canvases that are
           gone — deleted here, in another session, or by someone else */
        pruneTabs(new Set(list.map((c) => c.id)))
      })
      .catch(console.error)
    api
      .listWorkspaces()
      .then((res) => {
        if (seq < shown.current.workspaces) return
        shown.current.workspaces = seq
        setWorkspaces(res.workspaces)
        setWorkspacesLoaded(true)
      })
      .catch(console.error)
  }

  const scopedWorkspace = workspaceOf(space)
  const currentWorkspace = scopedWorkspace ? workspaces.find((w) => w.id === scopedWorkspace) : undefined
  /* its settings are one menu row away: have them ready to draw */
  const currentWorkspaceId = currentWorkspace?.id
  useEffect(() => {
    if (currentWorkspaceId) prefetchWorkspace(currentWorkspaceId)
  }, [currentWorkspaceId])
  /* a workspace that vanished (deleted, or left) drops the view back to all */
  const spaceGone = !!scopedWorkspace && workspacesLoaded && !currentWorkspace
  const [seenSpaceGone, setSeenSpaceGone] = useState(false)
  if (spaceGone !== seenSpaceGone) {
    setSeenSpaceGone(spaceGone)
    if (spaceGone) setSpace('all')
  }

  const visible = useMemo(() => {
    const ws = workspaceOf(space)
    const list = (canvases ?? []).filter(
      (c) => (!ws || c.workspaceId === ws) && (scope === 'mine' ? !c.shared : scope === 'shared' ? !!c.shared : true),
    )
    if (sort === 'name') return [...list].sort((a, b) => a.name.localeCompare(b.name))
    if (sort === 'created') return [...list].sort((a, b) => b.createdAt - a.createdAt)
    return list
  }, [canvases, scope, space, sort])

  const empty = canvases !== null && canvases.length === 0
  const actionsFor = (c: CanvasMeta) => ({
    duplicating: duplicatingId === c.id,
    onShare: () => void share(c),
    onDuplicate: () => void duplicate(c),
    onMove: workspaces.length && canManage(c) ? () => setMoveCanvas(c) : undefined,
    onDelete: canManage(c) ? () => setDeleteCanvas(c) : undefined,
  })

  return (
    <DashLayout className={railLayout}>
      <AppRail
        active={scope === 'shared' ? 'shared' : 'all'}
        canvases={canvases}
        workspaces={workspacesLoaded ? workspaces : null}
        onScope={(next) => {
          setSpace('all')
          setScope(next)
        }}
      />
      <DashMain className="relative overflow-y-auto [background:var(--ground)]">
        {/* the hero field: the jellies rise behind the header and the composer,
            and fade out before the list */}
        {!promptHidden && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-[440px] [mask-image:linear-gradient(transparent,black_110px,black_60%,transparent)] md:h-[600px]"
          >
            <AsciiJellyfish
              count={5}
              seed={3}
              avoid={[[0.22, 0.78]]}
              jellies={HOME_JELLIES}
              className="absolute inset-0"
            />
            <div className="absolute inset-0 [background:radial-gradient(620px_300px_at_50%_52%,color-mix(in_srgb,var(--ground)_90%,transparent),transparent_75%)]" />
          </div>
        )}
        <DashHeader variant="bare" className="relative z-[2] flex-none flex-nowrap md:h-[76px] md:pl-4 md:pr-6">
          <WorkspaceSwitcher
            space={space}
            workspaces={workspaces}
            onSpace={setSpace}
            onCreateWorkspace={() => setCreatingWorkspace(true)}
          />
          <span className="flex-1" />
          <div className="flex flex-none items-center gap-2">
            {/* on a phone, Import lives in the composer's "+" menu while the composer shows */}
            <Button
              variant="clear"
              size="lg"
              className={cn(!promptHidden && 'max-md:hidden')}
              disabled={starting}
              onClick={() => setImporting(true)}
            >
              {t('home.import')}
            </Button>
            <Button variant="primary" size="lg" className="gap-2" onClick={createCanvas}>
              <PlusIcon size={16} />
              <span className="max-md:hidden">{t('home.newCanvas')}</span>
              <span className="hidden max-md:inline">{t('home.newShort')}</span>
              <Kbd className="bg-on-ink/10 text-on-ink/70 shadow-none max-md:hidden">N</Kbd>
            </Button>
          </div>
        </DashHeader>

        {!promptHidden && (
          <section className="relative z-[1] mx-auto w-full max-w-[840px] flex-none px-4 pb-10 pt-12 md:px-6 md:pb-[210px] md:pt-[174px] lg:px-0">
            <HomeHero
              busy={starting}
              focusAt={composerFocusAt}
              actions={{
                onPrompt: promptCanvas,
                onImport: () => setImporting(true),
                onConnectAgents: () => setShowConnect(true),
                onAutomations: () => navigate('/automations'),
                onIntegrations: () => navigate('/integrations'),
                onCommunity: () => navigate('/community'),
              }}
            />
          </section>
        )}

        <section className="relative flex-none px-4 pb-[calc(48px+env(safe-area-inset-bottom))] pt-2 md:px-12">
          {currentWorkspace && !currentWorkspace.active && (
            <Callout
              className="mb-6 max-w-[760px]"
              action={
                currentWorkspace.role === 'owner' && (
                  <Button variant="primary" size="sm" onClick={() => setUpgrade({ workspaceId: currentWorkspace.id })}>
                    {t('home.choosePlan')}
                  </Button>
                )
              }
            >
              <b>{t('home.noPlanTitle', { name: currentWorkspace.name })}</b>{' '}
              {currentWorkspace.role !== 'owner' ? t('home.noPlanAskOwner') : t('home.noPlanChoose')}
            </Callout>
          )}

          {empty ? (
            <div data-slot="home-empty" className="mx-auto flex max-w-[440px] flex-col items-center py-8 text-center">
              <h2 className="text-heading font-medium text-ink">{t('home.emptyTitle')}</h2>
              <p className="mt-2 text-copy text-ink-2">{t('home.emptyDescription')}</p>
              <Button variant="clear" size="lg" className="mt-5 gap-2" onClick={createCanvas}>
                <PlusIcon size={16} /> {t('home.newCanvas')}
              </Button>
            </div>
          ) : (
            <>
              {/* the list's own header: what is listed, and the controls that narrow it */}
              <div className="mb-4 flex flex-wrap items-center gap-x-[18px] gap-y-2">
                <h2 className="text-heading font-medium text-ink">{t('home.recent')}</h2>
                <div role="group" aria-label={t('home.scopeAria')} className="flex items-center gap-3.5 md:ml-2">
                  {(Object.keys(SCOPES) as Scope[]).map((key) => (
                    <Pressable
                      key={key}
                      layout="inline"
                      focus="ring"
                      aria-pressed={scope === key}
                      className={cn(
                        'h-7 whitespace-nowrap rounded-row text-body transition-colors duration-fast',
                        scope === key ? 'text-ink' : 'text-ink-3 hover:text-ink',
                      )}
                      onClick={() => setScope(key)}
                    >
                      {t(SCOPES[key])}
                    </Pressable>
                  ))}
                </div>
                <span className="flex-1" />
                <div className="flex items-center gap-1">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <MenuButton
                        variant="quiet"
                        className="text-body text-ink-3"
                        aria-label={t('home.sortAria', { label: t(SORT_LABELS[sort]) })}
                      >
                        {t(SORT_LABELS[sort])}
                      </MenuButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" width="sm">
                      <DropdownMenuRadioGroup value={sort} onValueChange={(next) => isSort(next) && setSort(next)}>
                        {(Object.keys(SORT_LABELS) as Sort[]).map((key) => (
                          <DropdownMenuRadioItem key={key} value={key}>
                            {t(SORT_LABELS[key])}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <div role="group" aria-label={t('home.viewAria')} className="ml-2 flex items-center gap-0.5">
                    <IconButton
                      aria-label={t('home.gridView')}
                      on={view === 'grid'}
                      className="size-7"
                      onClick={() => setView('grid')}
                    >
                      <GridIcon size={15} />
                    </IconButton>
                    <IconButton
                      aria-label={t('home.listView')}
                      on={view === 'list'}
                      className="size-7"
                      onClick={() => setView('list')}
                    >
                      <ListViewIcon size={15} />
                    </IconButton>
                  </div>
                </div>
              </div>

              {canvases !== null && visible.length === 0 ? (
                <p className="mt-7 text-copy text-ink-2">{t('home.nothingHere')}</p>
              ) : view === 'grid' ? (
                <div className="grid grid-cols-1 gap-x-6 gap-y-7 xs:grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">
                  {canvases === null &&
                    [0, 1, 2, 3].map((i) => <Skeleton key={i} index={i} shape="tile" aspect="16/10" />)}
                  {visible.map((c) => (
                    <CanvasCard
                      key={c.id}
                      canvas={c}
                      now={now}
                      workspace={workspaceName(c.workspaceId)}
                      onOpen={() => open(c.id, c.name)}
                      onClaim={reload}
                      actions={actionsFor(c)}
                    />
                  ))}
                </div>
              ) : (
                <div className="overflow-hidden rounded-card bg-fill">
                  {visible.map((c) => (
                    <div
                      key={c.id}
                      className="group flex w-full items-center border-b border-line-soft transition-colors last:border-b-0 hover:bg-well"
                    >
                      <Pressable
                        className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 md:gap-[13px] md:px-3.5 md:py-[9px]"
                        onClick={() => open(c.id, c.name)}
                      >
                        <FrameThumb frameId={c.previewFrameId} />
                        <span className="min-w-0 flex-1 truncate text-body font-medium">{c.name}</span>
                        <span className="hidden w-[82px] flex-none text-caption text-ink-3 sm:block">
                          {t('home.frames', { count: c.frameCount })}
                        </span>
                        <span className="hidden w-[72px] flex-none xs:flex">
                          <PeopleStack canvas={c} />
                        </span>
                        <span className="hidden w-[62px] flex-none gap-[3px] xs:flex">
                          {(c.agents ?? []).slice(0, 3).map((a) => (
                            <AgentIcon key={a.name} name={a.name} size={11} />
                          ))}
                        </span>
                        <span className="w-auto flex-none text-right text-caption text-ink-3 md:w-[66px]">
                          {timeAgo(c.updatedAt)}
                        </span>
                      </Pressable>
                      <div className="mr-3 flex-none md:mr-3.5">
                        <CanvasActions canvas={c} compact {...actionsFor(c)} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </DashMain>
      {showConnect && <ConnectModal onClose={() => setShowConnect(false)} />}
      {importing && (
        <Modal size="lg" showClose onClose={() => setImporting(false)}>
          <SourcePicker sources={importSources()} onPick={(id) => void importInto(id)} />
        </Modal>
      )}
      {shareCanvas && (
        <ShareModal
          key={shareCanvas.id}
          canvas={shareCanvas}
          onChange={(patch) => setShareCanvas((current) => (current ? { ...current, ...patch } : null))}
          onClose={() => setShareCanvas(null)}
          onCopied={() => {
            setShareCanvas(null)
            showToast(t('home.linkCopied'))
          }}
        />
      )}
      {creatingWorkspace && (
        <CreateWorkspaceModal
          onClose={() => setCreatingWorkspace(false)}
          onCreated={(ws) => {
            setCreatingWorkspace(false)
            /* listed before it is picked, or the vanished-scope check would
               send the view back to all until the reload lands */
            setWorkspaces((list) => (list.some((w) => w.id === ws.id) ? list : [...list, ws]))
            reload()
            /* only the list just asked for counts: one still in flight from
               before predates the workspace and would take it away again */
            shown.current.workspaces = reloadSeq.current
            setSpace(`ws:${ws.id}`)
            /* a workspace that cannot grow yet goes straight to the plan picker */
            if (!ws.active)
              setUpgrade({ workspaceId: ws.id, reason: t('home.reasonWorkspaceReady', { name: ws.name }) })
          }}
        />
      )}
      {upgrade && (
        <UpgradeModal
          workspaceId={upgrade.workspaceId}
          reason={upgrade.reason}
          onClose={() => {
            setUpgrade(null)
            reload()
          }}
        />
      )}
      {moveCanvas && (
        <MoveCanvasModal
          canvas={moveCanvas}
          workspaces={workspaces}
          onClose={() => setMoveCanvas(null)}
          onMoved={(workspaceId) => {
            setMoveCanvas(null)
            showToast(
              workspaceId
                ? t('home.movedTo', { name: workspaceName(workspaceId) ?? t('home.movedToFallback') })
                : t('home.movedToPersonal'),
            )
            reload()
          }}
          onPaywall={(workspaceId) => {
            setMoveCanvas(null)
            setUpgrade({ workspaceId, reason: t('home.reasonMoveCanvas') })
          }}
        />
      )}
      <ConfirmDialog
        open={!!deleteCanvas}
        onOpenChange={(open) => !open && setDeleteCanvas(null)}
        title={t('home.deleteTitle', { name: deleteCanvas?.name ?? t('home.deleteFallbackName') })}
        description={t('home.deleteDescription')}
        confirmLabel={t('home.deleteConfirm')}
        destructive
        onConfirm={() => {
          if (deleteCanvas) remove(deleteCanvas.id, reload)
          setDeleteCanvas(null)
        }}
      />
      {toast && <Toast>{toast}</Toast>}
    </DashLayout>
  )
}

function remove(id: string, done: () => void) {
  api
    .deleteCanvas(id)
    .then(() => {
      posthog.capture('canvas_deleted')
      /* a deleted canvas has no tab to come back to (desktop shell) */
      closeTab(id, location.pathname)
    })
    .catch(console.error)
    .finally(done)
}

interface CardActions {
  duplicating: boolean
  onShare: () => void
  onDuplicate: () => void
  onMove?: () => void
  onDelete?: () => void
}

/** One canvas in the grid (Abyss 03): a large thumbnail, the name, a quiet
 *  meta line and, while an agent is working on it, the agent marker. */
function CanvasCard({
  canvas: c,
  now,
  workspace,
  onOpen,
  onClaim,
  actions,
}: {
  canvas: CanvasMeta
  now: number
  workspace?: string
  onOpen: () => void
  onClaim: () => void
  actions: CardActions
}) {
  return (
    <div data-slot="canvas-card" className="group relative min-w-0">
      <Pressable focus="ring" className="rounded-cover" onClick={onOpen}>
        <div className="relative aspect-[16/10] overflow-hidden rounded-cover bg-well shadow-[0_0_0_1px_var(--line-soft),0_18px_40px_-24px_rgba(16,32,60,0.3)] transition-shadow duration-fast group-hover:shadow-[0_0_0_1px_var(--line),0_18px_40px_-20px_rgba(16,32,60,0.36)] dark:shadow-[0_0_0_1px_var(--line-soft),0_18px_40px_-24px_rgba(0,0,0,0.8)] dark:group-hover:shadow-[0_0_0_1px_var(--line),0_18px_40px_-20px_rgba(0,0,0,0.85)]">
          <FramePreview frameId={c.previewFrameId} />
        </div>
        <div className="mt-3 flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-body font-medium text-ink">{c.name}</div>
            <Meta canvas={c} onClaim={onClaim} workspace={workspace} />
          </div>
          <AgentMarker canvas={c} now={now} />
        </div>
      </Pressable>
      <CanvasActions canvas={c} {...actions} />
    </div>
  )
}

/** The agent at work on a canvas, in its own colour and with its own word:
 *  shown while an agent worked here in the last few minutes. */
function AgentMarker({ canvas, now }: { canvas: CanvasMeta; now: number }) {
  const t = useT()
  const agents = canvas.agents ?? []
  const live = now > 0 && agents.some((a) => (a.lastAt ?? 0) > now - LIVE_WINDOW)
  if (!live) return null
  return (
    <span
      title={t('home.agentsHere', { names: agents.map((a) => a.name).join(', ') })}
      className="mt-px flex flex-none items-center gap-1.5 font-mono text-micro text-life"
    >
      <span aria-hidden className="size-1.5 rounded-full bg-life shadow-[0_0_8px_var(--life)]" />
      {t('home.agentMarker')}
    </span>
  )
}

/** the people on a canvas — owner first — as overlapping initial discs */
function PeopleStack({ canvas }: { canvas: CanvasMeta }) {
  const people = canvas.people ?? []
  return (
    <AvatarStack
      size={18}
      people={people.map((p) => ({ id: p.id, name: p.name, image: p.image, color: colorFor(p.id) }))}
    />
  )
}

function Meta({ canvas: c, onClaim, workspace }: { canvas: CanvasMeta; onClaim: () => void; workspace?: string }) {
  const owner = c.people?.[0]
  const t = useT()
  return (
    <MetaLine
      className="mt-0.5 text-body text-ink-3"
      trailing={
        !c.ownerId && (
          <Badge
            tone="accent"
            interactive
            title={t('home.claimTitle')}
            onClick={async (e) => {
              e.stopPropagation()
              await api.claimCanvas(c.id).catch(console.error)
              onClaim()
            }}
          >
            {t('home.claimBadge')}
          </Badge>
        )
      }
    >
      {c.shared && !workspace && !c.workspaceId && owner ? (
        <span title={t('home.sharedByTitle')}>{t('home.sharedBy', { name: owner.name })}</span>
      ) : (
        <span>{t('home.edited', { time: timeAgo(c.updatedAt) })}</span>
      )}
      {workspace && (
        <span className="min-w-0 truncate" title={t('home.inWorkspace', { workspace })}>
          {workspace}
        </span>
      )}
    </MetaLine>
  )
}

function CanvasActions({
  canvas,
  compact = false,
  duplicating,
  onShare,
  onDuplicate,
  onMove,
  onDelete,
}: {
  canvas: CanvasMeta
  compact?: boolean
  duplicating: boolean
  onShare: () => void
  onDuplicate: () => void
  onMove?: () => void
  onDelete?: () => void
}) {
  const t = useT()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          aria-label={t('home.actionsFor', { name: canvas.name })}
          variant={compact ? 'quiet' : 'frosted'}
          className={
            compact
              ? 'text-ink-faint focus-visible:ring-brand'
              : /* the frosted chip over the thumbnail, revealed by the card's hover */
                'absolute right-2 top-2 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100'
          }
        >
          <MoreHorizontalIcon className="size-4" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent width="md">
        <DropdownMenuItem onSelect={onShare}>
          <ShareIcon className="size-4" /> {t('home.share')}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={duplicating} onSelect={onDuplicate}>
          <CopyIcon className="size-4" /> {duplicating ? t('home.duplicating') : t('home.duplicate')}
        </DropdownMenuItem>
        {onMove && (
          <DropdownMenuItem onSelect={onMove}>
            <BuildingIcon className="size-4" /> {canvas.workspaceId ? t('home.move') : t('home.moveToWorkspace')}
          </DropdownMenuItem>
        )}
        {onDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem tone="danger" onSelect={onDelete}>
              <TrashIcon className="size-4" /> {t('common.delete')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
