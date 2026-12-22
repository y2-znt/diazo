import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../lib/store'
import { roleByAgentName } from '../../shared/agents'
import { useIsMobile } from '../hooks/use-mobile'
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from './ui/sheet'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { CheckIcon, CircleIcon, SparkIcon, XIcon } from './ui/icons'
import { ConnectModal } from './ConnectModal'
import { useT } from '../lib/i18n'

const obHint = 'text-body text-ink-2'
/* the copy-this-command affordance inside a step */
const obCopy = 'self-start rounded-tag bg-well px-[9px] py-1 font-mono text-caption font-normal text-ink shadow-none'

/**
 * Getting-started checklist, whose whole point is getting an agent of their
 * own onto the canvas over MCP. No "next" buttons: each step checks itself
 * off from live canvas state (a real agent joining presence, its first task
 * appearing). Progress persists in localStorage so completed steps stay
 * checked across canvases and sessions.
 */

const LS_KEY = 'doop:onboarding'

interface Progress {
  dismissed?: boolean
  connected?: boolean
  tasked?: boolean
}

function load(): Progress {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}')
  } catch {
    return {}
  }
}

function save(p: Progress) {
  localStorage.setItem(LS_KEY, JSON.stringify(p))
}

export function Onboarding({ canvasId }: { canvasId: string }) {
  const t = useT()
  const isMobile = useIsMobile()
  const layersOpen = useStore((s) => s.layersOpen)
  const tasks = useStore((s) => s.tasks)
  const presences = useStore((s) => s.presences)
  const [progress, setProgress] = useState<Progress>(load)
  const [copied, setCopied] = useState(false)
  const [showConnect, setShowConnect] = useState(false)

  /* live detection — flips only ever go false -> true */
  const live = useMemo(() => {
    /* "connected" means an OUTSIDE agent over MCP — the resident team
       (Diazo and the specialists) doesn't count towards the setup steps */
    const outside = (name: string) => name !== '' && !roleByAgentName(name)
    const agentHere = Object.values(presences).some((p) => p.kind === 'agent' && outside(p.name))
    const agentWorked = tasks.some((t) => outside(t.agentName))
    return { connected: agentHere || agentWorked, tasked: agentWorked }
  }, [tasks, presences])

  /* a step, once seen live, stays done: fold the live signals into the
     stored progress as they light up */
  const next: Progress = {
    ...progress,
    connected: progress.connected || live.connected,
    tasked: progress.tasked || live.tasked,
  }
  if (next.connected !== progress.connected || next.tasked !== progress.tasked) {
    setProgress(next)
  }

  useEffect(() => save(progress), [progress])

  if (progress.dismissed) return null
  const allDone = progress.connected && progress.tasked

  function dismiss() {
    setProgress({ ...progress, dismissed: true })
  }

  function copy(text: string) {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }, console.error)
  }

  /* the same one-line prompt the Connect AI modal hands out: the MCP server
     ships its own instructions on connect, so the prompt only needs to name
     the canvas */
  const prompt = `Work on Diazo canvas ${canvasId}. Start with get_guide({ topic: "diazo-instructions" }) and follow it.`

  const checklist = (
    <>
      <Step done={!!progress.connected} label={t('canvas.stepConnect')}>
        {!progress.connected && (
          <>
            <p className={obHint}>{t('canvas.stepConnectHint')}</p>
            <Button variant="action" size="sm" className="mt-0.75 self-start" onClick={() => setShowConnect(true)}>
              {t('canvas.connectAi')}
            </Button>
          </>
        )}
      </Step>

      <Step done={!!progress.tasked} label={t('canvas.stepTask')}>
        {progress.connected && !progress.tasked && (
          <>
            <Button size="sm" className={obCopy} onClick={() => copy(prompt)}>
              {copied ? (
                <>
                  <CheckIcon size={12} />
                  {t('canvas.copiedLower')}
                </>
              ) : (
                t('canvas.copyStarterPrompt')
              )}
            </Button>
            <p className={obHint}>{t('canvas.stepTaskHint')}</p>
          </>
        )}
      </Step>

      {allDone && (
        <div className="flex flex-col gap-2.5 border-t border-line-soft pt-2.5">
          <p className="text-body text-ink-soft">{t('canvas.loopDone')}</p>
          <Button className="self-start" onClick={dismiss}>
            {t('canvas.gotIt')}
          </Button>
        </div>
      )}
    </>
  )

  const connect = showConnect && <ConnectModal canvasId={canvasId} onClose={() => setShowConnect(false)} />

  if (isMobile) {
    const done = [progress.connected, progress.tasked].filter(Boolean).length
    return (
      <>
        {connect}
        <Sheet>
          <SheetTrigger asChild>
            <Button
              variant="glass"
              className="pointer-events-auto absolute left-3 top-3 z-30 h-10 gap-2 rounded-full px-3.5 text-body font-medium text-ink"
            >
              <SparkIcon size={14} className="text-ink-2" /> {t('canvas.gettingStarted')}
              <span className="font-mono text-micro text-ink-3">{done}/2</span>
            </Button>
          </SheetTrigger>
          <SheetContent side="bottom" className="max-h-[min(78svh,620px)] gap-0 overflow-y-auto p-0">
            <div className="px-6 pt-[22px] pb-1 pr-14">
              <SheetTitle>{t('canvas.gettingStarted')}</SheetTitle>
              <SheetDescription className="mt-1">{t('canvas.gettingStartedDescription')}</SheetDescription>
            </div>
            <div className="flex flex-col gap-4 px-6 py-5">{checklist}</div>
            <Button
              variant="link"
              size="sm"
              className="mx-6 mb-6 self-start px-0 text-label text-ink-3"
              onClick={dismiss}
            >
              {t('canvas.dismissChecklist')}
            </Button>
          </SheetContent>
        </Sheet>
      </>
    )
  }

  /* Layers opens in this same corner, down to its pages: the card waits for it to close */
  if (layersOpen) return null

  return (
    /* the bottom left corner, above the Motion timeline when it is open. In a
       window where it would reach the bar, it sits above the bar instead */
    <div className="glass pointer-events-auto absolute bottom-[calc(var(--chrome-bottom,0px)+12px)] left-3 z-40 flex w-[340px] flex-col gap-3 rounded-panel px-5 pt-4 pb-5 max-[1240px]:bottom-[calc(var(--chrome-bottom,0px)+72px)]">
      <header className="flex items-center justify-between">
        <span className="text-heading font-medium">{t('canvas.gettingStarted')}</span>
        <IconButton size="sm" className="-mr-1" aria-label={t('canvas.dismiss')} onClick={dismiss}>
          <XIcon size="rail" />
        </IconButton>
      </header>

      {checklist}
      {connect}
    </div>
  )
}

function Step({ done, label, children }: { done: boolean; label: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      {/* one copy line tall, so the mark centres on the label's first line */}
      <span className={cn('flex h-[1lh] w-3.5 flex-none items-center text-copy', done ? 'text-ok' : 'text-ink-3')}>
        {done ? <CheckIcon size={14} /> : <CircleIcon size={12} />}
      </span>
      {/* the label's line box already leaves room under its text, so it sits
          tighter to its details than they sit to each other */}
      <div className="flex flex-col gap-0.5">
        <span className={cn('text-copy font-medium', done ? 'text-ink-2 line-through decoration-1' : 'text-ink')}>
          {label}
        </span>
        {children && <div className="flex flex-col gap-[5px]">{children}</div>}
      </div>
    </div>
  )
}
