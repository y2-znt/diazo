/* The editor's bottom bar, for fixtures that mount the Stage alone: since the
   Abyss shell the canvas page draws the tools there, not the Stage, so a
   test that picks a tool finds it where people do. */

import { Fragment, createElement, type ReactElement } from 'react'
import { EditorBar } from '../../src/components/editor/EditorBar'

const noop = () => {}

export function withEditorBar(stage: ReactElement): ReactElement {
  return createElement(
    Fragment,
    null,
    stage,
    createElement(
      'div',
      { style: { position: 'absolute', left: '50%', bottom: 8, zIndex: 40, transform: 'translateX(-50%)' } },
      createElement(EditorBar, {
        canvasId: 'c',
        guest: false,
        askOpen: false,
        onToggleAsk: noop,
        onDictate: noop,
        menu: { onOpenView: noop, onCopy: noop },
      }),
    ),
  )
}
