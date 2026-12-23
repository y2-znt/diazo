import type { RunnerProvider } from '../../shared/agentRunner'
import type { Brand } from '../components/ui/brand-mark'

/** The brand whose mark each connection wears beside its name. A custom
 *  provider has none here. */
export const RUNNER_BRAND: Partial<Record<RunnerProvider, Brand>> = {
  'claude-local': 'claude',
  'devin-local': 'devin',
  'grok-local': 'grok',
  'anthropic-key': 'claude',
  chatgpt: 'openai',
  'openai-key': 'openai',
  'gemini-key': 'gemini',
  'openrouter-key': 'openrouter',
  'deepseek-key': 'deepseek',
  'kimi-key': 'kimi',
  'kimi-code': 'kimi',
}
