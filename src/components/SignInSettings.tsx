import { useCallback, useEffect, useState } from 'react'
import { adminApi, ApiError, type AdminInstanceSettings } from '../lib/api'
import { useT, type PlainMessageKey } from '../lib/i18n'
import type { InstanceSettingsPatch, InstanceSettingsRefusal } from '../../shared/instanceSettings'
import { Callout } from './ui/callout'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from './ui/card'
import { Switch } from './ui/switch'
import { InfoIcon } from './ui/icons'
import { Skeleton } from './ui/skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { FailureLine } from './FailureLine'

/* the Select cannot carry an empty value, so "no default workspace" is this */
const NONE = '__none__'

const REFUSALS: Record<InstanceSettingsRefusal, PlainMessageKey> = {
  sso_not_configured: 'admin.refusalSsoNotConfigured',
  sso_no_admin_signed_in: 'admin.refusalSsoNoAdmin',
  workspace_not_found: 'admin.refusalWorkspaceNotFound',
  invalid: 'admin.refusalInvalid',
}

function refusalOf(error: unknown): InstanceSettingsRefusal | null {
  if (!(error instanceof ApiError)) return null
  const refusal = error.body.refusal
  return typeof refusal === 'string' && refusal in REFUSALS ? (refusal as InstanceSettingsRefusal) : null
}

/**
 * Admin → Sign-in: the instance's sign-in policy (shared/instanceSettings.ts)
 * over the providers its environment wired up. Each control saves on change;
 * a refused change puts the control back and says why.
 */
export function SignInSettings() {
  const t = useT()
  const [view, setView] = useState<AdminInstanceSettings | null>(null)
  const [failed, setFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    adminApi
      .instanceSettings()
      .then((next) => {
        setView(next)
        setFailed(false)
      })
      .catch(() => setFailed(true))
  }, [])
  useEffect(load, [load])

  async function save(patch: InstanceSettingsPatch) {
    setBusy(true)
    setError(null)
    try {
      setView(await adminApi.updateInstanceSettings(patch))
    } catch (e) {
      const refusal = refusalOf(e)
      setError(t(refusal ? REFUSALS[refusal] : 'admin.saveFailed'))
    } finally {
      setBusy(false)
    }
  }

  if (failed) {
    return (
      <FailureLine className="mt-7" onRetry={load}>
        {t('admin.signInLoadFailed')}
      </FailureLine>
    )
  }
  if (!view) {
    return (
      <div className="mt-7 flex max-w-[880px] flex-col gap-3" aria-label={t('admin.loading')} aria-busy>
        <Skeleton className="h-10 w-60 max-w-full" />
        <Skeleton shape="row" index={1} />
        <Skeleton shape="row" index={2} />
      </div>
    )
  }

  const { settings, providers, workspaces } = view
  const sso = providers.displayName ?? 'SSO'
  const social = [providers.google && 'Google', providers.microsoft && 'Microsoft', providers.apple && 'Apple'].filter(
    (name): name is string => !!name,
  )
  /* why the auto-redirect switch is off-limits right now, if it is */
  const redirectBlocker = !providers.enabled
    ? t('admin.ssoAutoRedirectUnavailable')
    : !view.ssoAdminSignedIn && !settings.ssoAutoRedirect
      ? t('admin.ssoAutoRedirectGuard', { provider: sso })
      : null

  return (
    <div className="flex flex-col">
      {error && (
        <Callout tone="error" className="mt-6 max-w-[880px]">
          {error}
        </Callout>
      )}
      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('admin.methodsTitle')}</CardTitle>
          <CardDescription>{t('admin.methodsDescription')}</CardDescription>
        </CardHeader>
        <CardRow label={t('admin.providerEmail')}>
          <Setting
            id="email-password-signup"
            checked={settings.emailPasswordSignup}
            disabled={busy}
            onChange={(checked) => void save({ emailPasswordSignup: checked })}
            label={t('admin.emailPasswordSignup')}
            hint={t('admin.emailPasswordSignupHint')}
          />
        </CardRow>
        {social.map((name) => (
          <CardRow key={name} label={name}>
            <span className="text-body text-ink-2">{t('admin.providerSocialHint')}</span>
          </CardRow>
        ))}
        <CardRow label={t('admin.providerSso', { provider: sso })}>
          {providers.enabled ? (
            <Setting
              id="sso-auto-redirect"
              checked={settings.ssoAutoRedirect}
              disabled={busy || !!redirectBlocker}
              onChange={(checked) => void save({ ssoAutoRedirect: checked })}
              label={t('admin.ssoAutoRedirect')}
              hint={`${t('admin.ssoAutoRedirectHint')} ${t('admin.ssoAutoRedirectEscape')}`}
              blocker={redirectBlocker}
            />
          ) : (
            <span className="text-body text-ink-2">{t('admin.ssoNotConfigured')}</span>
          )}
        </CardRow>
      </SettingsCard>

      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('admin.newAccountsTitle')}</CardTitle>
          <CardDescription>{t('admin.newAccountsDescription')}</CardDescription>
        </CardHeader>
        <CardRow
          label={t('admin.defaultWorkspace')}
          control={
            <Select
              value={settings.defaultWorkspaceId ?? NONE}
              disabled={busy}
              onValueChange={(value) => void save({ defaultWorkspaceId: value === NONE ? null : value })}
            >
              <SelectTrigger className="w-full" aria-label={t('admin.defaultWorkspace')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>{t('admin.defaultWorkspaceNone')}</SelectItem>
                {workspaces.map((ws) => (
                  <SelectItem value={ws.id} key={ws.id}>
                    {ws.name} · {t('admin.workspaceMembers', { count: ws.memberCount })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        >
          <span className="text-body text-ink-2">{t('admin.defaultWorkspaceHint')}</span>
        </CardRow>
      </SettingsCard>
    </div>
  )
}

/** One method's own setting: the switch beside the words that say what it
 *  does, so each row carries a different control rather than a shared
 *  column of toggles that all look like "method on or off". */
function Setting({
  id,
  checked,
  disabled,
  onChange,
  label,
  hint,
  blocker,
}: {
  id: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  label: string
  hint: string
  /** why the switch cannot be turned on right now, if it cannot */
  blocker?: string | null
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2.5">
        <Switch id={id} size="sm" checked={checked} disabled={disabled} onCheckedChange={onChange} />
        <label htmlFor={id} className="text-body text-ink">
          {label}
        </label>
      </div>
      <span className="max-w-[62em] text-caption text-ink-2">
        {hint}
        {blocker && (
          <span className="mt-1 flex items-start gap-1.5 text-caution-ink">
            <InfoIcon size="rail" className="mt-px flex-none" />
            <span className="min-w-0">{blocker}</span>
          </span>
        )}
      </span>
    </div>
  )
}
