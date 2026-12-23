/**
 * What a Claude Code answers when asked for its models (2.1.354, one line of
 * each kind it lists), as the desktop shell passes it on (`parse_models` in
 * desktop/src-tauri/src/claude.rs).
 */
const FULL = ['low', 'medium', 'high', 'xhigh', 'max']
const line = (value: string, resolvedModel: string, displayName: string, description: string, more: object = {}) => ({
  value,
  resolvedModel,
  displayName,
  description,
  overflow: false,
  supportsEffort: true,
  supportedEffortLevels: FULL,
  ...more,
})

export const CLAUDE_CODE_LISTED = [
  line('default', 'claude-opus-5-6', 'Default (recommended)', 'Opus 5.6 · For complex work and everyday tasks'),
  line('opus', 'claude-opus-5-6', 'Opus 5.6', 'For complex work and everyday tasks'),
  line('fable', 'claude-fable-5-2', 'Fable 5.2', 'For your toughest challenges'),
  line('sonnet', 'claude-sonnet-5-6', 'Sonnet 5.6', 'Most efficient for simpler tasks'),
  line('haiku', 'claude-haiku-5-5', 'Haiku 5.5', 'Fastest for quick answers'),
  line('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5', 'For complex work and everyday tasks', { overflow: true }),
  line('claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001', 'Haiku 4.5', 'Fastest for quick answers', {
    overflow: true,
    supportsEffort: null,
    supportedEffortLevels: null,
  }),
  line('claude-opus-4-6', 'claude-opus-4-6', 'Opus 4.6', 'For complex work and everyday tasks', {
    overflow: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
  }),
  line('claude-mythos-5-2', 'claude-mythos-5-2', 'Mythos 5.2', '', { overflow: true }),
]
