import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  DEFAULT_DRAFTS,
  DRAFT_OPTIONS,
  DRAFTS_STORAGE_KEY,
  isDraftCount,
  readStoredDrafts,
  type DraftCount,
} from '../lib/homePrompt'
import { setPromptBoxHidden, usePromptBoxHidden } from '../lib/homePreferences'
import { ghostRuns, useGhostSuggestion } from '../lib/ghostSuggestion'
import { useDictation } from '../hooks/useDictation'
import { useReducedMotion } from '../lib/motion'
import { cn } from '@/lib/utils'
import { JellyGlyph } from './abyss/JellyGlyph'
import { ModelPicker } from './ModelPicker'
import { IconButton } from './ui/icon-button'
import { MenuButton } from './ui/menu-button'
import { Kbd } from './ui/kbd'
import { Textarea, heroTextClass } from './ui/textarea'
import { Button } from './ui/button'
import { Modal, ModalActions, ModalLede, ModalTitle } from './ui/modal'
import {
  DropdownMenu,
  DropdownMenuCaption,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import {
  AttachmentIcon,
  BlocksIcon,
  CirclePlusIcon,
  CompassIcon,
  CopyIcon,
  FolderIcon,
  MicIcon,
  PlusIcon,
  SparkIcon,
  XIcon,
  ZapIcon,
} from './ui/icons'
import { useT, type PlainMessageKey } from '../lib/i18n'

/**
 * Home's hero is its composer (Abyss 03): one large field, centred over the
 * jellyfish, with the agent's mini jelly beside it. Empty, it types a
 * suggestion as ghost text with a Tab hint (Tab takes it, typing replaces it,
 * Esc clears the field). After a "/", or on the down arrow in an empty field,
 * a menu under it offers the commands (import, automations, agents,
 * integrations, templates) and, on the arrow, the suggestions: focus alone
 * leaves the water clear. The "+" menu holds the same actions, "Connect your
 * existing designs" and the number of drafts.
 *
 * The mic before Create dictates into the field, after anything already typed,
 * and is pressed while it listens; typing takes over from it. A browser with no
 * speech recognition does not show it.
 *
 * The composer does not design on this page. A send makes a new canvas, queues
 * the brief as its first board card and opens it, where the agent's work
 * streams in. The draft count asks for that many takes on the same brief; it
 * shows in the composer only when someone changed it.
 */

export interface HeroActions {
  onPrompt: (text: string, drafts: DraftCount) => Promise<void> | void
  onImport: () => void
  onConnectAgents: () => void
  onAutomations: () => void
  onIntegrations: () => void
  onCommunity: () => void
}

type ActionKey = keyof Omit<HeroActions, 'onPrompt'>

/** a command the menu offers after a "/", or on the down arrow in an empty field */
interface Command {
  id: string
  /** what the person types after the slash */
  name: string
  label: PlainMessageKey
  icon: ReactNode
  action: ActionKey
}

const menuIcon = { size: 'rail' } as const

const COMMANDS: readonly Command[] = [
  { id: 'import', name: 'import', label: 'home.chipImport', icon: <FolderIcon {...menuIcon} />, action: 'onImport' },
  {
    id: 'automation',
    name: 'automation',
    label: 'home.chipAutomation',
    icon: <ZapIcon {...menuIcon} />,
    action: 'onAutomations',
  },
  {
    id: 'agents',
    name: 'agents',
    label: 'home.chipAgents',
    icon: <CirclePlusIcon {...menuIcon} />,
    action: 'onConnectAgents',
  },
  {
    id: 'integrations',
    name: 'integrations',
    label: 'home.chipIntegrations',
    icon: <BlocksIcon {...menuIcon} />,
    action: 'onIntegrations',
  },
  {
    id: 'templates',
    name: 'templates',
    label: 'home.chipTemplates',
    icon: <CompassIcon {...menuIcon} />,
    action: 'onCommunity',
  },
]

const SUGGESTIONS: readonly PlainMessageKey[] = ['home.suggest1', 'home.suggest2', 'home.suggest3', 'home.suggest4']

/** the field grows with the brief up to this many lines, then scrolls */
const MAX_COMPOSER_LINES = 5

function autosize(ta: HTMLTextAreaElement) {
  ta.style.height = 'auto'
  if (!ta.scrollHeight) return
  const line = parseFloat(getComputedStyle(ta).lineHeight) || 40
  ta.style.height = `${Math.min(ta.scrollHeight, Math.round(line * MAX_COMPOSER_LINES))}px`
}

/** what the menu lists for the field as it stands: nothing once a brief is
 *  being written, everything when it is empty, matching commands after a "/" */
export function composerMenu(text: string, suggestions: readonly string[]) {
  if (text === '') return { suggestions, commands: COMMANDS }
  if (!text.startsWith('/') || /\s/.test(text)) return { suggestions: [], commands: [] }
  const query = text.slice(1).toLowerCase()
  return { suggestions: [], commands: COMMANDS.filter((c) => c.name.startsWith(query)) }
}

export function HomeHero({
  busy,
  actions,
  focusAt,
}: {
  /** a send in flight: the composer locks until the canvas opens */
  busy: boolean
  actions: HeroActions
  /** a timestamp: ⌘/ asks for the keyboard */
  focusAt: number
}) {
  const hidden = usePromptBoxHidden()
  const [confirmHide, setConfirmHide] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [text, setText] = useState('')
  const [focused, setFocused] = useState(false)
  /* Esc puts the menu away until the field changes or is entered again */
  const [dismissed, setDismissed] = useState(false)
  /* an empty field opens its menu only when the down arrow asks for it */
  const [summoned, setSummoned] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [drafts, setDrafts] = useState<DraftCount>(() =>
    readStoredDrafts(typeof localStorage === 'undefined' ? undefined : localStorage),
  )
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const t = useT()
  const id = useId()
  const reducedMotion = useReducedMotion()

  const suggestions = useMemo(() => SUGGESTIONS.map((key) => t(key)), [t])
  const ghost = useGhostSuggestion(
    suggestions,
    ghostRuns({ empty: text === '', focused, reducedMotion }) && !busy && !hidden,
  )

  const menu = composerMenu(text, suggestions)
  const options = [
    ...menu.suggestions.map((s, i) => ({ id: `${id}-s${i}`, kind: 'suggestion' as const, text: s })),
    ...menu.commands.map((c) => ({ id: `${id}-${c.id}`, kind: 'command' as const, command: c })),
  ]
  const menuOpen = focused && !dismissed && !busy && options.length > 0 && (text !== '' || summoned)
  /* after a "/" the first match is ready for Enter; on an empty field
     nothing is, so Enter never sends a suggestion by surprise */
  const active = menuOpen ? (activeIndex >= 0 ? activeIndex : text.startsWith('/') ? 0 : -1) : -1
  const activeOption = active >= 0 ? options[active] : undefined

  useLayoutEffect(() => {
    if (inputRef.current) autosize(inputRef.current)
  }, [text])

  useEffect(() => {
    if (focusAt) inputRef.current?.focus()
  }, [focusAt])

  function pickDrafts(n: DraftCount) {
    setDrafts(n)
    try {
      localStorage.setItem(DRAFTS_STORAGE_KEY, String(n))
    } catch {
      /* private mode: the choice lives for this page only */
    }
  }

  function edit(next: string) {
    setText(next)
    setDismissed(false)
    setSummoned(false)
    setActiveIndex(-1)
  }

  /* what the field held when the mic started; null once typing took over, so
     a late result from the recognizer cannot overwrite what was typed */
  const spokenAfter = useRef<string | null>(null)
  const dictation = useDictation({
    onTranscript: (words) => {
      const before = spokenAfter.current
      if (before === null || !words) return
      edit(before ? `${before} ${words}` : words)
    },
  })

  function toggleDictation() {
    if (!dictation.listening) spokenAfter.current = text.trim()
    dictation.toggle()
  }

  function editByHand(next: string) {
    if (dictation.listening) {
      spokenAfter.current = null
      dictation.stop()
    }
    edit(next)
  }

  function submit() {
    const trimmed = text.trim()
    if (!trimmed || busy || trimmed.startsWith('/')) return
    dictation.stop()
    void actions.onPrompt(trimmed, drafts)
  }

  function pick(option: (typeof options)[number]) {
    if (option.kind === 'suggestion') {
      edit(option.text)
      inputRef.current?.focus()
      return
    }
    edit('')
    inputRef.current?.blur()
    actions[option.command.action]()
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Tab' && !e.shiftKey && text === '' && ghost.full) {
      e.preventDefault()
      edit(ghost.full)
      setDismissed(true)
      return
    }
    if (!menuOpen && text === '' && e.key === 'ArrowDown') {
      e.preventDefault()
      setDismissed(false)
      setSummoned(true)
      setActiveIndex(0)
      return
    }
    if (menuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((active + step + options.length + (active < 0 && step < 0 ? 1 : 0)) % options.length)
      return
    }
    if (e.key === 'Escape' && (text !== '' || menuOpen)) {
      e.preventDefault()
      edit('')
      setDismissed(true)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (activeOption) pick(activeOption)
      else submit()
    }
  }

  if (hidden) return null

  const showGhost = text === '' && !!ghost.full

  /* the draft count, in the "+" menu and in the composer once it was changed */
  const draftOptions = (
    <>
      <DropdownMenuCaption>{t('home.draftsCaption')}</DropdownMenuCaption>
      <DropdownMenuRadioGroup
        value={String(drafts)}
        onValueChange={(next) => {
          const n = Number(next)
          if (isDraftCount(n)) pickDrafts(n)
        }}
      >
        {DRAFT_OPTIONS.map((n) => (
          <DropdownMenuRadioItem key={n} value={String(n)} description={t('home.draftsDescription', { count: n })}>
            {t('home.drafts', { count: n })}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  )

  return (
    <div data-slot="home-hero" className="group/composer relative w-full">
      <div
        ref={boxRef}
        className={cn(
          'glass-strong relative rounded-hero px-4 pb-3 pt-4 transition-shadow duration-fast md:px-5 md:pb-3.5 md:pt-5',
          'focus-within:shadow-[var(--shadow-glass-strong),inset_0_0_0_1px_color-mix(in_srgb,var(--signal)_55%,transparent),0_0_0_4px_color-mix(in_srgb,var(--action)_14%,transparent)]',
        )}
      >
        <IconButton
          aria-label={t('home.hidePromptBox')}
          size="sm"
          className="absolute right-3 top-3 z-[1] text-ink-3 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/composer:opacity-100"
          disabled={busy}
          onClick={() => setConfirmHide(true)}
        >
          <XIcon className="size-3.5" />
        </IconButton>
        <div className="flex items-start gap-[18px]">
          <JellyGlyph size={44} className="mt-0.5 max-md:hidden" />
          <div className="relative min-w-0 flex-1 pr-7 md:py-[3px]">
            {showGhost ? (
              <div
                aria-hidden
                className={cn(
                  'pointer-events-none absolute inset-x-0 top-0 flex items-center gap-4 whitespace-nowrap text-ink-3 md:top-[3px]',
                  heroTextClass,
                )}
              >
                <span className="min-w-0 truncate">{ghost.shown}</span>
                <Kbd className="h-[23px] rounded-tag bg-fill-2 px-2 font-sans text-micro max-md:hidden">
                  {t('home.tabKey')}
                </Kbd>
              </div>
            ) : null}
            <Textarea
              ref={inputRef}
              variant="hero"
              rows={1}
              value={text}
              disabled={busy}
              role="combobox"
              aria-label={t('home.composerAria')}
              aria-describedby={showGhost ? `${id}-ghost` : undefined}
              aria-expanded={menuOpen}
              aria-controls={`${id}-menu`}
              aria-autocomplete="list"
              aria-activedescendant={activeOption?.id}
              onChange={(e) => editByHand(e.target.value)}
              onKeyDown={onKeyDown}
              onFocus={() => {
                setFocused(true)
                setDismissed(false)
              }}
              onBlur={() => {
                setFocused(false)
                setSummoned(false)
                setActiveIndex(-1)
              }}
              className="relative block min-h-[28px] caret-signal md:min-h-[42px]"
            />
            <span id={`${id}-ghost`} className="sr-only">
              {t('home.ghostDescription', { text: ghost.full })}
            </span>
          </div>
        </div>

        <div className="mt-3 flex items-center gap-1.5 md:mt-4">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton aria-label={t('home.addAria')} size="lg" disabled={busy}>
                <PlusIcon size={17} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="start" width="lg">
              <DropdownMenuItem onSelect={actions.onImport}>
                <FolderIcon {...menuIcon} /> {t('home.chipImport')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={actions.onIntegrations} description={t('home.connectDesignsHint')}>
                <BlocksIcon {...menuIcon} /> {t('home.connectDesigns')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={actions.onConnectAgents}>
                <CirclePlusIcon {...menuIcon} /> {t('home.chipAgents')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={actions.onAutomations}>
                <ZapIcon {...menuIcon} /> {t('home.chipAutomation')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={actions.onCommunity}>
                <CompassIcon {...menuIcon} /> {t('home.chipTemplates')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <CopyIcon {...menuIcon} /> {t('home.drafts', { count: drafts })}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent width="md">{draftOptions}</DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>
          {/* on a phone the "+" menu's Import a design does the same, and the drafts need the room */}
          <IconButton
            aria-label={t('home.attachTitle')}
            size="lg"
            className="max-xs:hidden"
            disabled={busy}
            onClick={actions.onImport}
          >
            <AttachmentIcon size={16} />
          </IconButton>
          <span className="flex-1" />
          {drafts !== DEFAULT_DRAFTS ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <MenuButton
                  variant="quiet"
                  aria-label={t('home.draftsAria', { count: drafts })}
                  className="whitespace-nowrap font-mono text-caption text-ink-3"
                >
                  <span className="max-xs:hidden">{t('home.drafts', { count: drafts })}</span>
                  <span className="xs:hidden">{drafts}</span>
                </MenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" width="md">
                {draftOptions}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <span className="flex min-w-0 items-center">
            <ModelPicker disabled={busy} over={boxRef} />
          </span>
          {dictation.supported ? (
            <IconButton
              data-slot="home-dictate"
              data-listening={dictation.listening ? '' : undefined}
              aria-label={dictation.listening ? t('home.dictateStop') : t('home.dictate')}
              aria-pressed={dictation.listening}
              on={dictation.listening}
              size="lg"
              className={cn('ml-1', dictation.listening && 'text-signal data-[on]:text-signal')}
              disabled={busy}
              onClick={toggleDictation}
            >
              <MicIcon
                size={17}
                className={cn(dictation.listening && 'animate-[status-pulse_1.6s_ease-in-out_infinite]')}
              />
            </IconButton>
          ) : null}
          <Button
            variant="action"
            className="ml-1 h-[34px] px-4"
            disabled={busy || !text.trim() || text.trim().startsWith('/')}
            onClick={submit}
          >
            {t('home.create')}
          </Button>
        </div>
        {dictation.error ? (
          <p role="alert" className="mt-2 flex items-center gap-1.5 text-caption text-danger">
            <MicIcon size={14} className="flex-none" />
            {t('home.dictateDenied', { error: dictation.error })}
          </p>
        ) : null}
      </div>

      {menuOpen ? (
        <div
          id={`${id}-menu`}
          role="listbox"
          aria-label={t('home.composerAria')}
          className="glass absolute inset-x-0 top-[calc(100%+8px)] z-20 grid gap-x-2 rounded-menu p-1.5 animate-enter md:grid-cols-2"
        >
          {menu.suggestions.length ? (
            <div role="group" aria-labelledby={`${id}-suggestions`} className="min-w-0">
              <div id={`${id}-suggestions`} className="px-2.5 pb-1 pt-1.5 text-caption text-ink-3">
                {t('home.suggestionsCaption')}
              </div>
              {options
                .filter((o) => o.kind === 'suggestion')
                .map((o) => (
                  <MenuOption key={o.id} id={o.id} active={activeOption?.id === o.id} onPick={() => pick(o)}>
                    <SparkIcon {...menuIcon} className="flex-none text-ink-3" />
                    <span className="truncate">{o.kind === 'suggestion' ? o.text : null}</span>
                  </MenuOption>
                ))}
            </div>
          ) : null}
          {menu.commands.length ? (
            <div role="group" aria-labelledby={`${id}-commands`} className="min-w-0">
              <div id={`${id}-commands`} className="px-2.5 pb-1 pt-1.5 text-caption text-ink-3">
                {t('home.commandsCaption')}
              </div>
              {options
                .filter((o) => o.kind === 'command')
                .map((o) =>
                  o.kind === 'command' ? (
                    <MenuOption key={o.id} id={o.id} active={activeOption?.id === o.id} onPick={() => pick(o)}>
                      <span className="flex-none text-ink-3">{o.command.icon}</span>
                      <span className="truncate">{t(o.command.label)}</span>
                      <span className="ml-auto flex-none pl-3 font-mono text-micro text-ink-3">/{o.command.name}</span>
                    </MenuOption>
                  ) : null,
                )}
            </div>
          ) : null}
        </div>
      ) : null}

      {confirmHide && (
        <Modal
          size="sm"
          onClose={() => setConfirmHide(false)}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            cancelRef.current?.focus()
          }}
        >
          <ModalTitle>{t('home.hidePromptBoxTitle')}</ModalTitle>
          <ModalLede>{t('home.hidePromptBoxLede')}</ModalLede>
          <ModalActions>
            <Button ref={cancelRef} onClick={() => setConfirmHide(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="action"
              onClick={() => {
                setConfirmHide(false)
                setPromptBoxHidden(true)
              }}
            >
              {t('home.hidePromptBox')}
            </Button>
          </ModalActions>
        </Modal>
      )}
    </div>
  )
}

/** One row of the composer's menu. It never takes focus: the field keeps it
 *  and points at the row (aria-activedescendant); a press picks it. */
function MenuOption({
  id,
  active,
  onPick,
  children,
}: {
  id: string
  active: boolean
  onPick: () => void
  children: ReactNode
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      className={cn(
        'flex h-8 cursor-pointer items-center gap-2.5 rounded-row px-2.5 text-body text-ink transition-colors duration-fast hover:bg-well',
        active && 'bg-well',
      )}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      {children}
    </div>
  )
}
