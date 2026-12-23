import { afterEach, describe, expect, it, vi } from 'vitest'
import { modelCatalogFor } from '../server/modelCatalog.ts'
import type { ModelAccount } from '../server/modelAccounts.ts'

/**
 * A ChatGPT subscription's model menu comes from the Codex backend's own
 * catalog, asked with the account's token as the Codex CLI would ask, so the
 * tiers a plan unlocks (and gains, issue #209) are offered without a code
 * change. A ChatGPT account cannot be connected over HTTP in a test (OAuth),
 * so this drives the catalog module directly with a stubbed fetch.
 */

const account: ModelAccount = {
  userId: 'u1',
  kind: 'chatgpt',
  enabled: true,
  accountId: 'acct_1',
  accessToken: 'tok-live',
  refreshToken: 'ref',
  expiresAt: Date.now() + 3_600_000,
  connectedAt: 1,
}

const CATALOG = {
  models: [
    { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6 Terra', visibility: 'list', input_modalities: ['text', 'image'] },
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1 Sol',
      description: 'Newest flagship',
      visibility: 'list',
      input_modalities: ['text', 'image'],
    },
    { slug: 'gpt-6-astra', display_name: 'GPT-6 Astra', visibility: 'list', input_modalities: ['text', 'image'] },
    /* hidden from the CLI's picker: out */
    { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'hidden', input_modalities: ['text', 'image'] },
    /* no screenshots: out */
    { slug: 'gpt-6-ink', display_name: 'GPT-6 Ink', visibility: 'list', input_modalities: ['text'] },
    /* not a reasoning family, or not a chat model: out */
    { slug: 'gpt-4.1', display_name: 'GPT-4.1', visibility: 'list', input_modalities: ['text', 'image'] },
    { slug: 'gpt-6-realtime', display_name: 'Realtime', visibility: 'list', input_modalities: ['text', 'image'] },
  ],
}

describe('ChatGPT model catalog', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('asks the Codex backend as the CLI would and offers what the plan unlocks, in its order', async () => {
    let seen: { url?: string; headers?: Record<string, string> } = {}
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      seen = { url: String(url), headers: init.headers as Record<string, string> }
      return new Response(JSON.stringify(CATALOG), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const catalog = await modelCatalogFor(account, [])
    expect(catalog.live).toBe(true)
    expect(catalog.models).toEqual([
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', blurb: '', vision: true },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', blurb: 'Newest flagship', vision: true },
      { id: 'gpt-6-astra', name: 'GPT-6 Astra', blurb: '', vision: true },
    ])
    expect(seen.url).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.163.0')
    expect(seen.headers).toMatchObject({
      Authorization: 'Bearer tok-live',
      originator: 'codex_cli_rs',
      'chatgpt-account-id': 'acct_1',
    })
    expect(seen.headers?.['User-Agent']).toBeTruthy()
    expect(JSON.stringify(catalog)).not.toContain('tok-live')
  })

  it('offers nothing when the catalog lists nothing the agent can run, and says so', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        models: [
          /* a plan with no eligible tier, and a response shape that lost its modalities */
          { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'hidden', input_modalities: ['text', 'image'] },
          { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
        ],
      }),
    )
    expect(await modelCatalogFor({ ...account, userId: 'u2' }, [])).toEqual({
      models: [],
      live: false,
      error: 'ChatGPT lists no model the agent can run on this account.',
    })
  })

  it('keeps the last list while the backend does not answer, and drops it with the credential', async () => {
    const eve = { ...account, userId: 'u3' }
    const answer = (body: unknown, status = 200) =>
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status }))
    answer({ detail: 'unsupported client' }, 400)
    expect(await modelCatalogFor(eve, [])).toMatchObject({
      models: [],
      live: false,
      error: 'ChatGPT did not answer, so its models are missing. Open this menu again in a moment.',
    })
    answer(CATALOG)
    const { models } = await modelCatalogFor(eve, [])
    expect(models).toHaveLength(3)
    answer({ detail: 'unsupported client' }, 400)
    expect(await modelCatalogFor(eve, [])).toEqual({
      models,
      live: false,
      error: 'ChatGPT did not answer. These are the models it listed last.',
    })
    /* another person's list is their own */
    expect((await modelCatalogFor({ ...account, userId: 'u4' }, [])).models).toEqual([])

    answer({}, 401)
    const refused = await modelCatalogFor(eve, [])
    expect(refused).toMatchObject({
      models: [],
      live: false,
      error: expect.stringMatching(/rejected the connected key/i),
    })
    answer({}, 500)
    expect((await modelCatalogFor(eve, [])).models).toEqual([])

    const tokenless = await modelCatalogFor({ ...eve, accessToken: undefined }, [])
    expect(tokenless).toMatchObject({ models: [], live: false })
  })
})
