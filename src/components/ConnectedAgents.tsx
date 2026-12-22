import { useCallback, useEffect, useState } from 'react'
import { api, errorMessage, type McpConnectionInfo } from '../lib/api'
import { posthog } from '../lib/posthog'
import { timeAgo } from '../lib/time'
import { useT } from '../lib/i18n'
import { FailureLine } from './FailureLine'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'
import { Note } from './ui/note'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from './ui/card'
import { UnplugIcon } from './ui/icons'
import { Skeleton } from './ui/skeleton'

/** The "Connected agents" card of /settings?pane=keys: the MCP clients this
 *  person approved over OAuth that still hold a live token, each with a
 *  Disconnect that deletes its tokens and consent for this account. */
export function ConnectedAgents() {
  const t = useT()
  const [connections, setConnections] = useState<McpConnectionInfo[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [error, setError] = useState('')
  /* an in-app dialog: window.confirm is a silent "cancel" in the desktop shell */
  const [confirming, setConfirming] = useState<McpConnectionInfo | null>(null)

  const load = useCallback(() => {
    api.listMcpConnections().then(setConnections, (e: unknown) => {
      console.error(e)
      setLoadFailed(true)
    })
  }, [])
  useEffect(load, [load])

  function retry() {
    setLoadFailed(false)
    load()
  }

  async function disconnect(connection: McpConnectionInfo) {
    setError('')
    try {
      await api.disconnectMcpClient(connection.clientId)
      posthog.capture('mcp_client_disconnected')
      setConnections((current) => current?.filter((c) => c.clientId !== connection.clientId) ?? null)
    } catch (e) {
      setError(errorMessage(e, t('agentKeys.connectedDisconnectFailed')))
    }
  }

  return (
    <SettingsCard>
      <CardHeader>
        <CardTitle>{t('agentKeys.connectedTitle')}</CardTitle>
        <CardDescription>{t('agentKeys.connectedDescription')}</CardDescription>
      </CardHeader>

      {!connections && !loadFailed && <Skeleton shape="row" className="mt-2" aria-label={t('common.loading')} />}
      {loadFailed && (
        <CardRow>
          <FailureLine onRetry={retry}>{t('agentKeys.connectedLoadFailed')}</FailureLine>
        </CardRow>
      )}
      {error && (
        <CardRow>
          <FailureLine>{error}</FailureLine>
        </CardRow>
      )}

      {connections?.map((connection) => (
        <CardRow
          key={connection.clientId}
          label={
            <span className="line-clamp-2 break-words text-ink" title={connection.name}>
              {connection.name}
            </span>
          }
          action={
            <Button
              size="sm"
              variant="ghost"
              className="max-sm:-ml-[9px]"
              aria-label={t('agentKeys.disconnectAria', { name: connection.name })}
              onClick={() => setConfirming(connection)}
            >
              <UnplugIcon /> {t('agentKeys.disconnect')}
            </Button>
          }
        >
          <Note>
            {t('agentKeys.connectedUsed', {
              connected: timeAgo(connection.connectedAt),
              used: timeAgo(connection.lastUsedAt),
            })}
          </Note>
        </CardRow>
      ))}
      {connections && connections.length === 0 && (
        <CardRow label={t('agentKeys.noConnectedRow')}>
          <Note>{t('agentKeys.noConnectedNote')}</Note>
        </CardRow>
      )}
      <ConfirmDialog
        open={!!confirming}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={t('agentKeys.disconnectConfirmTitle', { name: confirming?.name ?? '' })}
        description={t('agentKeys.disconnectConfirmDescription')}
        confirmLabel={t('agentKeys.disconnectConfirm')}
        destructive
        onConfirm={() => {
          const target = confirming
          setConfirming(null)
          if (target) void disconnect(target)
        }}
      />
    </SettingsCard>
  )
}
