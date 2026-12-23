import { useEffect, useState } from 'react'
import { api } from './api'
import { useStore } from './store'

/* the names are asked for once per page load, whoever needs one */
let asked: Promise<ReadonlyMap<string, string>> | undefined

function workspaceNames() {
  asked ??= api.listWorkspaces().then(
    ({ workspaces }) => new Map(workspaces.map(({ id, name }) => [id, name])),
    (err: unknown) => {
      asked = undefined
      throw err
    },
  )
  return asked
}

/** The open canvas's workspace, by name; nothing for a personal canvas, or
 *  one the person reads without being in its workspace. */
export function useWorkspaceName(): string | undefined {
  const id = useStore((s) => s.canvas?.workspaceId)
  const [names, setNames] = useState<ReadonlyMap<string, string>>()
  useEffect(() => {
    if (!id) return
    let live = true
    workspaceNames().then(
      (read) => live && setNames(read),
      (err) => console.error('[runs] could not read the workspace name', err),
    )
    return () => {
      live = false
    }
  }, [id])
  return id ? names?.get(id) : undefined
}
