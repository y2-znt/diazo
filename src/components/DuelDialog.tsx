import { useId, useRef, useState } from 'react'
import {
  modelNotches,
  type AgentRunner,
  type AgentRunners,
  type RunnerOption,
  type RunnerPick,
} from '../../shared/agentRunner'
import { DUEL_MAX, DUEL_MIN, duelProblem } from '../../shared/duel'
import { DEFAULT_RUN_EFFORT, resolveEffort } from '../../shared/effort'
import { favoriteKey } from '../../shared/modelPreferences'
import { RUN_EFFORTS, toRunEffort, type RunEffort } from '../../shared/runs'
import { api, errorMessage } from '../lib/api'
import { useStore } from '../lib/store'
import { effortLabel, effortSteps } from '../lib/effortLabels'
import { useAgentRunners, useRunnerPick } from '../lib/runnerPick'
import { useT } from '../lib/i18n'
import { cn } from '@/lib/utils'
import { modelName, ModelPanel } from './ModelMenu'
import { MenuButtonRow, MenuRule } from './ModelRows'
import { ProviderMark } from './ProviderMark'
import { Button } from './ui/button'
import { AlertIcon, PlusIcon } from './ui/icons'
import { MenuButton } from './ui/menu-button'
import { StepSlider } from './ui/step-slider'
import { Textarea } from './ui/textarea'
import { Modal, ModalActions, ModalLede, ModalTitle } from './ui/modal'

/** A model that can be in a duel, on its connection. */
export interface DuelChoice {
  pick: RunnerPick
  model: RunnerOption
  /** "ChatGPT · GPT-6.1 Sol" */
  label: string
}

export interface DuelGroup {
  runner: AgentRunner
  choices: DuelChoice[]
}

/** Every connection the person can send to, with its models as duel
 *  choices. The models already come from the connection's own catalog
 *  (agent-runners), so this knows no provider by name: it only drops a
 *  `default` entry, which stands for whatever the connection is set to and
 *  could not answer a brief differently from the model beside it, and keeps
 *  a configured model the menu does not list (a pinned id) as a choice. */
export function duelGroups(runners: AgentRunners | null): DuelGroup[] {
  return (runners?.runners ?? []).flatMap((runner) => {
    let models = runner.models.filter((model) => model.id !== 'default')
    if (runner.model && runner.model !== 'default' && !models.some((model) => model.id === runner.model))
      models = [...models, { id: runner.model, name: modelName(runner, runner.model), blurb: '' }]
    if (models.length === 0) return []
    const choices = models.map((model) => ({
      pick: { provider: runner.provider, model: model.id },
      model,
      label: `${runner.name} · ${model.name}`,
    }))
    return [{ runner, choices }]
  })
}

export function duelChoices(runners: AgentRunners | null): DuelChoice[] {
  return duelGroups(runners).flatMap((group) => group.choices)
}

/** The connections as a duel slot's menu lists them: the duel's choices
 *  in place of each connection's own menu. */
function duelRunners(runners: AgentRunners | null): AgentRunner[] | null {
  if (!runners) return null
  return duelGroups(runners).map(({ runner, choices }) => ({ ...runner, models: choices.map((c) => c.model) }))
}

/** For each filled slot that repeats an earlier one, the index of the slot it
 *  repeats. Every model of a duel runs at the same effort, so the same model
 *  twice would be one run, and nothing to compare. */
export function duelRepeats(slots: readonly (RunnerPick | undefined)[]): Map<number, number> {
  const seen = new Map<string, number>()
  const repeats = new Map<number, number>()
  slots.forEach((pick, index) => {
    if (!pick?.model) return
    const key = favoriteKey({ provider: pick.provider, model: pick.model })
    const first = seen.get(key)
    if (first === undefined) seen.set(key, index)
    else repeats.set(index, first)
  })
  return repeats
}

/** One duel slot: a card that opens the model list under the slots. Empty it
 *  reads "Model 2"; filled, the connection's mark and the model, and what the
 *  duel's effort comes to on a model that lacks it. Delete or Backspace clears
 *  it. */
function DuelSlot({
  index,
  runners,
  pick,
  effort,
  repeated,
  open,
  controls,
  onOpen,
  onClear,
}: {
  index: number
  runners: AgentRunner[] | null
  pick: RunnerPick | undefined
  /** the duel's effort, the same for every slot */
  effort: RunEffort
  repeated: boolean
  /** its model is being picked */
  open: boolean
  controls: string
  onOpen: () => void
  onClear: () => void
}) {
  const t = useT()
  const n = index + 1
  const runner = pick && runners?.find((r) => r.provider === pick.provider)
  const picked = runner && pick?.model ? { runner, model: pick.model, name: modelName(runner, pick.model) } : undefined
  /* the notch this model really runs at, said only when it is not the duel's */
  const runsAt = picked && resolveEffort(modelNotches(picked.runner, picked.model), effort)?.notch
  const note =
    !picked || runsAt === effort
      ? undefined
      : runsAt
        ? t('duel.runsAt', { effort: effortLabel(runsAt, undefined, t) })
        : t('duel.noEffort')

  return (
    <MenuButton
      variant="quiet"
      data-slot-index={n}
      data-filled={picked ? '' : undefined}
      disabled={!runners}
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      aria-label={
        picked
          ? t('duel.slotAria', { n, label: note ? `${picked.name}, ${note}` : picked.name })
          : index >= DUEL_MIN
            ? t('duel.slotOptionalAria', { n })
            : t('duel.slotEmptyAria', { n })
      }
      title={picked ? `${picked.runner.name} · ${picked.name}` : undefined}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (pick && (e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault()
          onClear()
        }
      }}
      className={cn(
        'h-auto min-h-15 w-full min-w-0 max-w-none items-start gap-2 rounded-card bg-fill px-3 py-2.5 text-left [&>svg:last-child]:mt-0.5',
        open && 'bg-fill-2',
        repeated && 'shadow-[0_0_0_1px_var(--danger)]',
      )}
      icon={
        <span className="mt-0.5 grid size-3 flex-none place-items-center">
          {picked ? <ProviderMark provider={picked.runner.provider} size={12} /> : <PlusIcon className="size-3" />}
        </span>
      }
    >
      {/* keyed by the pick, so a slot filling or changing eases its label in */}
      <span
        key={pick ? `${pick.provider}|${pick.model}` : 'empty'}
        className="flex min-w-0 flex-1 flex-col gap-0.5 motion-safe:animate-[pop-in_320ms_var(--spring-snap)_both]"
      >
        <span className="text-caption text-ink-3">{t('duel.slot', { n })}</span>
        {picked && <span className="truncate font-medium text-ink">{picked.name}</span>}
        {note && <span className="text-meta text-ink-3">{note}</span>}
      </span>
    </MenuButton>
  )
}

/** Compare models: the brief goes to 2-3 picked models at once, all at one
 *  effort, each into its own empty frame beside the others, to keep one. */
export function DuelDialog({
  canvasId,
  brief: initialBrief,
  onClose,
  onStarted,
}: {
  canvasId: string
  brief: string
  onClose: () => void
  onStarted: () => void
}) {
  const t = useT()
  const runners = useAgentRunners()
  const { toggleFavorite, problem: problemSaving } = useRunnerPick()
  const pageId = useStore((s) => s.activePageId) ?? undefined
  const [brief, setBrief] = useState(initialBrief)
  const [slots, setSlots] = useState<(RunnerPick | undefined)[]>(() =>
    Array.from({ length: DUEL_MAX }, () => undefined),
  )
  /* the duel starts at the effort the person works at */
  const [effort, setEffort] = useState<RunEffort>(
    () => toRunEffort(useRunnerPick.getState().stored?.effort) ?? DEFAULT_RUN_EFFORT,
  )
  /* the slot whose model is being picked, and the connection open in its list */
  const [picking, setPicking] = useState<number>()
  const [opened, setOpened] = useState<string>()
  const slotsRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const menuRunners = duelRunners(runners)
  /* "whatever the connection is set to" is no contestant, starred or not */
  const favorites = {
    list: runners?.favorites?.filter((favorite) => favorite.model !== 'default'),
    toggle: toggleFavorite,
  }
  const picks = slots.filter((pick): pick is RunnerPick => !!pick)
  const repeats = duelRepeats(slots)
  const problem = duelProblem(brief, picks)

  function setSlot(index: number, pick: RunnerPick | undefined) {
    setSlots((list) => list.map((old, i) => (i === index ? pick : old)))
  }

  function pickFor(index: number | undefined) {
    /* the keyboard goes back to the slot its list belonged to */
    if (index === undefined)
      slotsRef.current?.querySelector<HTMLElement>(`[data-slot-index="${picking! + 1}"]`)?.focus()
    setPicking(index)
    setOpened(undefined)
  }

  async function start() {
    if (problem || busy) return
    setBusy(true)
    setError('')
    try {
      await api.startDuel(canvasId, brief.trim(), picks, pageId, effort)
      useStore.getState().pushNotice(t('duel.started', { count: picks.length }))
      useStore.getState().allowanceChanged()
      onStarted()
      onClose()
    } catch (err) {
      setBusy(false)
      setError(errorMessage(err, t('duel.failed')))
    }
  }

  return (
    <Modal
      size="lg"
      onClose={onClose}
      onEscapeKeyDown={(event) => {
        /* one level at a time: a connection's models, the list, the dialog */
        if (picking === undefined) return
        event.preventDefault()
        if (opened) setOpened(undefined)
        else pickFor(undefined)
      }}
    >
      <ModalTitle>{t('duel.title')}</ModalTitle>
      <ModalLede>{t('duel.lede', { min: DUEL_MIN, max: DUEL_MAX })}</ModalLede>
      {/* the brief and its slots are one field, as in the composer */}
      <div className="mt-4">
        <Textarea
          rows={4}
          className="text-copy md:text-copy"
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder={t('duel.briefPlaceholder')}
          aria-label={t('duel.briefLabel')}
        />
        <div
          ref={slotsRef}
          role="group"
          aria-label={t('duel.contestants')}
          className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3"
        >
          {slots.map((pick, index) => (
            <DuelSlot
              key={index}
              index={index}
              runners={menuRunners}
              pick={pick}
              effort={effort}
              repeated={repeats.has(index)}
              open={picking === index}
              controls={listId}
              onOpen={() => pickFor(picking === index ? undefined : index)}
              onClear={() => setSlot(index, undefined)}
            />
          ))}
        </div>
        {/* in the dialog and not over it: the list scrolls, takes the keyboard
            and closes with the dialog's own rules */}
        {picking !== undefined && !!menuRunners?.length && (
          <div id={listId} role="group" aria-label={t('duel.slotEmptyAria', { n: picking + 1 })}>
            <ModelPanel
              key={picking}
              className="mt-2 max-h-80 rounded-card bg-fill p-1.5"
              runners={menuRunners}
              value={slots[picking]}
              favorites={favorites}
              problem={problemSaving === 'pick' ? null : problemSaving}
              opened={opened}
              onOpened={setOpened}
              onModel={(runner, model) => {
                setSlot(picking, { provider: runner.provider, model })
                pickFor(undefined)
              }}
              footer={
                slots[picking] && (
                  <>
                    <MenuRule />
                    <MenuButtonRow
                      onClick={() => {
                        setSlot(picking, undefined)
                        pickFor(undefined)
                      }}
                    >
                      {t('duel.clear', { n: picking + 1 })}
                    </MenuButtonRow>
                  </>
                )
              }
            />
          </div>
        )}
      </div>
      {menuRunners && menuRunners.length === 0 && <p className="mt-2 text-body text-ink-2">{t('duel.noModels')}</p>}
      {[...repeats].map(([index, other]) => (
        <DuelError key={index}>{t('duel.same', { n: index + 1, other: other + 1 })}</DuelError>
      ))}
      <StepSlider
        variant="rail"
        className="mt-3"
        label={t('duel.effort')}
        steps={effortSteps(RUN_EFFORTS, t)}
        value={effort}
        onValueChange={(id) => setEffort(toRunEffort(id) ?? effort)}
        ends={[t('modelMenu.faster'), t('modelMenu.smarter')]}
      />
      {error && <DuelError>{error}</DuelError>}
      <ModalActions>
        <Button variant="ghost" onClick={onClose}>
          {t('duel.cancel')}
        </Button>
        <Button variant="action" disabled={!!problem || busy} onClick={() => void start()}>
          {busy ? t('duel.starting') : t('duel.start', { count: picks.length })}
        </Button>
      </ModalActions>
    </Modal>
  )
}

function DuelError({ children }: { children: string }) {
  return (
    <p role="alert" className="mt-2 mb-0 flex gap-1.5 text-body text-danger">
      <AlertIcon size={14} className="mt-0.5 flex-none" />
      {children}
    </p>
  )
}
