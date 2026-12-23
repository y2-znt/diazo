import type { Page } from 'puppeteer-core'
import { openBrowser, serveBuilt, type BuiltServer, type TestBrowser } from './browser.ts'
import { Client, freePort, startServer, type Server } from './harness.ts'
import { RUN_ENV } from './runRig.ts'
import { StubModel } from './stubModel.ts'

/**
 * The real editor in a browser, over the real server and a stub model
 * (./stubModel.ts): what the tests of a whole gesture share. Everybody has a
 * browser context of their own, so two people can be on one canvas at once.
 */
export class EditorRig {
  private readonly people: EditorPerson[] = []

  private constructor(
    readonly stub: StubModel,
    private readonly web: BuiltServer,
    private readonly server: Server,
  ) {}

  static async start(): Promise<EditorRig> {
    const port = await freePort()
    const stub = await StubModel.start()
    const web = await serveBuilt({
      '/api': { target: `http://localhost:${port}` },
      '/ws': { target: `ws://localhost:${port}`, ws: true },
      '/i': { target: `http://localhost:${port}` },
    })
    const server = await startServer({ ...RUN_ENV, PORT: String(port), BETTER_AUTH_URL: web.origin })
    return new EditorRig(stub, web, server)
  }

  /** Somebody who has a link and no account. */
  async guest(): Promise<EditorPerson> {
    const person = new EditorPerson(new Client(this.server), await openBrowser(), this.web.origin)
    this.people.push(person)
    return person
  }

  async signUp(email: string, name: string): Promise<EditorPerson> {
    const person = await this.guest()
    await person.client.signUp(email, name)
    await person.signIn(email)
    return person
  }

  /** Close what the test opened: its requests stop with its pages. */
  async closePages(): Promise<void> {
    await Promise.all(this.people.map((person) => person.closePages()))
  }

  async stop(): Promise<void> {
    await Promise.all(this.people.map((person) => person.close()))
    await this.web.close()
    this.server.stop()
    await this.stub.stop()
  }
}

/** Somebody at the canvas, their session over HTTP and in the browser. */
export class EditorPerson {
  private pages: Page[] = []

  constructor(
    readonly client: Client,
    private readonly browser: TestBrowser,
    private readonly origin: string,
  ) {}

  async signIn(email: string): Promise<void> {
    const page = await this.page()
    await page.goto(this.origin)
    const status = await page.evaluate(async (address) => {
      const res = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: address, password: 'password12345' }),
      })
      return res.status
    }, email)
    if (status !== 200) throw new Error(`could not sign ${email} in: ${status}`)
    await this.closePages()
  }

  /** The canvas in a page of its own, ready for the keyboard: the bar is there
   *  before the canvas, whose name is an ellipsis until it is in. */
  async open(canvasId: string, viewport = { width: 1400, height: 900 }): Promise<Page> {
    const page = await this.page()
    await page.setViewport(viewport)
    await page.goto(`${this.origin}/c/${canvasId}`)
    await page.waitForSelector('[data-editor-bar]')
    await page.waitForFunction(() => {
      const name = document.querySelector('[data-top-island="left"]')?.textContent
      return !!name && !name.includes('…')
    })
    return page
  }

  async closePages(): Promise<void> {
    const pages = this.pages
    this.pages = []
    await Promise.all(pages.map((page) => page.close()))
  }

  close(): Promise<void> {
    return this.browser.close()
  }

  private async page(): Promise<Page> {
    const page = await this.browser.newPage()
    this.pages.push(page)
    return page
  }
}
