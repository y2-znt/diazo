import { useState } from 'react'
import type { RunQuestionPayload } from '../../shared/runs'
import { isComposingEnter } from '../lib/keys'
import { useT } from '../lib/i18n'
import type { RunAnswer } from '../lib/runAnswer'
import { Button } from './ui/button'
import { Input } from './ui/input'

/** What the agent asks and the ways to answer: its options as buttons, the
 *  one it suggests said so, or a line in the person's own words. */
export function RunQuestion({
  question,
  hideText = false,
  hideField = false,
  onAnswer,
}: {
  question: RunQuestionPayload
  /** the host already shows the question (its line in the chat) */
  hideText?: boolean
  /** the host has a field that answers it (Ask's own) */
  hideField?: boolean
  /** absent for who cannot answer; settles once the answer was taken or refused */
  onAnswer?: (answer: RunAnswer) => Promise<void>
}) {
  const t = useT()
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const words = draft.trim()

  async function send(answer: RunAnswer) {
    if (!onAnswer || sending) return
    setSending(true)
    await onAnswer(answer)
    setSending(false)
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {!hideText && (
        <p data-run-question="" className="m-0 min-w-0 text-body break-words whitespace-pre-wrap text-ink">
          {question.text}
        </p>
      )}
      {question.why && <p className="m-0 min-w-0 text-meta break-words text-ink-2">{question.why}</p>}
      {question.options && (
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {question.options.map((option) => (
            <Button
              key={option}
              size="sm"
              data-run-option={option}
              disabled={!onAnswer || sending}
              title={option}
              className="max-w-full min-w-0"
              onClick={() => void send({ option })}
            >
              <span className="min-w-0 truncate">{option}</span>
              {option === question.suggested && (
                <span className="font-normal text-ink-2">{t('panels.runSuggested')}</span>
              )}
            </Button>
          ))}
        </div>
      )}
      {onAnswer && !hideField && (
        <div className="flex min-w-0 items-center gap-1.5">
          <Input
            variant="bare"
            inputSize="auto"
            data-run-answer=""
            className="h-7 min-w-0 flex-1 rounded-row bg-fill px-2.5 shadow-field focus:shadow-field-focus"
            aria-label={t('panels.runAnswerLabel')}
            placeholder={t('panels.runAnswerPlaceholder')}
            value={draft}
            disabled={sending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && words && !isComposingEnter(e)) void send({ text: words })
            }}
          />
          <Button size="sm" disabled={!words || sending} onClick={() => void send({ text: words })}>
            {t('panels.runAnswerSend')}
          </Button>
        </div>
      )}
    </div>
  )
}
