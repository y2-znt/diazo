import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { navigate } from '../App'
import { modelRole, searchModels, splitModels, type ModelRole } from '../lib/modelLines'
import type { PickProblem } from '../lib/runnerPick'
import {
  isLocalRunner,
  knownModelName,
  type AgentRunner,
  type RunnerOption,
  type RunnerPick,
  type UnlistedReason,
} from '../../shared/agentRunner'
import { favoriteKey, MAX_FAVORITES, type FavoriteView } from '../../shared/modelPreferences'
import { useIsMobile } from '@/hooks/use-mobile'
import { useT, type PlainMessageKey } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useAgentModels } from './ModelAccount'
import {
  focusPick,
  focusRow,
  GLYPH,
  MAIN,
  MenuButtonRow,
  MenuCaption,
  MenuNote,
  MenuProblem,
  MenuRule,
  MenuScroll,
  META,
  ModelRow,
  moveFocus,
  QUIET,
  ROW,
  rowsOf,
} from './ModelRows'
import { ProviderMark } from './ProviderMark'
import { ChevronLeftIcon, ChevronRightIcon } from './ui/icons'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from './ui/popover'
import { Pressable } from './ui/pressable'
import { SearchField } from './ui/search-field'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from './ui/sheet'

/** The person's starred models and what the menu may do with them. */
export interface ModelFavorites {
  /** undefined when they could not be read: shown as such, never as none */
  list: FavoriteView[] | undefined
  toggle: (favorite: FavoriteView) => void
}

/** A list longer than this gets a search field. */
const SEARCH_FROM = 12

/* A mouse that rests on a connection opens its models, as a submenu does. A
   little longer while another's are open: the way to them crosses the lines in
   between. */
const REST_MS = 90
const CROSS_MS = 260

/** What stays free between the models beside the menu and the window's edge:
 *  the popover's own distance, then its padding. */
const EDGE = 12 + 6

/** A model of a connection as its menu names it. */
export function modelName(runner: AgentRunner, id: string): string {
  return runner.models.find((m) => m.id === id)?.name ?? knownModelName(runner.provider, id)
}

const ROLE_NAMES: Record<ModelRole, PlainMessageKey> = {
  hardest: 'modelMenu.roleHardest',
  complex: 'modelMenu.roleComplex',
  detail: 'modelMenu.roleDetail',
  everyday: 'modelMenu.roleEveryday',
  quick: 'modelMenu.roleQuick',
}

/** Why a desktop connection's own list is not there, and what brings it. */
const UNLISTED: Record<UnlistedReason, PlainMessageKey> = {
  away: 'modelMenu.unlistedAway',
  oldApp: 'modelMenu.unlistedOldApp',
  noAnswer: 'modelMenu.unlistedNoAnswer',
}

const isTyping = (target: EventTarget) => target instanceof HTMLInputElement

/** What every form of the menu shows. */
interface ModelPanelProps {
  /** every connection, its models as this menu should list them; null while loading */
  runners: AgentRunner[] | null
  /** the connections could not be read */
  failed?: boolean
  onRetry?: () => void
  value: RunnerPick | undefined
  onModel: (runner: AgentRunner, model: string) => void
  favorites?: ModelFavorites
  /** a save that did not go through */
  problem?: PickProblem | null
  /** under the lists and always in view */
  footer?: ReactNode
  /** the connection whose models are open */
  opened: string | undefined
  onOpened: (provider: string | undefined) => void
}

/**
 * The menu's content: the person's favourites, one click each; the
 * connections, each opening its models; then what the caller puts at the foot.
 * The models open beside the panel (`beside`), or take its place where there
 * is no room for two: a phone, a dialog.
 */
export function ModelPanel({
  runners,
  failed = false,
  onRetry,
  value,
  onModel,
  favorites,
  problem,
  footer,
  opened,
  onOpened,
  beside = false,
  className,
}: ModelPanelProps & { beside?: boolean; className?: string }) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const inPlace = beside ? undefined : runners?.find((r) => r.provider === opened)
  /* the models that take its place are no shorter: a sheet's head stays put */
  const [tall, setTall] = useState<number>()

  /* the keyboard follows: into the panel once it has something to show, into
     the models that took its place, and back to the provider they belong to */
  const shown = useRef<string | null | undefined>(null)
  const place = inPlace?.provider
  const ready = !!runners || failed
  useLayoutEffect(() => {
    const root = ref.current
    const before = shown.current
    if (!root || !ready || before === place) return
    shown.current = place
    if (before && !place) focusRow(rowsOf(root).find((row) => row.dataset.provider === before))
    else focusPick(root)
  }, [place, ready])

  return (
    <div
      ref={ref}
      data-model-panel=""
      onKeyDown={(event) => {
        /* the canvas listens on the window: an arrow here must not nudge the
           selection, nor Escape drop it */
        if (!event.metaKey && !event.ctrlKey) event.stopPropagation()
        if (moveFocus(event)) return
        if (inPlace && event.key === 'ArrowLeft' && !isTyping(event.target)) onOpened(undefined)
      }}
      className={cn('flex min-h-0 flex-1 flex-col', className)}
    >
      {inPlace ? (
        <ProviderModels
          runner={inPlace}
          value={value}
          favorites={favorites}
          onModel={onModel}
          onBack={() => onOpened(undefined)}
          tall={tall}
        />
      ) : (
        <>
          {/* some of the list stays in view above the foot, in the lowest window */}
          <MenuScroll className={cn(!!runners?.length && 'min-h-24')}>
            {runners?.length ? (
              <>
                {favorites && (
                  <>
                    <Favorites favorites={favorites} runners={runners} value={value} onModel={onModel} root={ref} />
                    <MenuRule />
                  </>
                )}
                <Providers
                  runners={runners}
                  opened={opened}
                  onOpen={(provider) => {
                    setTall(ref.current?.offsetHeight)
                    onOpened(provider)
                  }}
                  models={
                    beside
                      ? (from) => (
                          <ProviderModels
                            runner={from}
                            value={value}
                            favorites={favorites}
                            onModel={onModel}
                            onLeave={() => onOpened(undefined)}
                          />
                        )
                      : undefined
                  }
                />
              </>
            ) : runners ? (
              <>
                <p className="m-0 px-2.5 py-2 text-meta text-ink-2">{t('panels.modelNoAccount')}</p>
                <MenuButtonRow onClick={() => navigate('/settings?pane=agent')}>
                  {t('panels.modelConnect')}
                </MenuButtonRow>
              </>
            ) : failed ? (
              <>
                <MenuProblem>{t('modelMenu.loadFailed')}</MenuProblem>
                <MenuButtonRow onClick={() => onRetry?.()}>{t('common.retry')}</MenuButtonRow>
              </>
            ) : (
              <MenuNote>{t('modelMenu.loading')}</MenuNote>
            )}
          </MenuScroll>
          {problem && (
            <MenuProblem>
              {problem === 'pick'
                ? t('modelMenu.pickFailed')
                : problem === 'favorites'
                  ? t('modelMenu.favouritesFailed')
                  : t('modelMenu.favouritesFull', { count: MAX_FAVORITES })}
            </MenuProblem>
          )}
          {footer && !!runners?.length && <div className="flex-none">{footer}</div>}
        </>
      )}
    </div>
  )
}

/* the same entrance as every menu of the app */
const FLOAT =
  'flex flex-col p-1.5 animate-[menu-in_200ms_var(--ease-out)] data-[state=closed]:animate-none max-w-[calc(100vw-24px)]'

/**
 * The composer's model menu: a popover over its chip, or a sheet from the
 * foot of the screen where the canvas's own panels are sheets.
 *
 * It is a dialog and not a menu for assistive tech: a line holds two buttons
 * and the foot a slider, which a menu may not.
 */
export function ModelMenu({
  trigger,
  over,
  footer,
  onModel,
  ...panel
}: Omit<ModelPanelProps, 'footer' | 'opened' | 'onOpened'> & {
  /** the chip: a button that takes a ref */
  trigger: ReactElement
  /** the field the chip sits in: the menu opens above all of it, so what is
   *  written there stays readable */
  over?: RefObject<HTMLElement | null>
  /** closes the menu when it leads away */
  footer?: (close: () => void) => ReactNode
}) {
  const t = useT()
  const phone = useIsMobile()
  const [open, setOpen] = useState(false)
  const [opened, setOpened] = useState<string>()
  const chipRef = useRef<HTMLButtonElement>(null)
  /* as wide as the chip, as tall as the field */
  const anchor = useRef({
    getBoundingClientRect: () => {
      const chip = chipRef.current?.getBoundingClientRect() ?? new DOMRect()
      const field = over?.current?.getBoundingClientRect() ?? chip
      return new DOMRect(chip.x, field.y, chip.width, field.height)
    },
  })

  const show = (next: boolean) => {
    setOpen(next)
    setOpened(undefined)
  }
  const close = () => show(false)
  const content = (
    <ModelPanel
      {...panel}
      beside={!phone}
      opened={opened}
      onOpened={setOpened}
      onModel={(runner, model) => {
        onModel(runner, model)
        close()
      }}
      footer={footer?.(close)}
    />
  )
  /* the panel places the focus itself, on the pick */
  const onOpenAutoFocus = (event: Event) => event.preventDefault()

  if (phone)
    return (
      <Sheet open={open} onOpenChange={show}>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <SheetContent
          side="bottom"
          data-model-menu=""
          aria-describedby={undefined}
          onOpenAutoFocus={onOpenAutoFocus}
          onEscapeKeyDown={(event) => {
            if (!opened) return
            event.preventDefault()
            setOpened(undefined)
          }}
          className="mx-auto max-h-[85dvh] max-w-[480px] gap-0 px-2 pt-2 pb-[max(8px,env(safe-area-inset-bottom))]"
        >
          <SheetTitle className="flex h-11 flex-none items-center px-2.5">{t('modelMenu.title')}</SheetTitle>
          {content}
        </SheetContent>
      </Sheet>
    )
  return (
    <Popover open={open} onOpenChange={show}>
      {/* set again at each opening: when React mounts twice (StrictMode) Radix
          is left with the chip of the first mount, which is gone */}
      <PopoverAnchor key={String(open)} virtualRef={anchor} />
      <PopoverTrigger ref={chipRef} asChild>
        {trigger}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        aria-label={t('modelMenu.title')}
        data-model-menu=""
        onOpenAutoFocus={onOpenAutoFocus}
        className={cn(FLOAT, 'max-h-[min(600px,var(--radix-popover-content-available-height))] w-72')}
      >
        {content}
      </PopoverContent>
    </Popover>
  )
}

/** The starred models in the person's order, one click each. The one in use is
 *  always among them, first and with its star hollow when it is not starred. */
function Favorites({
  favorites,
  runners,
  value,
  onModel,
  root,
}: {
  favorites: ModelFavorites
  runners: AgentRunner[]
  value: RunnerPick | undefined
  onModel: (runner: AgentRunner, model: string) => void
  root: { readonly current: HTMLElement | null }
}) {
  const t = useT()
  const captionId = useId()
  const { list, toggle } = favorites
  const starred = new Set(list?.map(favoriteKey))
  const inUse = usedModel(runners, value)
  const lines = [...(inUse && !starred.has(favoriteKey(inUse)) ? [inUse] : []), ...(list ?? [])]
  /* a line may go with its star: the keyboard moves to the one that took its
     place instead of falling out of the menu */
  const toggleAt = (favorite: FavoriteView, index: number) => {
    const held = root.current?.contains(document.activeElement)
    toggle(favorite)
    if (held) window.setTimeout(() => root.current && focusRow(rowsOf(root.current)[index], 'star'), 0)
  }
  return (
    <div role="group" aria-labelledby={captionId}>
      <MenuCaption id={captionId}>{t('modelMenu.favourites')}</MenuCaption>
      {lines.map((favorite, index) => {
        const { provider, model, connection } = favorite
        const runner = runners.find((r) => r.provider === provider)
        const usable = favorite.available && !!runner
        return (
          <ModelRow
            key={favoriteKey(favorite)}
            name={favoriteName(favorite, runner)}
            {...(usable
              ? { meta: connection, mark: <ProviderMark provider={provider} size={14} className="flex-none" /> }
              : {
                  problem: t(runner ? 'modelMenu.notOffered' : 'modelMenu.notConnected', { provider: connection }),
                })}
            picked={value?.provider === provider && value.model === model}
            starred={starred.has(favoriteKey(favorite))}
            onStar={list && (() => toggleAt(favorite, index))}
            onPick={() => runner && onModel(runner, model)}
          />
        )
      })}
      {!list ? (
        <MenuNote>{t('modelMenu.favouritesUnread')}</MenuNote>
      ) : (
        list.length === 0 && <MenuNote>{t('modelMenu.favouritesEmpty')}</MenuNote>
      )}
    </div>
  )
}

/** The model in use, as the favourite it would be. */
function usedModel(runners: AgentRunner[], value: RunnerPick | undefined): FavoriteView | undefined {
  const runner = runners.find((r) => r.provider === value?.provider)
  if (!runner || !value?.model) return undefined
  return asFavorite(runner, value.model)
}

function asFavorite(runner: AgentRunner, model: string): FavoriteView {
  return {
    provider: runner.provider,
    model,
    name: modelName(runner, model),
    connection: runner.name,
    available: true,
  }
}

/** The name its connection gives it now, else the one the server knows it by. */
function favoriteName({ model, name }: FavoriteView, runner: AgentRunner | undefined): string {
  const now = runner ? modelName(runner, model) : name
  return now === model ? name : now
}

function Providers({
  runners,
  opened,
  onOpen,
  models,
}: {
  runners: AgentRunner[]
  opened: string | undefined
  onOpen: (provider: string | undefined) => void
  /** a provider's models beside the menu; absent when they take its place */
  models?: (runner: AgentRunner) => ReactNode
}) {
  const t = useT()
  const captionId = useId()
  const resting = useRef<number | undefined>(undefined)
  const leave = () => window.clearTimeout(resting.current)
  useEffect(() => leave, [])
  return (
    <div role="group" aria-labelledby={captionId}>
      <MenuCaption id={captionId}>{t('modelMenu.providers')}</MenuCaption>
      {runners.map((runner) => {
        const { provider, name } = runner
        const isOpen = opened === provider
        const offline = runner.online === false
        const count = runner.models.length
        const label = t('modelMenu.providerModels', { provider: name, count })
        const row = (
          <Pressable
            focus="none"
            data-cell="main"
            aria-label={offline ? `${label}. ${t('panels.modelOffline')}` : label}
            onClick={(event) => {
              /* opens and never closes: the pointer may have opened it already */
              event.preventDefault()
              leave()
              onOpen(provider)
            }}
            onPointerEnter={(event) => {
              if (!models || isOpen || event.pointerType !== 'mouse') return
              leave()
              resting.current = window.setTimeout(() => onOpen(provider), opened ? CROSS_MS : REST_MS)
            }}
            onPointerLeave={leave}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowRight') return
              event.preventDefault()
              onOpen(provider)
            }}
            className={MAIN}
          >
            <span className="flex min-w-0 flex-1 items-center">
              <span className={cn(GLYPH, 'text-ink')}>
                <ProviderMark provider={provider} />
              </span>
              <span title={name} className="min-w-0 truncate">
                {name}
              </span>
            </span>
            <span className={cn(META, 'flex-none', offline ? 'text-caution-ink' : QUIET)}>
              {offline ? t('modelMenu.offline') : count}
            </span>
            <ChevronRightIcon size={14} className="flex-none text-ink-3" />
          </Pressable>
        )
        return (
          <div key={provider} data-row="" data-provider={provider} data-on={isOpen || undefined} className={ROW}>
            {models ? (
              <Popover open={isOpen} onOpenChange={(next) => onOpen(next ? provider : undefined)}>
                <PopoverTrigger asChild>{row}</PopoverTrigger>
                <ModelsBeside label={name}>{models(runner)}</ModelsBeside>
              </Popover>
            ) : (
              row
            )}
          </div>
        )
      })}
    </div>
  )
}

/** The second panel, its first model on the provider's line. */
function ModelsBeside({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <PopoverContent
      ref={ref}
      side="right"
      align="start"
      sideOffset={10}
      alignOffset={-32}
      aria-label={label}
      data-model-list=""
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        if (ref.current) focusPick(ref.current)
      }}
      onCloseAutoFocus={(event) => {
        /* another connection's models took its place: the keyboard is theirs */
        if (document.activeElement?.closest('[data-model-list]')) event.preventDefault()
      }}
      onKeyDown={(event) => {
        /* the menu under it is its React parent: these keys are this panel's */
        moveFocus(event)
        event.stopPropagation()
      }}
      className={cn(FLOAT, 'max-h-[min(460px,var(--radix-popover-content-available-height))] w-70')}
    >
      {children}
    </PopoverContent>
  )
}

/** One connection's models: the newest of each line with what it is for, the
 *  rest under "More models", a star on each; a long list has a search, which
 *  folds nothing. */
function ProviderModels({
  runner,
  value,
  favorites,
  onModel,
  onBack,
  onLeave,
  tall,
}: {
  runner: AgentRunner
  value: RunnerPick | undefined
  favorites: ModelFavorites | undefined
  onModel: (runner: AgentRunner, model: string) => void
  /** the panel took the menu's place: a way back heads it */
  onBack?: () => void
  /** the panel sits beside the menu: ← from its first cell goes back there */
  onLeave?: () => void
  /** the height it is at least */
  tall?: number | undefined
}) {
  const t = useT()
  const { provider, models } = runner
  const pickedId = value?.provider === provider ? value.model : undefined
  /* why a list may be short: the provider's catalogue could not be read. A
     desktop connection already carries what its CLI lists */
  const catalog = useAgentModels(isLocalRunner(provider) ? undefined : provider, true)
  const rootRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [unfolded, setUnfolded] = useState(false)
  const { front, more } = splitModels(provider, models, pickedId)
  const searchable = front.length + more.length > SEARCH_FROM
  const searching = query.trim() !== ''
  const matches = searching ? searchModels([...front, ...more], query) : []
  const starred = new Set(favorites?.list?.map(favoriteKey))

  /* the panel holds still under the hand. A search leaves it as tall as it
     was, whatever matches; beside the menu it unfolds down to the edge of the
     window, then scrolls, where it would have slid up */
  const [held, setHeld] = useState<number>()
  const [room, setRoom] = useState<number>()
  const size = searching
    ? { minHeight: held, maxHeight: held }
    : { minHeight: tall, maxHeight: unfolded ? room : undefined }
  const search = (next: string) => {
    if (!searching) setHeld(rootRef.current?.getBoundingClientRect().height)
    setQuery(next)
  }
  const unfold = () => {
    const root = rootRef.current
    if (root && onLeave) setRoom(root.offsetHeight + window.innerHeight - root.getBoundingClientRect().bottom - EDGE)
    setUnfolded(!unfolded)
  }

  const row = (model: RunnerOption) => {
    const role = front.includes(model) && modelRole(model.name)
    return (
      <ModelRow
        key={model.id}
        name={model.name}
        {...(model.blurb ? { blurb: model.blurb } : {})}
        {...(role ? { meta: t(ROLE_NAMES[role]) } : {})}
        picked={model.id === pickedId}
        starred={starred.has(favoriteKey({ provider, model: model.id }))}
        onStar={favorites?.list && (() => favorites.toggle(asFavorite(runner, model.id)))}
        onPick={() => onModel(runner, model.id)}
      />
    )
  }

  /* the search keeps the keyboard wherever focus sits in the list: a typed
     character goes back to it, and Enter in it takes the first match */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    if (target === searchRef.current) {
      if (event.key === 'Enter' && matches[0]) {
        event.preventDefault()
        onModel(runner, matches[0].id)
      }
      /* the caret's own keys */
      if (event.key === 'Home' || event.key === 'End') event.stopPropagation()
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const cells = [...(target.closest('[data-row]')?.querySelectorAll<HTMLElement>('[data-cell]') ?? [])]
      const next = cells.indexOf(target) + (event.key === 'ArrowRight' ? 1 : -1)
      if (next < 0) {
        /* past the first cell: back to the provider's own line */
        if (onLeave) onLeave()
        else return
      }
      event.preventDefault()
      cells[next]?.focus()
      return
    }
    const typed = event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey
    if (!searchRef.current || !(typed || event.key === 'Backspace')) return
    event.preventDefault()
    search(typed ? query + event.key : query.slice(0, -1))
    searchRef.current.focus()
  }

  return (
    <div ref={rootRef} style={size} className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {onBack ? (
        <div data-row="" className={cn(ROW, 'flex-none')}>
          <Pressable
            focus="none"
            data-cell="main"
            onClick={onBack}
            aria-label={t('modelMenu.back')}
            className={cn(MAIN, 'gap-0')}
          >
            <span className={GLYPH}>
              <ChevronLeftIcon size={14} />
            </span>
            <ProviderMark provider={provider} className="mr-2 flex-none" />
            <span className="min-w-0 truncate font-medium">{runner.name}</span>
          </Pressable>
        </div>
      ) : (
        <MenuCaption mark={<ProviderMark provider={provider} size={14} className="flex-none" />}>
          {runner.name}
        </MenuCaption>
      )}
      {runner.online === false && (
        <p className="m-0 px-2.5 pb-1.5 text-meta text-caution-ink">{t('panels.modelOffline')}</p>
      )}
      {searchable && (
        <div data-row="" className="flex-none pb-1.5">
          <SearchField
            ref={searchRef}
            data-cell="main"
            value={query}
            onChange={(event) => search(event.target.value)}
            placeholder={t('panels.modelSearch')}
            aria-label={t('panels.modelSearch')}
          />
        </div>
      )}
      <MenuScroll className="min-h-0">
        {searching ? matches.map(row) : front.map(row)}
        {searching && matches.length === 0 && <MenuNote>{t('panels.modelNoMatch', { query: query.trim() })}</MenuNote>}
        {!searching && more.length > 0 && (
          <div data-row="" className={ROW}>
            <Pressable
              focus="none"
              data-cell="main"
              aria-expanded={unfolded}
              onClick={unfold}
              className={cn(MAIN, 'gap-0 text-ink-2')}
            >
              <span className={GLYPH}>
                <ChevronRightIcon
                  size={14}
                  className={cn('transition-transform duration-fast', unfolded && 'rotate-90')}
                />
              </span>
              {t('modelMenu.more', { count: more.length })}
            </Pressable>
          </div>
        )}
        {!searching && unfolded && more.map(row)}
        {catalog?.error && <MenuNote>{catalog.error}</MenuNote>}
        {runner.unlisted && <MenuNote>{t(UNLISTED[runner.unlisted])}</MenuNote>}
      </MenuScroll>
      {favorites?.list && (
        <>
          <MenuRule />
          <p className="m-0 flex-none px-2.5 pt-1 pb-1.5 text-meta text-ink-3">{t('modelMenu.starHint')}</p>
        </>
      )}
    </div>
  )
}
