import type { RefObject } from 'react'
import { navigate } from '../App'
import { effortLabel, effortSteps } from '../lib/effortLabels'
import { loadRunners, useRunnerPick } from '../lib/runnerPick'
import { knownModelName } from '../../shared/agentRunner'
import { toRunEffort } from '../../shared/runs'
import { useModelPick } from '@/hooks/use-model-pick'
import { useT } from '@/lib/i18n'
import { modelName, ModelMenu } from './ModelMenu'
import { MenuButtonRow, MenuRule } from './ModelRows'
import { AlertIcon, DuelIcon, GearIcon } from './ui/icons'
import { MenuButton } from './ui/menu-button'
import { Skeleton } from './ui/skeleton'
import { StepSlider } from './ui/step-slider'

/**
 * Where the next task goes and how hard it thinks, as one quiet word beside
 * the send button: "GPT-6.3 Astra · Medium". Its menu (`ModelMenu`) holds the
 * person's favourites, every connection they have, the effort of the model
 * picked and, on a canvas, the way into a duel.
 *
 * The pick rides on the card and follows the person (src/lib/runnerPick.ts);
 * comments, @mentions and automations keep running on the Settings default.
 * The effort shown is the notch the picked model really runs at, which is what
 * the card carries.
 */
export function ModelPicker({
  disabled = false,
  over,
  onCompare,
}: {
  disabled?: boolean
  /** the field it sits in: its menu opens above all of it */
  over?: RefObject<HTMLElement | null>
  /** opens a duel, where there is a canvas to draw it on */
  onCompare?: () => void
}) {
  const t = useT()
  const { failed, problem, toggleFavorite } = useRunnerPick()
  const { answer, stored, resolved, chooseModel, chooseEffort } = useModelPick()
  const steps = effortSteps(resolved?.notches ?? [], t)

  /* before the server answers, this browser's copy of the pick is what a card
     would carry, so the chip reads it */
  const early = !answer && !failed ? stored : null
  const model = resolved
    ? modelName(resolved.runner, resolved.pick.model ?? '')
    : early?.model
      ? knownModelName(early.provider, early.model)
      : ''
  const effortId = resolved ? resolved.pick.effort : model ? toRunEffort(early?.effort) : undefined
  const effort = effortId && effortLabel(effortId, undefined, t)
  const name = model || (answer ? 'Diazo Agent' : failed ? t('modelMenu.unread') : '')
  const label = !name
    ? t('modelMenu.loading')
    : failed && !answer
      ? t('modelMenu.loadFailed')
      : effort
        ? t('modelMenu.chipEffort', { model: name, effort })
        : t('modelMenu.chip', { model: name })

  return (
    <ModelMenu
      over={over}
      runners={answer?.runners ?? null}
      failed={failed}
      onRetry={() => void loadRunners()}
      value={resolved?.pick}
      onModel={chooseModel}
      favorites={{ list: answer?.favorites, toggle: toggleFavorite }}
      problem={problem}
      trigger={
        <MenuButton
          variant="quiet"
          data-model-chip=""
          disabled={disabled}
          aria-label={label}
          title={problem === 'pick' ? t('modelMenu.pickFailed') : [name, effort].filter(Boolean).join(' · ') || label}
          /* it gives way in a narrow foot: the model's name truncates down to a
             letter, the effort and the send button keep their size */
          className="max-w-60 min-w-13 flex-initial px-1.5 font-mono text-caption text-ink-3 data-[state=open]:bg-fill-2 data-[state=open]:text-ink pointer-coarse:h-9"
          icon={
            (problem === 'pick' || (failed && !answer)) && <AlertIcon size={13} className="flex-none text-danger" />
          }
        >
          {name ? (
            <span className="flex min-w-0 whitespace-pre">
              <span className="truncate">{name}</span>
              {effort && <span className="flex-none">{` · ${effort}`}</span>}
            </span>
          ) : (
            <Skeleton className="h-2.5 w-28" />
          )}
        </MenuButton>
      }
      footer={(close) => (
        <>
          <MenuRule />
          <div data-row="" className="px-2.5 pb-2">
            <StepSlider
              variant="rail"
              label={t('modelMenu.effort')}
              steps={steps}
              value={resolved?.pick.effort}
              onValueChange={(id) => {
                const notch = toRunEffort(id)
                if (notch) chooseEffort(notch)
              }}
              ends={[t('modelMenu.faster'), t('modelMenu.smarter')]}
              note={
                steps.length === 0
                  ? t('modelMenu.noEffort', { model })
                  : steps.length === 1 && effort
                    ? t('modelMenu.oneEffort', { model, effort })
                    : undefined
              }
            />
          </div>
          <MenuRule />
          {onCompare && (
            <MenuButtonRow
              icon={<DuelIcon size={15} />}
              meta={t('modelMenu.duel')}
              onClick={() => {
                close()
                onCompare()
              }}
            >
              {t('modelMenu.compare')}
            </MenuButtonRow>
          )}
          <MenuButtonRow icon={<GearIcon size={15} />} onClick={() => navigate('/settings?pane=agent')}>
            {t('panels.modelSettings')}
          </MenuButtonRow>
        </>
      )}
    />
  )
}
