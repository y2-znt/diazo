import { env } from './env.ts'
import { modelNameForId, type RunnerPick } from '../shared/agentRunner.ts'
import { modelLine, newestOfLines } from '../shared/modelLines.ts'
import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, asc, eq, like, sql } from 'drizzle-orm'
import { undoIfAccountGone } from './accountGone.ts'
import { db } from './db/index.ts'
import { modelAccounts } from './db/schema.ts'
import { ModelAccountsUnavailable, rustAway, rustOwnsSettings, writeModelAccountInRust } from './rustOwned.ts'
import {
  DEEPSEEK_MODELS,
  DEFAULT_ANTHROPIC_MODEL,
  KIMI_CODE_MODELS,
  KIMI_MODELS,
  OPENROUTER_MODELS,
  isReasoningEffort,
  type ModelOption,
} from '../shared/modelMenu.ts'
import { CLAUDE_API_MODEL, GEMINI_API_MODEL, modelCatalogFor, OPENAI_API_MODEL } from './modelCatalog.ts'
import { customProvidersEnabled } from './customProviderFetch.ts'
import {
  CUSTOM_PROVIDER_PREFIX,
  MAX_CUSTOM_PROVIDERS,
  isCustomProviderKind,
  parseCustomHeaders,
  parseCustomProviderConfig,
  type CustomModel,
  type CustomProviderConfig,
  type CustomProviderKind,
} from '../shared/customProvider.ts'
import { effortFor, modelFor, openaiEffort } from './openaiAgent.ts'
import { effortLevels, isEffortLevel, resolveEffort, type EffortLevel, type ResolvedEffort } from '../shared/effort.ts'

/**
 * "Bring your own model": a user connects their ChatGPT subscription (or an
 * OpenAI API key) so the Doop Agent keeps working once their free tasks are
 * spent. One row per user and provider kind, so several can be connected at
 * once; each can be switched off without losing its credential, and
 * `agentDefaults.ts` says which one runs work nobody picked a connection for.
 * The tokens live only here and are never sent to a browser.
 *
 * The ChatGPT path uses the same OAuth clients the Codex CLI does, against
 * auth.openai.com, with inference through ChatGPT's Codex backend. OpenAI
 * registers no redirect URI for a hosted app, so the browser flow can only
 * redirect to a loopback URL — which gives three ways in, cheapest first:
 *
 *  - Doop and the browser on the same machine (local dev, self-host, desktop):
 *    we listen on 127.0.0.1:1455 ourselves and catch the redirect. Nothing to
 *    copy, and no account setting to turn on.
 *  - Doop hosted elsewhere: the device flow (`codex login --device-auth`),
 *    which has no redirect at all — the user types a short code at
 *    auth.openai.com and this process polls until they approve. Needs "device
 *    code authorization" enabled on their ChatGPT account.
 *  - Fallback when device codes are disallowed: the browser flow anyway, with
 *    the user pasting the dead loopback page's URL back to us.
 *
 * All three end at the same PKCE code exchange, server-side: we never see the
 * user's OpenAI password, and disconnecting deletes the row.
 *
 * Worth knowing before you ship this: driving a ChatGPT subscription from a
 * third-party server is not something OpenAI's terms sanction, and heavy use
 * can get an account rate-limited or suspended. The API-key path is the
 * boring, fully supported alternative and shares everything downstream.
 */

const ISSUER = env.CHATGPT_OAUTH_ISSUER
/* the Codex CLI's public client; overridable if OpenAI ever issues our own */
const CLIENT_ID = env.CHATGPT_OAUTH_CLIENT_ID
/* fixed by the client registration above — the browser will fail to load it,
   which is fine: the authorization code is in the URL by then */
const REDIRECT_URI = env.CHATGPT_OAUTH_REDIRECT_URI
/* auth.openai.com sits behind a bot filter that challenges a default Node
   fetch — an ordinary product User-Agent passes where no header at all does */
const AUTH_USER_AGENT = env.CHATGPT_AUTH_USER_AGENT

/** The providers Doop knows by name. */
export type BuiltinAccountKind =
  | 'chatgpt'
  | 'openai-key'
  | 'anthropic-key'
  | 'openrouter-key'
  | 'gemini-key'
  | 'deepseek-key'
  | 'kimi-key'
  | 'kimi-code'
  | 'elevenlabs-key'

/** A built-in provider, or one a person connected by URL (`custom:<id>`). */
export type AccountKind = BuiltinAccountKind | CustomProviderKind

const ACCOUNT_KINDS: readonly string[] = [
  'chatgpt',
  'openai-key',
  'anthropic-key',
  'openrouter-key',
  'gemini-key',
  'deepseek-key',
  'kimi-key',
  'kimi-code',
  'elevenlabs-key',
] satisfies BuiltinAccountKind[]

export interface ModelAccount {
  userId: string
  kind: AccountKind
  accountId?: string
  email?: string
  plan?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  apiKey?: string
  /** model tier the user picked; unset = the server default */
  model?: string
  /** how hard it thinks: the OpenAI effort set in Settings, or on any kind
   *  what one card's pick asks for; unset = the server default (OpenAI) or
   *  Medium. What the model is really sent is `accountEffortFor`. */
  effort?: EffortLevel
  /** off keeps the credential but takes the account out of use */
  enabled: boolean
  connectedAt: number
  /** a custom provider's description; set exactly when the kind is custom */
  custom?: CustomProviderConfig
  /** a custom provider's extra request headers */
  headers?: Record<string, string>
}

/** A custom provider as Settings shows it: the description, which headers
 *  are set and whether there is a key, never their values. */
export interface CustomProviderStatus extends CustomProviderConfig {
  headerNames: string[]
  hasKey: boolean
}

/** What the browser is allowed to know about one account: never a token. */
export interface AccountStatus {
  kind: AccountKind
  enabled: boolean
  email?: string
  plan?: string
  /** the model tier in effect, resolved (never null in a status) */
  model?: string
  /** the reasoning effort in effect, resolved; only the OpenAI kinds have one */
  effort?: string
  connectedAt: number
  custom?: CustomProviderStatus
}

export function isBuiltinAccountKind(value: unknown): value is BuiltinAccountKind {
  return typeof value === 'string' && ACCOUNT_KINDS.includes(value)
}

export function isAccountKind(value: unknown): value is AccountKind {
  return isBuiltinAccountKind(value) || isCustomProviderKind(value)
}

const OPENAI_KINDS: readonly string[] = ['chatgpt', 'openai-key']

export function takesReasoningEffort(kind: AccountKind): boolean {
  return OPENAI_KINDS.includes(kind)
}

export function chatgptConnectEnabled(): boolean {
  return !env.CHATGPT_CONNECT_DISABLED
}

/* ---------------------------------------------------------------- */
/* storage                                                          */
/* ---------------------------------------------------------------- */

/** A stored custom provider's description and headers, re-checked on the
 *  way out so a row written by another build can never run half-valid. */
function customOf(row: typeof modelAccounts.$inferSelect): Pick<ModelAccount, 'custom' | 'headers'> | null {
  if (!customProvidersEnabled()) return null
  const config = parseCustomProviderConfig(row.custom)
  if (!config.ok) {
    console.warn(`[doop-agent] ignoring custom provider ${row.kind} for user ${row.userId}: ${config.error}`)
    return null
  }
  let stored: unknown = {}
  try {
    stored = row.customHeaders ? JSON.parse(row.customHeaders) : {}
  } catch {
    stored = null
  }
  const headers = parseCustomHeaders(stored)
  if (!headers.ok) {
    console.warn(`[doop-agent] ignoring custom provider ${row.kind} for user ${row.userId}: unreadable headers`)
    return null
  }
  return { custom: config.value, ...(Object.keys(headers.value).length ? { headers: headers.value } : {}) }
}

function toAccount(row: typeof modelAccounts.$inferSelect): ModelAccount | null {
  if (isCustomProviderKind(row.kind)) {
    /* switched off by the operator, or unreadable: as if not connected */
    const custom = customOf(row)
    if (!custom) return null
    return { ...baseAccount(row, row.kind), ...custom }
  }
  if (!isBuiltinAccountKind(row.kind)) {
    /* a kind this build doesn't know (a rollback after an upgrade, say) —
       treating it as disconnected beats running it as the wrong provider */
    console.warn(`[doop-agent] ignoring model account with unknown kind "${row.kind}" for user ${row.userId}`)
    return null
  }
  return baseAccount(row, row.kind)
}

function baseAccount(row: typeof modelAccounts.$inferSelect, kind: AccountKind): ModelAccount {
  return {
    userId: row.userId,
    kind,
    ...(row.accountId ? { accountId: row.accountId } : {}),
    ...(row.email ? { email: row.email } : {}),
    ...(row.plan ? { plan: row.plan } : {}),
    ...(row.accessToken ? { accessToken: row.accessToken } : {}),
    ...(row.refreshToken ? { refreshToken: row.refreshToken } : {}),
    ...(row.expiresAt != null ? { expiresAt: row.expiresAt } : {}),
    ...(row.apiKey ? { apiKey: row.apiKey } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(isReasoningEffort(row.reasoningEffort) ? { effort: row.reasoningEffort } : {}),
    enabled: row.enabled,
    connectedAt: row.connectedAt,
  }
}

/** Every account this person connected, switched on or off, oldest first. */
export async function getAccounts(userId: string): Promise<ModelAccount[]> {
  const rows = await db
    .select()
    .from(modelAccounts)
    .where(eq(modelAccounts.userId, userId))
    .orderBy(asc(modelAccounts.connectedAt))
  return rows.map(toAccount).filter((account): account is ModelAccount => account !== null)
}

/** One provider's account, switched on or off, or null when not connected. */
export async function getAccount(userId: string, kind: AccountKind): Promise<ModelAccount | null> {
  const [row] = await db
    .select()
    .from(modelAccounts)
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  return row ? toAccount(row) : null
}

export function statusOf(account: ModelAccount): AccountStatus {
  return {
    kind: account.kind,
    enabled: account.enabled,
    ...(account.email ? { email: account.email } : {}),
    ...(account.plan ? { plan: account.plan } : {}),
    /* resolved, so the UI shows what will actually run rather than "default" */
    model: accountModelFor(account),
    ...(takesReasoningEffort(account.kind) ? { effort: effortFor(account) } : {}),
    connectedAt: account.connectedAt,
    ...(account.custom
      ? {
          custom: {
            ...account.custom,
            headerNames: Object.keys(account.headers ?? {}),
            hasKey: Boolean(account.apiKey),
          },
        }
      : {}),
  }
}

const DEFAULT_OPENROUTER = env.DOOP_AGENT_OPENROUTER_MODEL
const DEFAULT_GEMINI = env.DOOP_AGENT_GEMINI_MODEL
const DEFAULT_DEEPSEEK = env.DOOP_AGENT_DEEPSEEK_MODEL
const DEFAULT_KIMI = env.DOOP_AGENT_KIMI_MODEL
const DEFAULT_KIMI_CODE = env.DOOP_AGENT_KIMI_CODE_MODEL

/* the kinds whose menu is a hand-checked roster and nothing else: the roster's
   vision flags are all the run-time check knows about their models */
const ROSTERS: Partial<Record<BuiltinAccountKind, ModelOption[]>> = {
  'openrouter-key': OPENROUTER_MODELS,
  'deepseek-key': DEEPSEEK_MODELS,
  'kimi-key': KIMI_MODELS,
  'kimi-code': KIMI_CODE_MODELS,
}

function rosterPolicy(roster: ModelOption[], fallback: string) {
  return {
    resolve: (model?: string) => model || fallback,
    isKnown: (model: string) => roster.some((option) => option.id === model),
  }
}

interface ModelPolicy {
  resolve(model?: string): string
  isKnown(model: string): boolean
}

/* per-kind model policy: how a stored (possibly unset or stale) model id
   resolves to the one that will run, and which ids the picker may set */
const MODEL_POLICY: Record<BuiltinAccountKind, ModelPolicy> = {
  /* the catalog-backed kinds take any id shaped like their provider's: the
     picker offers what the provider's catalog lists (server/modelCatalog.ts)
     and the run is the final check, as it always was */
  chatgpt: { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  'openai-key': { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  /* any Claude id the catalog offered (or the user typed) runs as is; an
     unset model, or a Claude Code short name saved by an older build, falls
     back to the default — the Messages API takes full ids only */
  'anthropic-key': {
    resolve: (model) => (model && CLAUDE_API_MODEL.test(model) ? model : DEFAULT_ANTHROPIC_MODEL),
    isKnown: (model) => CLAUDE_API_MODEL.test(model),
  },
  /* OpenRouter keeps its curated roster: the roster's vision flags are what
     the run-time check knows, and its catalog mixes in text-only models */
  'openrouter-key': rosterPolicy(OPENROUTER_MODELS, DEFAULT_OPENROUTER),
  'gemini-key': {
    resolve: (model) => model || DEFAULT_GEMINI,
    isKnown: (model) => GEMINI_API_MODEL.test(model),
  },
  /* DeepSeek and Kimi too: their catalogs list ids without saying which see images */
  'deepseek-key': rosterPolicy(DEEPSEEK_MODELS, DEFAULT_DEEPSEEK),
  'kimi-key': rosterPolicy(KIMI_MODELS, DEFAULT_KIMI),
  'kimi-code': rosterPolicy(KIMI_CODE_MODELS, DEFAULT_KIMI_CODE),
  'elevenlabs-key': { resolve: () => '', isKnown: () => false },
}

/* a custom provider runs the models its person listed, and only those: an
   unset or delisted pick runs on the first of them */
function customPolicy(config: CustomProviderConfig): ModelPolicy {
  const isKnown = (model: string) => config.models.some((option) => option.id === model)
  return {
    resolve: (model) => (model && isKnown(model) ? model : (config.models[0]?.id ?? '')),
    isKnown,
  }
}

type PolicySubject = Pick<ModelAccount, 'kind' | 'custom'>

function policyFor(account: PolicySubject): ModelPolicy {
  if (isBuiltinAccountKind(account.kind)) return MODEL_POLICY[account.kind]
  if (!account.custom) throw new Error(`${account.kind} has no provider description`)
  return customPolicy(account.custom)
}

export function accountModelFor(account: PolicySubject & Pick<ModelAccount, 'model'>): string {
  return policyFor(account).resolve(account.model)
}

/** Whether the picker may set this id on this account. */
export function isKnownAccountModel(account: PolicySubject, model: string): boolean {
  return policyFor(account).isKnown(model)
}

/** The custom provider model this account resolves to, with its flags. */
export function customModelFor(account: ModelAccount): CustomModel | undefined {
  const model = accountModelFor(account)
  return account.custom?.models.find((option) => option.id === model)
}

/** The account as one card asked to run it: the pick's model where the kind
 *  knows it, its effort, the account's own otherwise. The row is untouched;
 *  this is for one run, and `accountEffortFor` fits the effort to the model. */
export function accountWithPick(account: ModelAccount, pick: RunnerPick | undefined): ModelAccount {
  if (!pick || pick.provider !== account.kind) return account
  return {
    ...account,
    ...(pick.model && isKnownAccountModel(account, pick.model) ? { model: pick.model } : {}),
    ...(isEffortLevel(pick.effort) ? { effort: pick.effort } : {}),
  }
}

/** The effort levels one model takes on this account, for its menu entry. */
export function accountEffortLevels(account: ModelAccount, model: string): readonly EffortLevel[] {
  if (account.kind === 'elevenlabs-key') return []
  return effortLevels(account.kind, model, account.custom?.models.find((option) => option.id === model)?.efforts)
}

/** The effort this account's next run is sent, on the model it resolves to;
 *  undefined when that model has no effort control. */
export function accountEffortFor(account: ModelAccount): ResolvedEffort | undefined {
  if (takesReasoningEffort(account.kind)) return openaiEffort(account)
  return resolveEffort(accountEffortLevels(account, accountModelFor(account)), account.effort)
}

/** Whether the model this account resolves to can see images. Trusted to,
 *  except on the roster kinds, whose rosters mix text-only models: there an id
 *  off the roster (a server env override) gets the conservative answer, a
 *  degraded run rather than a 400 on the first screenshot. */
export function accountVisionFor(account: PolicySubject & Pick<ModelAccount, 'model'>): boolean {
  const model = accountModelFor(account)
  /* a custom provider's models say for themselves, as their person set them */
  if (account.custom) return account.custom.models.find((option) => option.id === model)?.vision ?? false
  if (!isBuiltinAccountKind(account.kind)) return false
  /* the other kinds' catalogs offer models with image input alone */
  const roster = ROSTERS[account.kind]
  return roster ? (roster.find((entry) => entry.id === model)?.vision ?? false) : true
}

/** Change which model tier one account runs on. */
export async function setAccountModel(userId: string, kind: AccountKind, model: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (!isKnownAccountModel(account, model)) throw new Error('unknown model')
  await savePick(account, { model })
}

/** Change how hard a connected OpenAI model thinks per turn. */
export async function setAccountEffort(userId: string, kind: AccountKind, effort: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (!takesReasoningEffort(account.kind)) throw new Error('only OpenAI models take a reasoning effort')
  if (!isReasoningEffort(effort)) throw new Error('unknown reasoning effort')
  await savePick(account, { reasoningEffort: effort })
}

/** Switch one account on or off, keeping its credential. */
export async function setAccountEnabled(userId: string, kind: AccountKind, enabled: boolean): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  await savePick(account, { enabled })
}

/** Write ONLY the picked column, and only onto the account the pick was
 *  checked against. A whole-row upsert here would carry the tokens read
 *  moments ago back over a refresh that landed in between (the refresh token
 *  is single-use, so that forces a reconnect), and two picks made at once
 *  would undo each other; matching the kind keeps a pick validated for one
 *  provider off an account that switched to another meanwhile. */
async function savePick(
  account: Pick<ModelAccount, 'userId' | 'kind'>,
  pick: { model: string } | { reasoningEffort: string } | { enabled: boolean },
): Promise<void> {
  if (rustOwnsSettings()) {
    const written = await writeModelAccountInRust(account.userId, { op: 'pick', data: { kind: account.kind, ...pick } })
    if (!written) throw new Error('the connected account changed — pick again')
    return
  }
  const written = await db
    .update(modelAccounts)
    .set({ ...pick, updatedAt: Date.now() })
    .where(and(eq(modelAccounts.userId, account.userId), eq(modelAccounts.kind, account.kind)))
    .returning({ userId: modelAccounts.userId })
  if (!written.length) throw new Error('the connected account changed — pick again')
}

async function save(account: Omit<ModelAccount, 'connectedAt' | 'enabled'>): Promise<void> {
  const now = Date.now()
  const row = {
    userId: account.userId,
    kind: account.kind,
    accountId: account.accountId ?? null,
    email: account.email ?? null,
    plan: account.plan ?? null,
    accessToken: account.accessToken ?? null,
    refreshToken: account.refreshToken ?? null,
    expiresAt: account.expiresAt ?? null,
    apiKey: account.apiKey ?? null,
    model: account.model ?? (await listedModel({ ...account, enabled: true, connectedAt: now })) ?? null,
    reasoningEffort: account.effort ?? null,
    /* a connection, or a reconnection, is meant to be used */
    enabled: true,
    connectedAt: now,
    updatedAt: now,
  }
  if (rustOwnsSettings()) {
    if (!(await writeModelAccountInRust(row.userId, { op: 'save', data: row })))
      throw new Error('this account was deleted')
    return
  }
  await db
    .insert(modelAccounts)
    .values(row)
    .onConflictDoUpdate({
      target: [modelAccounts.userId, modelAccounts.kind],
      set: {
        enabled: true,
        accountId: row.accountId,
        email: row.email,
        plan: row.plan,
        accessToken: row.accessToken,
        refreshToken: row.refreshToken,
        expiresAt: row.expiresAt,
        apiKey: row.apiKey,
        model: row.kind === 'chatgpt' ? row.model : sql`coalesce(${modelAccounts.model}, ${row.model})`,
        reasoningEffort: row.kind === 'chatgpt' ? row.reasoningEffort : modelAccounts.reasoningEffort,
        updatedAt: row.updatedAt,
      },
    })
  await undoIfAccountGone(row.userId, () => disconnect(row.userId, row.kind))
}

export async function disconnect(userId: string, kind: AccountKind): Promise<void> {
  if (rustOwnsSettings()) {
    await writeModelAccountInRust(userId, { op: 'disconnect', kind })
    return
  }
  await db.delete(modelAccounts).where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
}

/** What a ChatGPT token refresh changes on the account. */
interface RefreshedTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId?: string
  plan?: string
}

/**
 * Write ONLY the refreshed token columns, and only if the row still exists.
 * A full upsert here would race the user: disconnecting mid-refresh would see
 * the row re-created, and changing the model mid-refresh would see it reverted
 * to whatever this refresh started with.
 */
async function saveRefreshedTokens(
  userId: string,
  tokens: RefreshedTokens,
  previous: string,
  on: Pick<typeof db, 'update'> = db,
): Promise<void> {
  if (rustOwnsSettings()) {
    if (!(await writeModelAccountInRust(userId, { op: 'refresh', data: { ...tokens }, previous }))) {
      throw new Error('the connected account changed — reconnect it')
    }
    return
  }
  try {
    await on
      .update(modelAccounts)
      .set({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
        ...(tokens.plan ? { plan: tokens.plan } : {}),
        updatedAt: Date.now(),
      })
      .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, 'chatgpt')))
  } catch {
    /* a failed query is reported with its values, the tokens here: said
       without them, since this ends in a log and in the run's error */
    throw new Error('The refreshed ChatGPT connection could not be saved. Try again.')
  }
}

/* ---------------------------------------------------------------- */
/* ChatGPT OAuth (PKCE)                                             */
/* ---------------------------------------------------------------- */

interface PendingAuth {
  userId: string
  verifier: string
  at: number
}

const pending = new Map<string, PendingAuth>()
const PENDING_TTL_MS = 15 * 60_000

function sweepPending() {
  const cutoff = Date.now() - PENDING_TTL_MS
  for (const [state, entry] of pending) if (entry.at < cutoff) pending.delete(state)
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Begin the flow: returns the OpenAI authorize URL to open in a new tab. */
export function beginChatgptAuth(userId: string): { url: string; state: string } {
  sweepPending()
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(24))
  pending.set(state, { userId, verifier, at: Date.now() })
  const url = new URL('/oauth/authorize', ISSUER)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', CLIENT_ID)
  url.searchParams.set('redirect_uri', REDIRECT_URI)
  url.searchParams.set('scope', 'openid profile email offline_access')
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('id_token_add_organizations', 'true')
  url.searchParams.set('codex_cli_simplified_flow', 'true')
  url.searchParams.set('state', state)
  return { url: url.toString(), state }
}

/** Accepts either the bare `code` or the whole failed-redirect URL pasted
 *  out of the browser's address bar. */
export function parseAuthCode(input: string): { code: string; state?: string } {
  const raw = input.trim()
  if (!raw) throw new Error('Paste the URL you were redirected to (or the code from it)')
  if (raw.includes('://') || raw.startsWith('localhost')) {
    let url: URL
    try {
      url = new URL(raw.includes('://') ? raw : `http://${raw}`)
    } catch {
      throw new Error("That doesn't look like the redirect URL — copy the whole address bar")
    }
    const error = url.searchParams.get('error')
    if (error) throw new Error(`OpenAI refused the connection: ${url.searchParams.get('error_description') || error}`)
    const code = url.searchParams.get('code')
    if (!code) throw new Error('That URL has no ?code= in it — copy the address you were redirected to')
    return { code, ...(url.searchParams.get('state') ? { state: url.searchParams.get('state')! } : {}) }
  }
  return { code: raw }
}

function equalState(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

async function tokenRequest(form: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
  const res = await fetch(new URL('/oauth/token', ISSUER), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': AUTH_USER_AGENT,
    },
    body: new URLSearchParams(form).toString(),
    ...(signal ? { signal } : {}),
  })
  const text = await res.text()
  let body: TokenResponse
  try {
    body = JSON.parse(text) as TokenResponse
  } catch {
    throw new Error(`OpenAI returned an unreadable token response (${res.status})`)
  }
  if (!res.ok || body.error) {
    /* OpenAI returns error/error_description as a string most of the time and
       as an object some of the time; either way the user needs words */
    throw new Error(describe(body.error_description) || describe(body.error) || `OpenAI rejected this (${res.status})`)
  }
  return body
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['message', 'error_description', 'error', 'detail']) {
      if (typeof record[key] === 'string') return record[key]
    }
    return JSON.stringify(value).slice(0, 200)
  }
  return ''
}

interface IdTokenClaims {
  email?: string
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: string
    chatgpt_plan_type?: string
  }
}

/** Read the id_token's payload. It arrived over TLS straight from the token
 *  endpoint, so this is a field read, not a trust decision — we never accept
 *  an id_token from anywhere else. */
function readIdToken(idToken: string | undefined): IdTokenClaims {
  if (!idToken) return {}
  const payload = idToken.split('.')[1]
  if (!payload) return {}
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdTokenClaims
  } catch {
    return {}
  }
}

/** Finish the flow: exchange the pasted code and store the account. */
export async function completeChatgptAuth(userId: string, pastedInput: string): Promise<void> {
  sweepPending()
  const { code, state } = parseAuthCode(pastedInput)
  /* the verifier is looked up by the state we minted; without a state we fall
     back to this user's most recent pending attempt */
  let entry: PendingAuth | undefined
  let entryState: string | undefined
  if (state) {
    for (const [candidate, value] of pending) {
      if (equalState(candidate, state)) {
        entry = value
        entryState = candidate
        break
      }
    }
    if (entry && entry.userId !== userId) entry = undefined
  } else {
    for (const [candidate, value] of pending) {
      if (value.userId !== userId) continue
      if (!entry || value.at > entry.at) {
        entry = value
        entryState = candidate
      }
    }
  }
  if (!entry || !entryState) throw new Error('That sign-in expired — start the connection again')
  pending.delete(entryState)
  return exchangeAndSave(userId, code, entry.verifier)
}

/** Trade a PKCE authorization code for tokens and store the account. Shared by
 *  the browser flow and the device flow — only the way the code is obtained
 *  differs between them. */
async function exchangeAndSave(
  userId: string,
  code: string,
  verifier: string,
  redirectUri: string = REDIRECT_URI,
): Promise<void> {
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: CLIENT_ID,
    code_verifier: verifier,
  })
  if (!tokens.access_token || !tokens.refresh_token) throw new Error('OpenAI did not return a usable token pair')
  const claims = readIdToken(tokens.id_token)
  const auth = claims['https://api.openai.com/auth'] ?? {}
  if (!auth.chatgpt_account_id) {
    throw new Error('That OpenAI account has no ChatGPT subscription attached — connect an API key instead')
  }
  await save({
    userId,
    kind: 'chatgpt',
    accountId: auth.chatgpt_account_id,
    ...(claims.email ? { email: claims.email } : {}),
    ...(auth.chatgpt_plan_type ? { plan: auth.chatgpt_plan_type } : {}),
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
  })
}

/* ---------------------------------------------------------------- */
/* Device code: the flow that works when Doop is hosted elsewhere   */
/* ---------------------------------------------------------------- */

/**
 * OAuth device authorization, the same one `codex login --device-auth` uses.
 * No redirect URI is involved, so it works identically whether Doop runs on
 * the user's machine or on a server: we get a short code, they type it at
 * auth.openai.com, and this process polls until they approve.
 *
 * Requires "device code authorization" to be on in the user's ChatGPT
 * security settings (workspace members need an admin to allow it) — the one
 * bit of setup the loopback flow avoids, which is why that stays the default
 * when Doop and the browser share a machine.
 */

export const DEVICE_VERIFICATION_URL = env.CHATGPT_DEVICE_URL ?? `${ISSUER}/codex/device`
/* the device endpoints sit under /api/accounts, and the code they hand back was
   minted against this redirect — not the loopback one the browser flow uses */
const DEVICE_API = '/api/accounts'
const DEVICE_REDIRECT_URI = `${ISSUER}/deviceauth/callback`
const DEVICE_TTL_MS = 15 * 60_000

export interface DeviceFlow {
  userCode: string
  verificationUrl: string
  /** 'pending' until the user approves; then 'connected', or 'error' */
  status: 'pending' | 'connected' | 'error'
  error?: string
}

interface DeviceState extends DeviceFlow {
  at: number
  cancelled?: boolean
}

const deviceFlows = new Map<string, DeviceState>()

function sweepDeviceFlows() {
  const cutoff = Date.now() - DEVICE_TTL_MS
  for (const [userId, flow] of deviceFlows) if (flow.at < cutoff) deviceFlows.delete(userId)
}

async function deviceRequest(path: string, body: Record<string, string>): Promise<Response> {
  return fetch(new URL(`${DEVICE_API}${path}`, ISSUER), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': AUTH_USER_AGENT },
    body: JSON.stringify(body),
  })
}

/** Ask OpenAI for a one-time code and start polling for approval. */
export async function beginDeviceAuth(userId: string): Promise<DeviceFlow> {
  sweepDeviceFlows()
  cancelDeviceAuth(userId)
  const res = await deviceRequest('/deviceauth/usercode', { client_id: CLIENT_ID })
  const text = await res.text()
  if (!res.ok) {
    /* auth.openai.com answers a blocked request with a Cloudflare interstitial;
       saying "enable the setting" there would send people to the wrong place */
    if (text.includes('Just a moment') || text.includes('challenges.cloudflare.com')) {
      throw new Error('OpenAI blocked this server from starting a device sign-in. Use the browser sign-in instead.')
    }
    throw new Error(
      res.status === 403 || res.status === 401
        ? 'OpenAI refused to issue a device code. Turn on "device code authorization" in ChatGPT → Settings → Security (workspace members need an admin to allow it), then try again.'
        : `OpenAI could not start a device sign-in (${res.status}). ${describe(text) || ''}`.trim(),
    )
  }
  let parsed: { device_auth_id?: string; user_code?: string; usercode?: string; interval?: number }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('OpenAI returned an unreadable device-code response')
  }
  const deviceAuthId = parsed.device_auth_id
  const userCode = parsed.user_code || parsed.usercode
  if (!deviceAuthId || !userCode) throw new Error('OpenAI did not return a device code')

  const flow: DeviceState = {
    userCode,
    verificationUrl: DEVICE_VERIFICATION_URL,
    status: 'pending',
    at: Date.now(),
  }
  deviceFlows.set(userId, flow)
  /* the poller is handed the flow object it owns, so a restart's poller can
     never write its outcome into the replacement flow */
  void pollDeviceAuth(userId, flow, deviceAuthId, userCode, Math.max(1, Number(parsed.interval) || 5) * 1000)
  return { userCode: flow.userCode, verificationUrl: flow.verificationUrl, status: 'pending' }
}

async function pollDeviceAuth(
  userId: string,
  own: DeviceState,
  deviceAuthId: string,
  userCode: string,
  intervalMs: number,
) {
  const deadline = Date.now() + DEVICE_TTL_MS
  /* this poller only ever owns the flow it was started for — if the user
     restarted, `own` is no longer the live entry and its result is stale */
  const live = () => (!own.cancelled && deviceFlows.get(userId) === own ? own : null)
  const fail = (message: string) => {
    const flow = live()
    if (flow) Object.assign(flow, { status: 'error', error: message })
  }
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    if (!live()) return
    let res: Response
    try {
      res = await deviceRequest('/deviceauth/token', { device_auth_id: deviceAuthId, user_code: userCode })
    } catch {
      continue // transient network trouble: keep waiting rather than giving up
    }
    /* not approved yet — OpenAI answers 403/404 until the user types the code */
    if (res.status === 403 || res.status === 404) continue
    if (!res.ok) {
      fail(`OpenAI rejected the device sign-in (${res.status})`)
      return
    }
    let granted: { authorization_code?: string; code_verifier?: string }
    try {
      granted = (await res.json()) as typeof granted
    } catch {
      fail('OpenAI returned an unreadable approval')
      return
    }
    if (!granted.authorization_code || !granted.code_verifier) {
      fail('OpenAI approved the sign-in but returned no authorization code')
      return
    }
    try {
      /* the device flow hands back a normal PKCE pair; the exchange and the
         account write are exactly the browser flow's */
      await exchangeAndSave(userId, granted.authorization_code, granted.code_verifier, DEVICE_REDIRECT_URI)
      const done = live()
      if (done) done.status = 'connected'
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Could not finish connecting that account')
    }
    return
  }
  fail('That code expired before it was approved — start again.')
}

/** Where a device sign-in has got to; the browser polls this. */
export function deviceAuthStatus(userId: string): DeviceFlow | null {
  sweepDeviceFlows()
  const flow = deviceFlows.get(userId)
  if (!flow) return null
  return {
    userCode: flow.userCode,
    verificationUrl: flow.verificationUrl,
    status: flow.status,
    ...(flow.error ? { error: flow.error } : {}),
  }
}

export function cancelDeviceAuth(userId: string) {
  const flow = deviceFlows.get(userId)
  if (flow) flow.cancelled = true
  deviceFlows.delete(userId)
}

/* ---------------------------------------------------------------- */
/* Loopback catcher: same-machine flows need no copying             */
/* ---------------------------------------------------------------- */

const CALLBACK_PORT = env.CHATGPT_OAUTH_CALLBACK_PORT
const CATCHER_TTL_MS = PENDING_TTL_MS

let catcher: http.Server | null = null
let catcherTimer: NodeJS.Timeout | null = null

/* the message can carry text OpenAI chose, so it is escaped, not trusted */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="margin:0;display:grid;place-items:center;height:100vh;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#faf9f7;color:#121217"><div style="max-width:26rem;padding:2rem;text-align:center"><h1 style="font-size:1.35rem;margin:0 0 .5rem">${escapeHtml(title)}</h1><p style="margin:0;color:#5b5b63">${escapeHtml(body)}</p></div>`
}

function stopCatcher() {
  if (catcherTimer) clearTimeout(catcherTimer)
  catcherTimer = null
  catcher?.close()
  catcher = null
}

/** Which user a pending state belongs to. */
function userIdForState(state: string): string | undefined {
  for (const [candidate, value] of pending) if (equalState(candidate, state)) return value.userId
  return undefined
}

/**
 * Listen on the loopback callback port for the duration of one connect flow,
 * so the browser's redirect completes the exchange by itself.
 *
 * Only ever bound to 127.0.0.1: the port is meaningful exactly when the
 * browser is on this machine, and binding it publicly would be an unauthenticated
 * endpoint that hands tokens to whoever reaches it first. Returns false when
 * the port is taken (a Codex login in flight, say) — the caller then falls back
 * to the paste flow rather than fighting over it.
 */
export function startCallbackCatcher(): Promise<boolean> {
  if (catcher) return Promise.resolve(true)
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${CALLBACK_PORT}`)
      const state = url.searchParams.get('state')
      const finish = (status: number, title: string, body: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(page(title, body))
      }
      if (!state || !url.searchParams.get('code')) {
        const error = url.searchParams.get('error')
        return finish(
          400,
          error ? 'Connection refused' : 'Nothing to do here',
          error
            ? `OpenAI reported: ${url.searchParams.get('error_description') || error}. You can close this tab and try again in Diazo.`
            : 'This page only handles the ChatGPT sign-in redirect.',
        )
      }
      const userId = userIdForState(state)
      if (!userId) return finish(400, 'That sign-in expired', 'Start the connection again from Diazo.')
      completeChatgptAuth(userId, url.toString()).then(
        () => {
          finish(200, 'ChatGPT connected', 'You can close this tab — Diazo already knows. Back to designing.')
          /* one flow per listener: the code is spent and the port goes back */
          stopCatcher()
        },
        (err: unknown) => {
          finish(400, "That didn't work", err instanceof Error ? err.message : 'Try connecting again from Diazo.')
        },
      )
    })
    server.on('error', () => resolve(false))
    server.listen(CALLBACK_PORT, '127.0.0.1', () => {
      catcher = server
      catcherTimer = setTimeout(stopCatcher, CATCHER_TTL_MS)
      catcherTimer.unref?.()
      resolve(true)
    })
  })
}

/* what a plausible key looks like, per provider — a shape check only, never a
   live call; the first run surfaces a bad key as ModelAuthError anyway */
const KEY_SHAPES: Partial<Record<BuiltinAccountKind, { test(key: string): boolean; hint: string }>> = {
  'openai-key': {
    test: (key) => key.startsWith('sk-'),
    hint: 'That does not look like an OpenAI API key (they start with "sk-")',
  },
  'anthropic-key': {
    test: (key) => key.startsWith('sk-ant-') && !/\s/.test(key),
    hint: 'That does not look like an Anthropic API key (they start with "sk-ant-")',
  },
  'openrouter-key': {
    test: (key) => key.startsWith('sk-or-') && !/\s/.test(key),
    hint: 'That does not look like an OpenRouter API key (they start with "sk-or-")',
  },
  'gemini-key': {
    /* Google issues "AIza…" keys today, but the prefix is not contractual —
       accept any single long token rather than rejecting a future format */
    test: (key) => key.length >= 30 && !/\s/.test(key),
    hint: 'That does not look like a Gemini API key (a long single token, usually starting with "AIza")',
  },
  'deepseek-key': {
    test: (key) => key.startsWith('sk-') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a DeepSeek API key (they start with "sk-")',
  },
  'kimi-key': {
    test: (key) => key.startsWith('sk-') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi API key (they start with "sk-")',
  },
  'kimi-code': {
    /* the Kimi Code console's format is not documented: one long token */
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi Code key (copy it from the Kimi Code console)',
  },
  'elevenlabs-key': {
    test: (key) => key.startsWith('sk_') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like an ElevenLabs key (they start with "sk_")',
  },
}

/**
 * A connection made for the first time starts on a model its provider lists:
 * the newest of the line its default names, so that a default written here years
 * ago ("GPT-5.6 Terra") only says which line it is ("GPT-6.1 Terra" today). The
 * default itself stands when the list cannot be read.
 */
async function listedModel(account: ModelAccount): Promise<string | undefined> {
  const usual = accountModelFor(account)
  const { models, live } = await modelCatalogFor(account, [])
  if (!live || !usual) return
  const first = newestOfLines(models).get(modelLine(modelNameForId(usual)).line) ?? models[0]
  return first && first.id !== usual ? first.id : undefined
}

async function connectKey(userId: string, kind: BuiltinAccountKind, apiKey: string): Promise<void> {
  const key = apiKey.trim()
  const shape = KEY_SHAPES[kind]
  if (!shape) throw new Error(`${kind} accounts do not connect with an API key`)
  if (!shape.test(key)) throw new Error(shape.hint)
  const previous = await getAccount(userId, kind)
  await save({
    userId,
    kind,
    apiKey: key,
    /* a rotation keeps the chosen model and effort */
    ...(previous ? { model: previous.model, effort: previous.effort } : {}),
  })
}

export function connectApiKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'openai-key', apiKey)
}

export function connectAnthropicKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'anthropic-key', apiKey)
}

export function connectOpenRouterKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'openrouter-key', apiKey)
}

export function connectGeminiKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'gemini-key', apiKey)
}

export function connectDeepSeekKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'deepseek-key', apiKey)
}

export function connectKimiKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'kimi-key', apiKey)
}

export function connectKimiCodeKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'kimi-code', apiKey)
}

/* the Voice connection (proposal 18.6): Scribe + voice-over only — it is
   never an agent runner, so the roster policies above never list it */
export function connectElevenLabsKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'elevenlabs-key', apiKey)
}

/* ---------------------------------------------------------------- */
/* custom providers                                                 */
/* ---------------------------------------------------------------- */

/** What a custom provider's key or headers become on an edit: a new value,
 *  or (undefined) the stored one kept. */
export interface CustomProviderSecrets {
  apiKey?: string
  headers?: Record<string, string>
}

function newCustomKind(): CustomProviderKind {
  return `${CUSTOM_PROVIDER_PREFIX}${randomBytes(9).toString('hex')}`
}

/** Connect a custom provider beside everything else; its kind is minted
 *  here, never taken from the request. */
export async function connectCustomProvider(
  userId: string,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<CustomProviderKind> {
  const kind = newCustomKind()
  const provider = {
    kind,
    apiKey: secrets.apiKey || null,
    custom: config,
    customHeaders: secrets.headers && Object.keys(secrets.headers).length ? JSON.stringify(secrets.headers) : null,
    model: config.models[0]?.id ?? null,
  }
  if (rustOwnsSettings()) {
    const written = await writeModelAccountInRust(userId, { op: 'createCustom', data: provider })
    if (!written) throw new Error(`You can connect at most ${MAX_CUSTOM_PROVIDERS} custom providers`)
    return kind
  }
  const now = Date.now()
  /* count and insert under a per-person lock, so two adds racing at nine
     cannot both see room for a tenth */
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`custom-providers:${userId}`}))`)
    const existing = await tx
      .select({ kind: modelAccounts.kind })
      .from(modelAccounts)
      .where(and(eq(modelAccounts.userId, userId), like(modelAccounts.kind, `${CUSTOM_PROVIDER_PREFIX}%`)))
    if (existing.length >= MAX_CUSTOM_PROVIDERS) {
      throw new Error(`You can connect at most ${MAX_CUSTOM_PROVIDERS} custom providers`)
    }
    await tx.insert(modelAccounts).values({
      userId,
      ...provider,
      enabled: true,
      connectedAt: now,
      updatedAt: now,
    })
  })
  await undoIfAccountGone(userId, () => disconnect(userId, kind))
  return kind
}

/** Change a custom provider's description, and its key or headers where
 *  new ones are given. Its on/off state, default mark and picked model stay
 *  (a model no longer listed runs on the first one listed). */
export async function updateCustomProvider(
  userId: string,
  kind: CustomProviderKind,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<void> {
  const patch = {
    custom: config,
    ...(secrets.apiKey !== undefined ? { apiKey: secrets.apiKey || null } : {}),
    ...(secrets.headers !== undefined
      ? { customHeaders: Object.keys(secrets.headers).length ? JSON.stringify(secrets.headers) : null }
      : {}),
  }
  if (rustOwnsSettings()) {
    const written = await writeModelAccountInRust(userId, { op: 'editCustom', data: { kind, ...patch } })
    if (!written) throw new Error('that provider is not connected')
    return
  }
  const written = await db
    .update(modelAccounts)
    .set({
      ...patch,
      updatedAt: Date.now(),
    })
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
    .returning({ userId: modelAccounts.userId })
  if (!written.length) throw new Error('that provider is not connected')
}

/* refreshes are per-user serialized: two runs starting together must not both
   spend the single-use refresh token */
const refreshing = new Map<string, Promise<RefreshedTokens>>()
const REFRESH_MARGIN_MS = 120_000

/** A ChatGPT account with a live access token, refreshing it if it is close
 *  to expiry. Throws when the connection has gone stale for good — the caller
 *  surfaces that as "reconnect your ChatGPT account". */
export async function withFreshToken(account: ModelAccount, refreshOnWeb?: () => Promise<void>): Promise<ModelAccount> {
  if (account.kind !== 'chatgpt') return account
  if (!account.refreshToken) throw new Error('ChatGPT connection is missing its refresh token — reconnect it')
  if ((account.expiresAt ?? 0) - REFRESH_MARGIN_MS > Date.now() && account.accessToken) return account
  if (refreshOnWeb) {
    await refreshOnWeb()
    const live = await getAccount(account.userId, 'chatgpt')
    if (!live?.accessToken || !live.enabled) throw new Error('the connected account changed — reconnect it')
    return {
      ...account,
      accessToken: live.accessToken,
      refreshToken: live.refreshToken,
      expiresAt: live.expiresAt,
      accountId: live.accountId,
      plan: live.plan,
    }
  }
  /* callers racing one refresh share only the new credentials: each keeps its
     own model and effort, since two tasks may run different picks */
  return { ...account, ...(await refreshedTokens(account)) }
}

/** One refresh per user at a time; its credentials, nothing else. */
function refreshedTokens(account: ModelAccount): Promise<RefreshedTokens> {
  const inFlight = refreshing.get(account.userId)
  if (inFlight) return inFlight
  const { userId } = account
  const refresh =
    (env.DOOP_AGENT_RUNNER === 'separate' && env.DATABASE_URL) || rustOwnsSettings()
      ? refreshLocked(userId)
      : spendRefreshToken(userId, account.refreshToken!)
  const task = refresh.finally(() => refreshing.delete(userId))
  refreshing.set(userId, task)
  return task
}

/** How long a refresh may keep an account's row locked. */
const LOCKED_REFRESH_MS = 30_000

/** The same with a worker beside this process: the account's row is locked for
 *  the time of the refresh, and whoever comes second finds it done. */
export async function refreshLocked(userId: string): Promise<RefreshedTokens> {
  // With Rust in front, only this web process renews tokens, including for workers.
  // The promise in refreshing serializes them without holding a database connection over HTTP.
  if (rustOwnsSettings()) {
    if (rustAway()) throw new ModelAccountsUnavailable()
    const account = await getAccount(userId, 'chatgpt')
    if (!account?.refreshToken) throw new Error('ChatGPT connection is missing its refresh token — reconnect it')
    if (account.accessToken && account.expiresAt && account.expiresAt - REFRESH_MARGIN_MS > Date.now()) {
      return {
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiresAt: account.expiresAt,
        accountId: account.accountId,
        plan: account.plan,
      }
    }
    return spendRefreshToken(userId, account.refreshToken, { signal: AbortSignal.timeout(LOCKED_REFRESH_MS) })
  }
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(modelAccounts)
      .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, 'chatgpt')))
      .for('update')
    if (!row?.refreshToken) throw new Error('ChatGPT connection is missing its refresh token — reconnect it')
    const { accessToken, refreshToken, expiresAt } = row
    if (accessToken && expiresAt && expiresAt - REFRESH_MARGIN_MS > Date.now())
      return {
        accessToken,
        refreshToken,
        expiresAt,
        ...(row.accountId ? { accountId: row.accountId } : {}),
        ...(row.plan ? { plan: row.plan } : {}),
      }
    return spendRefreshToken(userId, refreshToken, { on: tx, signal: AbortSignal.timeout(LOCKED_REFRESH_MS) })
  })
}

async function spendRefreshToken(
  userId: string,
  refreshToken: string,
  { on = db, signal }: { on?: Pick<typeof db, 'update'>; signal?: AbortSignal } = {},
): Promise<RefreshedTokens> {
  const tokens = await tokenRequest(
    {
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: refreshToken,
      scope: 'openid profile email',
    },
    signal,
  )
  if (!tokens.access_token) throw new Error('OpenAI did not return a refreshed access token')
  const claims = readIdToken(tokens.id_token)
  const auth = claims['https://api.openai.com/auth'] ?? {}
  const fresh: RefreshedTokens = {
    accessToken: tokens.access_token,
    /* rotation is optional — keep the current token when none comes back */
    refreshToken: tokens.refresh_token || refreshToken,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    ...(auth.chatgpt_account_id ? { accountId: auth.chatgpt_account_id } : {}),
    ...(auth.chatgpt_plan_type ? { plan: auth.chatgpt_plan_type } : {}),
  }
  await saveRefreshedTokens(userId, fresh, refreshToken, on)
  return fresh
}
