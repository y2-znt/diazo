/** The Abyss editor shell: the top line, the bottom bar and its "…" menu,
 *  Talk and Ask, and Review Ink's bar (src/components/editor/). */
export const editor = {
  /* the top line */
  layersToggle: 'Layers',
  pageSettings: 'Page settings',

  /* the bottom bar */
  barLabel: 'Canvas tools',
  talk: 'Talk',
  talkTitle: 'Talk: dictate to the agent',
  talkListening: 'Listening',
  talkStop: 'Stop dictation',
  talkDenied: 'Diazo could not use the microphone ({error}).',
  ask: 'Ask',
  askTitle: 'Ask the agent',
  askClose: 'Close Ask',
  askHeading: 'Ask',
  more: 'More',
  moreTitle: 'More tools and actions',
  moreEdit: 'Edit',
  moreTools: 'More tools',
  moreCanvas: 'Canvas',
  moreAgents: 'Agents',
  zoomTool: 'Zoom (hold Z)',
  canvasInfo: 'Canvas info',
  canvasIdCaption: 'Canvas ID, for the MCP tools',
  agentActivity: 'Agent activity',
  memory: 'Memory',
  versionHistoryReason: 'Select one frame to see its versions',

  /* Review Ink's bar */
  reviewBar: 'Review tools',
  reviewHint: 'Review mode · draw on any frame',
  reviewColour: 'colour',
  reviewExit: 'exit',
  reviewErase: 'Erase the last mark',
  reviewClose: 'Leave review mode',
  reviewCount: { one: '{count} mark', other: '{count} marks' },
  reviewDelete: 'Delete mark',

  /* the canvas labels */
  frameDrafting: 'drafting',
  frameDraftingStep: 'drafting, {index} of {total}',
  frameWaiting: 'waiting',
  frameWaitingAnswer: 'waiting for your answer',
  frameWaitingAnyAnswer: 'waiting for an answer',
  frameCreated: 'new',
  frameCreatedBy: 'new, by {name}',
  frameChanged: 'changed',
  frameChangedBy: 'changed by {name}',
} as const
