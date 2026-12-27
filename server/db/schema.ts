import { sql } from 'drizzle-orm'
import {
  pgTable,
  text,
  doublePrecision,
  bigint,
  boolean,
  integer,
  real,
  index,
  uniqueIndex,
  primaryKey,
  jsonb,
  customType,
} from 'drizzle-orm/pg-core'
import { open, seal } from '../secretBox.ts'
import type { AskContext, AskDesign } from '../../shared/askContext.ts'
import type { RunProgress } from '../../shared/runs.ts'
import type { CanvasGuide, CanvasPageInfo, ChatPlan, FrameApproval } from '../../shared/types.ts'
import type { FrameLint } from '../../shared/slopRules.ts'
import type { FrameChecks } from '../../shared/frameChecks.ts'
import type { FrameStatus } from '../../shared/frameStatuses.ts'
import type { MarkInk, MarkRef, MarkTarget } from '../../shared/reviewInk.ts'
import type { BuiltDelivery } from '../../shared/built.ts'
import type {
  ItemBox,
  ItemLocator,
  ItemMode,
  ItemStatus,
  ItemSuggestion,
  LibraryIndexState,
  LibraryTaxonomy,
  LibraryVisibility,
  RuleFinding,
} from '../../shared/library.ts'
import type { CurationJob } from '../../shared/libraryCuration.ts'
import type { AutomationRunState, AutomationTrigger, Schedule, Step } from '../../shared/automations.ts'
import type {
  ComponentCode,
  ComponentDef,
  ComponentProp,
  ComponentSlot,
  ComponentSnapshot,
} from '../../shared/components.ts'
import type {
  BlenderEngine,
  Composition,
  Direction,
  MotionTrack,
  RenderFormat,
  RenderStatus,
  RenderTarget,
} from '../../shared/motion.ts'
import type { DevTaskBrief, DevTaskDrift, DevTaskState } from '../../shared/devTasks.ts'
import type { GenerationRecipe, Transcript } from '../../shared/motionMedia.ts'
import type { CustomModel, SpeechInstall, SpeechJob, SpeechPreferences, Voice } from '../../shared/speech.ts'

/** A credential kept on a user's behalf: sealed on write and opened on read
 *  (server/secretBox.ts), so call sites see plaintext and the row does not.
 *  Never filter on one: every write seals with a fresh IV, so equal secrets
 *  store as different strings. */
const sealedText = customType<{ data: string; driverData: string }>({
  dataType: () => 'text',
  toDriver: (value) => seal(value),
  fromDriver: (value) => open(value),
})

/** ActivityKit tokens are delivery secrets: never return them through read APIs. */
export const liveActivities = pgTable('live_activities', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  canvasId: text('canvas_id').notNull(),
  token: text('token').notNull().unique(),
  environment: text('environment').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  lastPayload: text('last_payload'),
  lastTimestamp: bigint('last_timestamp', { mode: 'number' }).notNull().default(0),
})

/** Push-to-start tokens (iOS 17.2+): one per device and server origin, so the
 *  server can start a Live Activity for an agent task on any canvas the user
 *  belongs to, app open or not. Delivery secrets like the update tokens above. */
export const liveActivityStarters = pgTable('live_activity_starters', {
  token: text('token').primaryKey(),
  userId: text('user_id').notNull(),
  environment: text('environment').notNull(),
  /** the server origin string the app uses, echoed into the activity's attributes */
  origin: text('origin').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/**
 * One Postgres-dialect schema for every environment: PGlite (embedded, file
 * in ./data) during development, a managed Postgres via DATABASE_URL in
 * production. Timestamps are epoch-ms bigints to match the in-memory types.
 * No FK constraints — memory is the source of truth and writes are async
 * fire-and-forget, so we don't want ordering between them to matter.
 */

export const canvases = pgTable('canvases', {
  pages: jsonb('pages').$type<CanvasPageInfo[]>(),
  /** ruler guides of every page; null = none */
  guides: jsonb('guides').$type<CanvasGuide[]>(),
  /** design token themes (light, dark, …) in display order; null = none */
  tokenThemes: jsonb('token_themes').$type<string[]>(),
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id'),
  /** 'edit' | 'none'; null = 'none' (private — link sharing is opt-in) */
  linkAccess: text('link_access'),
  /** set when the owner has listed this canvas in the community gallery;
   *  null = private to its collaborators. Publishing grants read-only
   *  previews and copies, never access to the canvas itself. */
  publishedAt: bigint('published_at', { mode: 'number' }),
  /** gallery blurb and category — meaningful only while published */
  description: text('description'),
  category: text('category'),
  /** how many times the gallery has copied this canvas — the "trending" signal */
  copyCount: integer('copy_count').notNull().default(0),
  /** the shared workspace this canvas lives in; null = the owner's personal
   *  space. Every workspace member can open a workspace canvas. */
  workspaceId: text('workspace_id'),
  /** the frame a person or agent picked as the canvas's preview on Home and in
   *  search ("Set as thumbnail"); null = none picked, the most recently edited
   *  frame stands in */
  thumbnailFrameId: text('thumbnail_frame_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A shared workspace: a team's home for canvases. Membership (below) grants
 *  access to every canvas inside it, so a workspace is the org-level unit
 *  the per-canvas invite model never had. Billing is per workspace, per
 *  seat (see shared/billing.ts): the Stripe columns are the mirror of the
 *  subscription, written by the webhook and the post-checkout sync — never
 *  by a UI request directly. Without Stripe configured (self-hosting) the
 *  status column is ignored and every workspace is active. */
export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id').notNull(),
  /** 'inactive' (never paid) | 'trialing' | 'active' | 'past_due' | 'canceled' */
  status: text('status').notNull().default('inactive'),
  /** 'team'; null until a plan was chosen */
  plan: text('plan'),
  /** 'month' | 'year' */
  interval: text('interval'),
  /** the paid seat count Stripe is billing for */
  seats: integer('seats').notNull().default(0),
  stripeCustomerId: text('stripe_customer_id'),
  stripeSubscriptionId: text('stripe_subscription_id'),
  /** epoch ms the current billing period ends (= the next renewal) */
  currentPeriodEnd: bigint('current_period_end', { mode: 'number' }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  /** Stripe's `created` of the last subscription event applied (epoch s) —
   *  an older event arriving late must not roll the mirror back */
  billingEventAt: bigint('billing_event_at', { mode: 'number' }),
  /** its frame statuses (shared/frameStatuses.ts); null uses the defaults */
  frameStatuses: jsonb('frame_statuses').$type<FrameStatus[]>(),
  /** an account purge this workspace refused to be cancelled for: the purge
   *  stays due until the subscription is gone (see workspacePurges) */
  purgeId: text('purge_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A deleted account whose Stripe cancellations are still due: the row goes
 *  once every subscription it names is cancelled, and a purge that cannot
 *  cancel leaves its workspaces here, next to the user, with `purge_id`. */
export const workspacePurges = pgTable('workspace_purges', {
  userId: text('user_id').primaryKey(),
  /** what to cancel: [{ id, name, stripeCustomerId, stripeSubscriptionId }] */
  subscriptions: jsonb('subscriptions').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** Who is in a workspace, and as what. The owner IS listed here (role
 *  'owner'), unlike canvas_members — every seat is a row, so the seat count
 *  billed to Stripe is a plain count of this table. */
export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: text('workspace_id').notNull(),
    userId: text('user_id').notNull(),
    /** 'owner' | 'admin' | 'member' */
    role: text('role').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index('workspace_members_user_idx').on(t.userId)],
)

/** An invitation to someone who has no doop account yet. Accepted
 *  automatically the moment an account with that email is created; a seat
 *  is only billed from then on. */
export const workspaceInvites = pgTable(
  'workspace_invites',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    email: text('email').notNull(),
    role: text('role').notNull(),
    invitedBy: text('invited_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    uniqueIndex('workspace_invites_workspace_email_idx').on(t.workspaceId, t.email),
    index('workspace_invites_email_idx').on(t.email),
  ],
)

/** Users invited to collaborate on a canvas (the owner is not listed).
 *  Access = owner ∪ members ∪ (everyone, when link_access = 'edit'). */
export const canvasMembers = pgTable(
  'canvas_members',
  {
    canvasId: text('canvas_id').notNull(),
    userId: text('user_id').notNull(),
    addedBy: text('added_by').notNull(),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.userId] })],
)

export const frames = pgTable(
  'frames',
  {
    pageId: text('page_id'),
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    x: doublePrecision('x').notNull(),
    y: doublePrecision('y').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    html: text('html').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
    /** product-made onboarding/example content; null = a real user frame */
    demo: boolean('demo'),
    /** hidden from the stage via the Layers panel; null = shown */
    hidden: boolean('hidden'),
    /** Figma-style lock; null = unlocked */
    locked: boolean('locked'),
    /** stacking order on the page (shared/frameStack.ts); null = by created_at */
    z: doublePrecision('z'),
    /** degrees clockwise about the centre (shared/frameRotation.ts); null = 0 */
    rotation: doublePrecision('rotation'),
    approval: jsonb('approval').$type<FrameApproval>(),
    /** latest anti-slop lint (shared/slopRules.ts); null = never linted */
    lint: jsonb('lint').$type<FrameLint>(),
    /** latest responsive + accessibility checks (shared/frameChecks.ts); null = never checked */
    checks: jsonb('checks').$type<FrameChecks>(),
  },
  (t) => [index('frames_canvas_idx').on(t.canvasId)],
)

/** Frame design history: the HTML (and size) a frame had before a burst of
 *  edits replaced it, so an agent's one-shot redesign or stream is never the
 *  only copy left. Append-only, pruned to the newest MAX_FRAME_VERSIONS per
 *  frame; `saved_by`/`saved_at` name who authored that state and when. Cold
 *  path: written on each burst boundary, read only by the history UI. */
export const frameVersions = pgTable(
  'frame_versions',
  {
    id: text('id').primaryKey(),
    frameId: text('frame_id').notNull(),
    canvasId: text('canvas_id').notNull(),
    html: text('html').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    savedAt: bigint('saved_at', { mode: 'number' }).notNull(),
    savedBy: text('saved_by').notNull(),
    /** 'user' | 'agent'; null when the author's kind was not known (a state
     *  authored before the server last booted) */
    savedByKind: text('saved_by_kind'),
    /** the resident run whose write filed (replaced) this state */
    runId: text('run_id'),
  },
  (t) => [
    index('frame_versions_frame_idx').on(t.frameId),
    index('frame_versions_canvas_idx').on(t.canvasId),
    index('frame_versions_run_idx').on(t.runId),
  ],
)

/** Design-sync keys: the write-only capability behind the /ingest endpoint.
 *  An app embeds the doop-sync snippet with a key's secret, and its live
 *  screens land on ONE canvas as frames — the secret grants no reads and no
 *  other writes, so shipping it in an internal app's bundle is safe. `id` is
 *  the public handle (stamped into synced frame HTML to match page → frame);
 *  the secret never appears in canvas content. Cold path: read per ingest
 *  request, no in-memory mirror. Revocation = row deletion. */
export const syncKeys = pgTable(
  'sync_keys',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    canvasId: text('canvas_id').notNull(),
    /** label shown in the share modal and used as the frames' actor name */
    name: text('name').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  },
  (t) => [index('sync_keys_canvas_idx').on(t.canvasId), index('sync_keys_secret_idx').on(t.secret)],
)

/** Link hotspots a synced page declares: where each same-app link sits in the
 *  snapshot and which page it leads to. Replaced wholesale on every capture
 *  of that page — the set mirrors the CURRENT design, it is not history. */
export const syncLinks = pgTable(
  'sync_links',
  {
    keyId: text('key_id').notNull(),
    page: text('page').notNull(),
    toPage: text('to_page').notNull(),
    x: doublePrecision('x').notNull(),
    y: doublePrecision('y').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    label: text('label'),
  },
  (t) => [index('sync_links_page_idx').on(t.keyId, t.page)],
)

/** Navigations users actually made in the synced app, accumulated per route
 *  pair — the traffic weights on top of the declared link map. */
export const syncEdges = pgTable(
  'sync_edges',
  {
    keyId: text('key_id').notNull(),
    fromPage: text('from_page').notNull(),
    toPage: text('to_page').notNull(),
    count: integer('count').notNull().default(0),
    lastAt: bigint('last_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.fromPage, t.toPage] })],
)

/** Agent keys: account-scoped bearer credentials for the /mcp endpoint — the
 *  headless counterpart to the MCP OAuth flow, for agents with no browser to
 *  approve in (Mastra, n8n, CI). A key acts as its owner: every MCP call it
 *  authenticates goes through the same canvas-access gate as an OAuth
 *  session. Unlike sync keys the secret is hashed at rest — it grants the
 *  account's full agent surface, not a single write-only drop box — and is
 *  shown once, at mint time. `start` keeps the first characters so the list
 *  UI can say which key is which. Revocation = row deletion, checked on
 *  every request. */
export const agentKeys = pgTable(
  'agent_keys',
  {
    id: text('id').primaryKey(),
    /** sha256 hex of the full secret; the secret itself is never stored */
    secretHash: text('secret_hash').notNull(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    start: text('start').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  },
  (t) => [index('agent_keys_user_idx').on(t.userId), uniqueIndex('agent_keys_hash_idx').on(t.secretHash)],
)

/** A GitHub repo connected to a canvas as an import source. Two credential
 *  modes: a GitHub App installation (`installationId` set, short-lived
 *  tokens minted per call — the preferred flow) or a fine-grained PAT
 *  (`token` set — the paste-a-token fallback). Either way credentials stay
 *  server-side; API responses carry connection metadata only. Revocation =
 *  row deletion (plus uninstalling the app / revoking the PAT on GitHub).
 *  Frames imported through a connection carry a marker meta in their HTML
 *  (see server/github.ts), same provenance pattern as design-sync frames —
 *  no frame column. */
export const githubConnections = pgTable(
  'github_connections',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /** "owner/name" */
    repo: text('repo').notNull(),
    branch: text('branch').notNull(),
    token: sealedText('token'),
    installationId: text('installation_id'),
    /** live deployment of this repo; enables the capture lane */
    deployUrl: text('deploy_url'),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastSyncedAt: bigint('last_synced_at', { mode: 'number' }),
  },
  (t) => [index('github_connections_canvas_idx').on(t.canvasId)],
)

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    agentName: text('agent_name').notNull(),
    owner: text('owner'),
    color: text('color').notNull(),
    status: text('status').notNull(),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    endedAt: bigint('ended_at', { mode: 'number' }),
    auto: boolean('auto').notNull().default(false),
    queuedBy: text('queued_by'),
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    /** comma-joined agent-role ids; null for status tasks and legacy cards */
    pipeline: text('pipeline'),
    stage: integer('stage'),
    /** comma-joined reference-frame ids uploaded with the prompt */
    attachments: text('attachments'),
    /** account id of the human who queued the card — picks the model credential */
    queuedByUserId: text('queued_by_user_id'),
    /** structured cards ('sketch', 'design-system'); null for prompt cards */
    kind: text('kind'),
    /** JSON payload of a structured card — what its runner needs, never a secret */
    payload: text('payload'),
    /** JSON CardScope: the frame/element the prompt was scoped to when queued */
    scope: text('scope'),
    /** JSON ChatPlanReference[]: the library references a plan card carries — set at queue time, never updated */
    references: text('references'),
    /** comma-joined ids of the frames edited while the task was open, most recent last */
    frameIds: text('frame_ids'),
    /** JSON RunnerPick: the connection and model the composer picked for a card */
    runner: text('runner'),
    /** 'outside' = left for an outside agent (shared/cardRoute.ts); null = anyone */
    route: text('route'),
    /** the one outside agent it is left for; null = any of them */
    routeAgent: text('route_agent'),
    /** the account whose free task a waiting card holds (server/allowance.ts) */
    heldTask: text('held_task'),
  },
  (t) => [index('tasks_canvas_idx').on(t.canvasId)],
)

export const feedback = pgTable(
  'feedback',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    canvasId: text('canvas_id').notNull(),
    agentName: text('agent_name').notNull(),
    targetAgent: text('target_agent'),
    fromName: text('from_name').notNull(),
    fromUserId: text('from_user_id'),
    text: text('text').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    deliveredAt: bigint('delivered_at', { mode: 'number' }),
    claimedBy: text('claimed_by'),
    completedAt: bigint('completed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    /** JSON RunnerPick of the task it answers, kept from when it was left */
    runner: text('runner'),
  },
  (t) => [index('feedback_canvas_idx').on(t.canvasId)],
)

export const comments = pgTable(
  'comments',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /* element comment: the frame + the element's data-doop-id + snippet;
       frame comment: the frame and a design point; canvas comment: no frame,
       a page and a world point instead. `selector` is the positional CSS path
       comments were anchored by before element ids: read once at boot to
       stamp the element and fill `element_id`, never written again. */
    frameId: text('frame_id'),
    elementId: text('element_id'),
    elementOrigin: jsonb('element_origin').$type<{ x: number; y: number }>(),
    selector: text('selector'),
    snippet: text('snippet').notNull(),
    pageId: text('page_id'),
    x: doublePrecision('x'),
    y: doublePrecision('y'),
    fromName: text('from_name').notNull(),
    fromUserId: text('from_user_id'),
    text: text('text').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    forAgent: boolean('for_agent').notNull().default(false),
    targetAgent: text('target_agent'),
    claimedBy: text('claimed_by'),
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    resolvedBy: text('resolved_by'),
    resolvedAt: bigint('resolved_at', { mode: 'number' }),
    parentId: text('parent_id'),
    /* a page comment may anchor to the page composition's clock: the scene
       time range the thread is about (seconds) */
    timeStart: doublePrecision('time_start'),
    timeEnd: doublePrecision('time_end'),
    /* Review Ink (shared/reviewInk.ts): a root comment with ink is a mark —
       its strokes, colour and bounds (world and frame px), what it is about
       and the review it belongs to */
    ink: jsonb('ink').$type<MarkInk>(),
    intent: text('intent'),
    targets: jsonb('targets').$type<MarkTarget[]>(),
    refs: jsonb('refs').$type<MarkRef[]>(),
    reviewId: text('review_id'),
  },
  (t) => [index('comments_canvas_idx').on(t.canvasId)],
)

/** Review Ink: a batch of marks one person drew on one page of a canvas.
 *  `draft` while they draw (agents never see it), `sent` once handed to
 *  agents, `done` when every mark is resolved. */
export const reviews = pgTable(
  'reviews',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    pageId: text('page_id').notNull(),
    status: text('status').notNull().default('draft'),
    authorName: text('author_name').notNull(),
    authorUserId: text('author_user_id'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    sentAt: bigint('sent_at', { mode: 'number' }),
    doneAt: bigint('done_at', { mode: 'number' }),
  },
  (t) => [index('reviews_canvas_idx').on(t.canvasId)],
)

/** Canvas chat: human messages and the resident agent's answers, including
 *  plan cards. A human message @mentioning the agent is a claimable ask
 *  (for_agent + the comment lifecycle fields); the plan jsonb carries a
 *  card's status through proposed → launched/canceled. */
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    threadId: text('thread_id'),
    fromName: text('from_name').notNull(),
    fromUserId: text('from_user_id'),
    agent: boolean('agent').notNull().default(false),
    text: text('text').notNull(),
    /** what the person pointed at with the line, by id and name (shared/askContext.ts) */
    context: jsonb('context').$type<AskContext>(),
    /** what an ask handed to the design run: set once it draws */
    design: jsonb('design').$type<AskDesign>(),
    plan: jsonb('plan').$type<ChatPlan>(),
    at: bigint('at', { mode: 'number' }).notNull(),
    forAgent: boolean('for_agent').notNull().default(false),
    targetAgent: text('target_agent'),
    claimedBy: text('claimed_by'),
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    answeredAt: bigint('answered_at', { mode: 'number' }),
    failedAt: bigint('failed_at', { mode: 'number' }),
    failureReason: text('failure_reason'),
    /** JSON RunnerPick — the model connection the ask was sent to */
    runner: text('runner'),
  },
  (t) => [index('chat_messages_canvas_idx').on(t.canvasId)],
)

/** Uploaded image assets: metadata only — bytes live in object storage (or
 *  ./data/assets in dev). canvas_id is a housekeeping hint, not ownership:
 *  liveness comes from asset_refs, so a URL copied to another canvas keeps
 *  its asset alive. */
export const assets = pgTable(
  'assets',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id'),
    ownerId: text('owner_id'),
    mime: text('mime').notNull(),
    ext: text('ext').notNull(),
    size: integer('size').notNull(),
    uploadedBy: text('uploaded_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    /** what the picture shows, written once by a small vision model
     *  (server/imageDescriptions.ts) so agents reading the canvas know;
     *  null until described, and for good after three failed attempts */
    description: text('description'),
    describedAt: bigint('described_at', { mode: 'number' }),
    /** the model label that wrote it */
    describedBy: text('described_by'),
    describeAttempts: integer('describe_attempts').notNull().default(0),
    /** Fixed before the first attempt; null payer means server credentials. */
    describePayerId: text('describe_payer_id'),
    describeProvider: text('describe_provider'),
  },
  (t) => [index('assets_canvas_idx').on(t.canvasId)],
)

/** Which frames reference which assets — a projection of frame HTML, synced
 *  on every durable frame write (recomputed from the frame's full HTML, so
 *  it cannot drift like a counter would) and rebuilt at boot. GC is then an
 *  indexed anti-join here instead of a scan over all HTML. */
export const assetRefs = pgTable(
  'asset_refs',
  {
    assetId: text('asset_id').notNull(),
    frameId: text('frame_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.assetId, t.frameId] }), index('asset_refs_frame_idx').on(t.frameId)],
)

/** Font libraries (shared/fonts.ts): one row per uploaded font file. A row
 *  with a workspace_id is that workspace's; one without is owner_id's own,
 *  used on their personal canvases. The bytes are an ordinary /a/ asset, so
 *  deleting a row leaves every frame that already loads it rendering. */
export const fonts = pgTable(
  'fonts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id'),
    ownerId: text('owner_id'),
    family: text('family').notNull(),
    /** a CSS font-weight: '400', or '100 900' for a variable font */
    weight: text('weight').notNull(),
    /** 'normal' | 'italic' */
    style: text('style').notNull(),
    /** the @font-face format(): 'woff2' | 'woff' | 'truetype' | 'opentype' */
    format: text('format').notNull(),
    assetId: text('asset_id').notNull(),
    ext: text('ext').notNull(),
    fileName: text('file_name').notNull(),
    size: integer('size').notNull(),
    uploadedBy: text('uploaded_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('fonts_workspace_idx').on(t.workspaceId), index('fonts_owner_idx').on(t.ownerId)],
)

/** Named design docs per canvas (brand rules, style recipes) — markdown
 *  written mostly for agents. Small and cold-path; hydrated with the canvas. */
export const guidelines = pgTable(
  'guidelines',
  {
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    markdown: text('markdown').notNull(),
    /* pretty display name; null = show the slug */
    title: text('title'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
    /* world position of the card on the canvas; null = auto-placed */
    x: doublePrecision('x'),
    y: doublePrecision('y'),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.name] })],
)

/** Canvas skills (shared/skills.ts): named know-how agents load on demand,
 *  by description or when an ask names one as `/name`. Small; hydrated with
 *  the canvas like guidelines. */
export const canvasSkills = pgTable(
  'canvas_skills',
  {
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    markdown: text('markdown').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.name] })],
)

/** Reusable designs. Keyed per canvas: a copied canvas keeps its ids, so the
 *  instance markers in its copied frames still point at the right rows. Mirrored
 *  in memory like guidelines. `history` holds recent revisions inline because
 *  merging a stale save needs them synchronously. */
export const components = pgTable(
  'components',
  {
    canvasId: text('canvas_id').notNull(),
    id: text('id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    template: text('template').notNull(),
    css: text('css').notNull(),
    rawCss: text('raw_css').notNull(),
    head: jsonb('head').$type<string[]>().notNull(),
    props: jsonb('props').$type<ComponentProp[]>().notNull(),
    slots: jsonb('slots').$type<ComponentSlot[]>().notNull(),
    rev: integer('rev').notNull(),
    mainFrameId: text('main_frame_id'),
    code: jsonb('code').$type<ComponentCode>(),
    source: jsonb('source').$type<NonNullable<ComponentDef['source']>>(),
    history: jsonb('history').$type<ComponentSnapshot[]>().notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.id] })],
)

/** Append-only history of guideline docs: one snapshot per save, an empty
 *  markdown marks a deletion. Capped per doc at write time; read on demand
 *  (cold path — no in-memory mirror). */
export const guidelineVersions = pgTable(
  'guideline_versions',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    name: text('name').notNull(),
    markdown: text('markdown').notNull(),
    savedAt: bigint('saved_at', { mode: 'number' }).notNull(),
    savedBy: text('saved_by').notNull(),
  },
  (t) => [index('guideline_versions_doc_idx').on(t.canvasId, t.name)],
)

/** Design tokens (shared/designTokens.ts): a canvas's named design values,
 *  each a CSS custom property frames use as `var(--name)`. Small and read on
 *  every frame write; hydrated with the canvas. */
export const designTokens = pgTable(
  'design_tokens',
  {
    canvasId: text('canvas_id').notNull(),
    /** the CSS custom property name, `--color-primary` */
    name: text('name').notNull(),
    /** one of TOKEN_TYPES */
    type: text('type').notNull(),
    value: text('value').notNull(),
    /** the value under each of the canvas's token themes that overrides `value` */
    themes: jsonb('themes').$type<Record<string, string>>(),
    description: text('description'),
    /** display order within the canvas */
    order: doublePrecision('order').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.name] })],
)

/** Frames pinned to Memory as style exemplars: the HTML is a snapshot taken
 *  at pin time, deliberately decoupled from the (mutable, deletable) frame. */
export const memoryReferences = pgTable(
  'memory_references',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    frameId: text('frame_id').notNull(),
    title: text('title').notNull(),
    html: text('html').notNull(),
    width: doublePrecision('width').notNull(),
    height: doublePrecision('height').notNull(),
    pinnedBy: text('pinned_by').notNull(),
    pinnedAt: bigint('pinned_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('memory_references_canvas_idx').on(t.canvasId)],
)

/** Resolved design decisions captured from addressed feedback/comments —
 *  the distiller's raw material. */
export const decisions = pgTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    text: text('text').notNull(),
    summary: text('summary'),
    source: text('source').notNull(),
    frameId: text('frame_id'),
    fromName: text('from_name').notNull(),
    agentName: text('agent_name'),
    at: bigint('at', { mode: 'number' }).notNull(),
    distilledAt: bigint('distilled_at', { mode: 'number' }),
  },
  (t) => [index('decisions_canvas_idx').on(t.canvasId)],
)

/** Rule edits the distiller proposed; humans accept (→ guide) or dismiss. */
export const memoryProposals = pgTable(
  'memory_proposals',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    guideName: text('guide_name').notNull(),
    guideTitle: text('guide_title'),
    rule: text('rule').notNull(),
    rationale: text('rationale').notNull(),
    /** comma-joined decision ids */
    basedOn: text('based_on').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    status: text('status').notNull(),
    resolvedBy: text('resolved_by'),
    resolvedAt: bigint('resolved_at', { mode: 'number' }),
  },
  (t) => [index('memory_proposals_canvas_idx').on(t.canvasId)],
)

export const activity = pgTable(
  'activity',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    actorName: text('actor_name').notNull(),
    actorKind: text('actor_kind').notNull(),
    actorColor: text('actor_color').notNull(),
    message: text('message').notNull(),
    frameId: text('frame_id'),
    at: bigint('at', { mode: 'number' }).notNull(),
    /** the resident run that did it */
    runId: text('run_id'),
  },
  (t) => [index('activity_canvas_idx').on(t.canvasId), index('activity_run_idx').on(t.runId)],
)

/* free-tier metering: how many resident-team tasks each user has initiated */
export const residentUsage = pgTable('resident_usage', {
  userId: text('user_id').primaryKey(),
  used: integer('used').notNull().default(0),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A user's own model subscription, connected so the Doop Agent keeps running
 *  once their free tasks are gone. Today that is ChatGPT (OAuth against
 *  auth.openai.com, refreshed here) or a plain OpenAI API key — `kind` says
 *  which, and the token columns are empty for the key path. Secrets: these
 *  rows are as sensitive as a password, and never leave the server. */
/** A person's model accounts, one per provider kind: several can be connected
 *  at once, each switched on or off, and `agent_defaults` names the one work
 *  without a pick runs on. */
export const modelAccounts = pgTable(
  'model_accounts',
  {
    userId: text('user_id').notNull(),
    /** 'chatgpt' (subscription, OAuth) | 'openai-key' | 'anthropic-key' | 'openrouter-key' | 'gemini-key' | 'deepseek-key' | 'kimi-key' | 'kimi-code' | 'custom:<id>' */
    kind: text('kind').notNull(),
    /** off keeps the credential but takes the account out of the composer and the default */
    enabled: boolean('enabled').notNull().default(true),
    /** chatgpt: the ChatGPT account the tokens are scoped to */
    accountId: text('account_id'),
    /** display only — whose subscription this is, and which plan */
    email: text('email'),
    plan: text('plan'),
    accessToken: sealedText('access_token'),
    refreshToken: sealedText('refresh_token'),
    /** epoch ms the access token expires; refreshed ahead of this */
    expiresAt: bigint('expires_at', { mode: 'number' }),
    apiKey: sealedText('api_key'),
    /** the model tier this user picked; null = the server default */
    model: text('model'),
    /** OpenAI reasoning effort this user picked; null = the server default */
    reasoningEffort: text('reasoning_effort'),
    /** a custom provider (kind `custom:<id>`): its name, API type, base URL,
     *  models and options (shared/customProvider.ts); null on every other kind */
    custom: jsonb('custom'),
    /** a custom provider's extra request headers, as JSON; they can carry a
     *  credential, so they are sealed like the key */
    customHeaders: sealedText('custom_headers'),
    connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
)

/** Which connection work without a pick (comments, @mentions, automations)
 *  runs on: an account kind, 'claude-local', 'devin-local' or 'grok-local'. A provider that is no longer
 *  connected or switched on is skipped, and the fallback order applies. */
export const agentDefaults = pgTable('agent_defaults', {
  userId: text('user_id').primaryKey(),
  provider: text('provider').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A person's own model menu (server/agentPreferences.ts): the models they
 *  starred, in their order, and what they picked last. Nobody else reads it. */
export const agentPreferences = pgTable('agent_preferences', {
  userId: text('user_id').primaryKey(),
  /** FavoriteModel[] (shared/modelPreferences.ts) */
  favorites: jsonb('favorites').notNull().default([]),
  /** RunnerPick: connection, model and effort notch; null until the first pick */
  lastPick: jsonb('last_pick'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/* The curated background library behind search_backgrounds
   (server/backgrounds.ts). Bytes live in object storage under bg/<id>.webp
   and bg/<id>-t.webp; this row is everything the search ranks on. */
export const backgrounds = pgTable('backgrounds', {
  id: text('id').primaryKey(),
  /** sha1 of the uploaded source file — re-uploads of the same image are skipped */
  source: text('source').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  tone: text('tone').notNull(),
  style: text('style').notNull(),
  avgColor: text('avg_color').notNull(),
  palette: jsonb('palette').$type<string[]>().notNull(),
  tags: jsonb('tags').$type<string[]>().notNull(),
  slots: jsonb('slots').$type<string[]>().notNull(),
  textZone: text('text_zone').notNull(),
  description: text('description').notNull(),
  /** off = kept but hidden from search; new uploads without tags start off */
  enabled: boolean('enabled').notNull().default(true),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** A user's connection to an outside service (Meta today). One row per
 *  user and provider; the token never leaves the server — API responses
 *  carry the account list and display fields only. Revocation = row
 *  deletion. Automations reference the provider, not the row, so a
 *  reconnect picks the same automations back up. */
export const integrations = pgTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    /** 'meta' */
    provider: text('provider').notNull(),
    accessToken: sealedText('access_token').notNull(),
    /** epoch ms the token expires; null = the provider said it doesn't */
    expiresAt: bigint('expires_at', { mode: 'number' }),
    /** the provider-side identity the token belongs to — display only */
    accountName: text('account_name'),
    /** what the connection unlocks: Meta ad accounts the user may pull from */
    accounts: jsonb('accounts').$type<{ id: string; name: string }[]>().notNull(),
    connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('integrations_user_provider_idx').on(t.userId, t.provider)],
)

/** A scheduled workflow: `schedule` says when, `steps` say what (see
 *  shared/automations.ts). Owned by a user; every step names a canvas the
 *  owner must be able to reach. Cold path — read by the scheduler tick and
 *  the Automations pages, no in-memory mirror. */
export const automations = pgTable(
  'automations',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    schedule: jsonb('schedule').$type<Schedule>().notNull(),
    trigger: jsonb('trigger').$type<AutomationTrigger>().notNull().default({ type: 'schedule' }),
    approvalSince: bigint('approval_since', { mode: 'number' }).notNull().default(0),
    steps: jsonb('steps').$type<Step[]>().notNull(),
    /** when the scheduler fires it next; null while disabled or incomplete */
    nextRunAt: bigint('next_run_at', { mode: 'number' }),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('automations_owner_idx').on(t.ownerId), index('automations_next_run_idx').on(t.nextRunAt)],
)

/** One execution of an automation, kept as a slim log line. */
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: text('id').primaryKey(),
    automationId: text('automation_id').notNull(),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    endedAt: bigint('ended_at', { mode: 'number' }),
    /** 'running' | 'ok' | 'failed' */
    status: text('status').notNull(),
    summary: text('summary'),
    error: text('error'),
    canvasId: text('canvas_id'),
    /** 'reconnect' when the fix is re-authorising an integration */
    failure: text('failure'),
    state: jsonb('state').$type<AutomationRunState>(),
    leaseUntil: bigint('lease_until', { mode: 'number' }).notNull().default(0),
  },
  (t) => [index('automation_runs_automation_idx').on(t.automationId)],
)

/** Approval receipts outlive the run log so pruning cannot dispatch a design twice. */
export const automationApprovals = pgTable(
  'automation_approvals',
  {
    automationId: text('automation_id').notNull(),
    frameId: text('frame_id').notNull(),
    approvedAt: bigint('approved_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('automation_approvals_event_idx').on(t.automationId, t.frameId, t.approvedAt)],
)

/** A canvas linked to a folder on the requester's own computer (the desktop
 *  app holds `linkId → absolute path`; only the basename is stored here, the
 *  path never leaves the device). One row per (canvas, user): re-linking
 *  replaces it. Reads go through the device's poll — `device_id` is the
 *  install that made the link, so a different poller can be flagged. */
export const repoLinks = pgTable(
  'repo_links',
  {
    /** the link id the desktop app minted at pick time */
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    userId: text('user_id').notNull(),
    /** folder basename, display only */
    name: text('name').notNull(),
    /** the install holding the grant; a different device polling warns */
    deviceId: text('device_id').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('repo_links_canvas_user_idx').on(t.canvasId, t.userId)],
)

/** Local execution preference; Claude credentials never leave the desktop. */
export const localAgentPreferences = pgTable('local_agent_preferences', {
  userId: text('user_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  model: text('model').notNull().default('default'),
  /** `claude --effort`; null = the CLI's own setting */
  effort: text('effort'),
})

/** The desktop agents spoken to over ACP (shared/acpAgent.ts), one row per
 *  person and agent: on/off, the model (a menu id or a pinned CLI id) and
 *  the effort. */
export const acpAgentPreferences = pgTable(
  'acp_agent_preferences',
  {
    userId: text('user_id').notNull(),
    /** `devin` | `grok` */
    agent: text('agent').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    model: text('model').notNull().default('default'),
    /** null = the CLI's own setting */
    effort: text('effort'),
  },
  (t) => [primaryKey({ columns: [t.userId, t.agent] })],
)

/** Per-user notification switches. No row means everything is on: comment
 *  email is opt-out, so the person who shared a review link hears about the
 *  feedback without first finding a setting. */
export const notificationPrefs = pgTable('notification_prefs', {
  userId: text('user_id').primaryKey(),
  commentEmails: boolean('comment_emails').notNull().default(true),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** Whether, and on whose model, images uploaded to a user's canvases get a
 *  description for agents (shared/imageDescriptions.ts). No row = `account`:
 *  the owner's connected model account, else the server tier. */
export const imageDescriptionPrefs = pgTable('image_description_prefs', {
  userId: text('user_id').primaryKey(),
  mode: text('mode').notNull().default('account'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** Outbound webhooks: per-user endpoints told about events on the canvases
 *  that user durably has access to (owner, invited, workspace). The secret
 *  signs every delivery (HMAC), so it is stored as-is, like an integration
 *  token. Delivery health lives on the row so the settings page can show it. */
export const webhooks = pgTable(
  'webhooks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    url: text('url').notNull(),
    secret: sealedText('secret').notNull(),
    /** subscribed event names (shared/webhooks.ts WEBHOOK_EVENTS) */
    events: jsonb('events').$type<string[]>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    lastStatus: integer('last_status'),
    lastAt: bigint('last_at', { mode: 'number' }),
    lastError: text('last_error'),
    /** consecutive failed deliveries; the hook pauses itself past a ceiling */
    failures: integer('failures').notNull().default(0),
    /** null = every canvas the owner can reach (made in Settings); set = only
     *  this canvas's events (every hook an agent makes over MCP) */
    canvasId: text('canvas_id'),
    /** the agent_name of the MCP agent that made it; null when a person did */
    createdByAgent: text('created_by_agent'),
  },
  (t) => [index('webhooks_user_idx').on(t.userId)],
)

/** Which image model generate_image draws with, per user. Separate from
 *  model_accounts because a server-tier user (no account row) still picks
 *  among the server-enabled image models. */
export const imagePrefs = pgTable('image_prefs', {
  userId: text('user_id').primaryKey(),
  model: text('model').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** The canvases a user designated as their reference library (Settings →
 *  Agent): the chat run's find_references searches only these, and a plan's
 *  references must point at frames inside them. Resolved per asker like
 *  repo_links — a plan is built from the requester's library. */
export const referenceLibrary = pgTable('reference_library', {
  userId: text('user_id').primaryKey(),
  canvasIds: jsonb('canvas_ids').$type<string[]>().notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** One app-actor installation per Linear workspace, billed to its installer. */
export const linearInstallations = pgTable('linear_installations', {
  organizationId: text('organization_id').primaryKey(),
  userId: text('user_id').notNull().unique(),
  appUserId: text('app_user_id').notNull(),
  name: text('name').notNull(),
  accessToken: sealedText('access_token').notNull(),
  refreshToken: sealedText('refresh_token').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
})

export const linearOAuthStates = pgTable('linear_oauth_states', {
  hash: text('hash').primaryKey(),
  userId: text('user_id').notNull(),
  verifier: text('verifier').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/** A durable inbox and result outbox. Session IDs deduplicate Linear retries. */
export const linearSessions = pgTable(
  'linear_sessions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    userId: text('user_id').notNull(),
    issueId: text('issue_id'),
    title: text('title').notNull(),
    prompt: text('prompt').notNull(),
    status: text('status').notNull().default('pending'),
    canvasId: text('canvas_id'),
    taskId: text('task_id'),
    error: text('error'),
    ackId: text('ack_id').notNull(),
    resultId: text('result_id').notNull(),
    nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }).notNull().default(0),
    linked: boolean('linked').notNull().default(false),
    acknowledged: boolean('acknowledged').notNull().default(false),
    reported: boolean('reported').notNull().default(false),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('linear_sessions_status_idx').on(t.status)],
)

/** One bot installation per Slack workspace, billed to its Doop installer. */
export const slackInstallations = pgTable('slack_installations', {
  teamId: text('team_id').primaryKey(),
  userId: text('user_id').notNull().unique(),
  botUserId: text('bot_user_id').notNull(),
  name: text('name').notNull(),
  botToken: sealedText('bot_token').notNull(),
  connectedAt: bigint('connected_at', { mode: 'number' }).notNull(),
})

export const slackOAuthStates = pgTable('slack_oauth_states', {
  hash: text('hash').primaryKey(),
  userId: text('user_id').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
})

/** A durable inbox and result outbox, one row per Slack mention or slash
 *  command. Slack's event_id / trigger_id is the row id, so a redelivery
 *  never starts a second run. */
export const slackSessions = pgTable(
  'slack_sessions',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    userId: text('user_id').notNull(),
    channelId: text('channel_id').notNull(),
    /** the thread Doop answers in; a slash command has none until Doop posts */
    threadTs: text('thread_ts'),
    requesterId: text('requester_id').notNull(),
    /** slash commands only: Slack's response_url fallback when the bot is not in the channel */
    responseUrl: text('response_url'),
    title: text('title').notNull(),
    prompt: text('prompt').notNull(),
    status: text('status').notNull().default('pending'),
    canvasId: text('canvas_id'),
    taskId: text('task_id'),
    /** a follow-up mention in a thread Doop already designed for: reuse that canvas */
    followUp: boolean('follow_up').notNull().default(false),
    error: text('error'),
    /** ts of the "Doop is on it" message, updated in place with the canvas link */
    ackTs: text('ack_ts'),
    nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }).notNull().default(0),
    acknowledged: boolean('acknowledged').notNull().default(false),
    linked: boolean('linked').notNull().default(false),
    reported: boolean('reported').notNull().default(false),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    index('slack_sessions_status_idx').on(t.status),
    index('slack_sessions_thread_idx').on(t.teamId, t.channelId, t.threadTs),
  ],
)

/** Agents' own reports about Doop: problems (report_issue, kind 'issue') and
 *  ideas or praise (share_feedback, kind 'feedback'). Read by instance admins,
 *  not shown on any canvas. */
export const agentFeedback = pgTable(
  'agent_feedback',
  {
    id: text('id').primaryKey(),
    at: bigint('at', { mode: 'number' }).notNull(),
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    category: text('category').notNull(),
    message: text('message').notNull(),
    tool: text('tool'),
    agentName: text('agent_name'),
    client: text('client'),
    canvasId: text('canvas_id'),
    userId: text('user_id'),
  },
  (t) => [index('agent_feedback_at_idx').on(t.at)],
)

/** One designed-vs-shipped comparison (shared/drift.ts): the URL that was
 *  compared against a frame, the capture frame it produced, and the pixel
 *  score. Written by the UI action, the MCP tool and the CI webhook alike. */
export const driftComparisons = pgTable(
  'drift_comparisons',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    frameId: text('frame_id').notNull(),
    shippedFrameId: text('shipped_frame_id'),
    url: text('url').notNull(),
    finalUrl: text('final_url'),
    score: real('score'),
    diffPixels: integer('diff_pixels'),
    totalPixels: integer('total_pixels'),
    via: text('via').notNull(),
    source: text('source').notNull(),
    requestedBy: text('requested_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('drift_comparisons_frame_idx').on(t.frameId)],
)

/** One route a preview deploy shipped, as the Built page keeps it: the
 *  capture frame it lives in, the designed frame it was matched to and that
 *  frame's snapshot beside it, so a re-delivery rewrites the same frames. */
export interface BuiltCaptureRecord {
  builtFrameId: string
  designFrameId?: string
  designSnapshotFrameId?: string
  comparisonId?: string
  updatedAt: number
}

/** The preview-deploy hook of a canvas (shared/built.ts), one per canvas.
 *  Its secret verifies each delivery's HMAC, so the server needs it back:
 *  sealed at rest like the outbound webhook secrets, never hashed. */
export const builtHooks = pgTable('built_hooks', {
  canvasId: text('canvas_id').primaryKey(),
  /** public id, shown in the settings card; the secret never is after creation */
  id: text('id').notNull(),
  secret: sealedText('secret').notNull(),
  /** route → designed frame id, set in the settings card */
  mappings: jsonb('mappings').$type<Record<string, string>>().notNull().default({}),
  /** route → its frames on the Built page */
  captures: jsonb('captures').$type<Record<string, BuiltCaptureRecord>>().notNull().default({}),
  builtPageId: text('built_page_id'),
  lastDelivery: jsonb('last_delivery').$type<BuiltDelivery>(),
  createdBy: text('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** The usage meter's ledger (server/agentRuns.ts): one row per resident run,
 *  written once when it ends. `models` holds the per-model TokenUsage list;
 *  the token columns are its totals, and the cost was priced at write time
 *  (null = some model had no provider figure and no price row). */
export const agentRuns = pgTable(
  'agent_runs',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /** 'design' | 'chat' */
    kind: text('kind').notNull(),
    agent: text('agent').notNull(),
    label: text('label').notNull(),
    provider: text('provider').notNull(),
    payerId: text('payer_id'),
    models: jsonb('models').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens').notNull(),
    cacheWriteTokens: integer('cache_write_tokens').notNull(),
    costUsd: doublePrecision('cost_usd'),
    costEstimated: boolean('cost_estimated').notNull(),
    /** 'done' | 'failed' | 'stopped' */
    outcome: text('outcome').notNull(),
    startedAt: bigint('started_at', { mode: 'number' }).notNull(),
    endedAt: bigint('ended_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('agent_runs_canvas_idx').on(t.canvasId, t.startedAt)],
)

/** Runs (shared/runs.ts, docs/runs.md): one piece of agent work, a board card
 *  or a chat ask, from queued until it settles. Written on every state change
 *  by server/runs.ts; the in-memory registry is the live copy. */
export const runs = pgTable(
  'runs',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    pageId: text('page_id'),
    /** 'chat' | 'task' | 'review' | 'duel' | 'automation' | 'external' */
    kind: text('kind').notNull(),
    agent: text('agent').notNull(),
    ownerId: text('owner_id'),
    ownerName: text('owner_name').notNull(),
    /** 'queued' | 'running' | 'needs_input' | 'needs_review' | 'done' | 'failed' | 'stopped' */
    state: text('state').notNull(),
    title: text('title').notNull(),
    frameIds: jsonb('frame_ids').$type<string[]>().notNull().default([]),
    model: text('model'),
    /** 'low' | 'medium' | 'high' | 'max' */
    effort: text('effort'),
    provider: text('provider'),
    attempt: integer('attempt').notNull().default(1),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    costUsd: doublePrecision('cost_usd'),
    error: text('error'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    startedAt: bigint('started_at', { mode: 'number' }),
    endedAt: bigint('ended_at', { mode: 'number' }),
    /** the board card this run is (agent_tasks.id) */
    taskId: text('task_id'),
    /** the chat ask this run answers (chat_messages.id) */
    chatMessageId: text('chat_message_id'),
    /** the chat thread it belongs to (chat_messages.id of its first line) */
    threadId: text('thread_id'),
    /** the step it is on, for a run that said its steps */
    progress: jsonb('progress').$type<RunProgress>(),
    /** the usage ledger row of its latest execution (agent_runs.id) */
    agentRunId: text('agent_run_id'),
    /** the queue (server/runQueue.ts): until when the holder's lease runs; 0 when free */
    leaseUntil: bigint('lease_until', { mode: 'number' }).notNull().default(0),
    /** who holds the lease: a runner (`runner:…`) or an outside agent's user (`mcp:…`) */
    leaseOwner: text('lease_owner'),
    /** the outside agent that claimed the card (claim_card), while it holds it */
    claimedBy: text('claimed_by'),
    /** 'outside' = its card is left for an outside agent, so no runner takes it */
    route: text('route'),
    routeAgent: text('route_agent'),
    /** how the review of its frames ended: 'kept' | 'reverted' | 'mixed'; null without one */
    outcome: text('outcome'),
  },
  (t) => [
    index('runs_canvas_idx').on(t.canvasId, t.createdAt),
    index('runs_state_idx').on(t.state),
    index('runs_task_idx').on(t.taskId),
    index('runs_chat_message_idx').on(t.chatMessageId),
    index('runs_queue_idx').on(t.state, t.leaseUntil, t.createdAt),
  ],
)

/** A worker's access to the one run it leased (docs/runs.md, Modes). The
 *  worker inserts the row, the web process fills it as the run goes on. */
export const agentJobs = pgTable(
  'agent_jobs',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    /** the lease owner it was opened under (runs.lease_owner) */
    owner: text('owner').notNull(),
    /** sha256 of the bearer token, hex: the token itself is stored nowhere */
    tokenHash: text('token_hash').notNull(),
    /** the session as it stood after the last answer (server/resident.ts SavedSession) */
    state: jsonb('state'),
    /** the last request with an id: that id, and the answer once there is one */
    lastCall: jsonb('last_call'),
    /** the number of the last progress batch taken */
    progress: integer('progress').notNull().default(0),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    /** the access is closed */
    endedAt: bigint('ended_at', { mode: 'number' }),
  },
  (t) => [index('agent_jobs_run_idx').on(t.runId)],
)

/** A run's events, numbered by `seq` per run (shared/runs.ts RunEventBody). */
export const runEvents = pgTable(
  'run_events',
  {
    runId: text('run_id').notNull(),
    seq: integer('seq').notNull(),
    at: bigint('at', { mode: 'number' }).notNull(),
    /** 'state' | 'text' | 'step_start' | 'step_end' | 'frame_touched' | 'steps' | 'plan' | 'question' | 'answer' | 'review_decision' | 'usage' | 'error' */
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq] })],
)

/** The frames a run created or changed (server/runFrames.ts), each with the
 *  person's decision on it. Written at the run's first write to the frame;
 *  a run that ends without a review leaves none. */
export const runFrames = pgTable(
  'run_frames',
  {
    runId: text('run_id').notNull(),
    frameId: text('frame_id').notNull(),
    canvasId: text('canvas_id').notNull(),
    /** the frame's name when the run last wrote it: a removed frame still has one */
    name: text('name').notNull(),
    /** the run created the frame, rather than changed it */
    created: boolean('created').notNull().default(false),
    /** the version holding the frame as it was before the run (frame_versions.id) */
    beforeVersionId: text('before_version_id'),
    /** the version holding what the run left, once a revert or a later write replaced it */
    afterVersionId: text('after_version_id'),
    /** the executions of the run that wrote it, as its versions name them (frame_versions.run_id) */
    executions: jsonb('executions').$type<string[]>().notNull().default([]),
    /** 'pending' | 'kept' | 'reverted' */
    decision: text('decision').notNull().default('pending'),
    decidedBy: text('decided_by'),
    decidedByName: text('decided_by_name'),
    decidedAt: bigint('decided_at', { mode: 'number' }),
    /** the frame as a revert removed it, without its HTML: what brings it back */
    removed: jsonb('removed'),
    /** the run's first write to it */
    touchedAt: bigint('touched_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.frameId] }),
    index('run_frames_frame_idx').on(t.frameId),
    index('run_frames_canvas_idx').on(t.canvasId),
  ],
)

/** Where a component or a frame lives in the linked repo (shared/codeLinks.ts):
 *  a repo-relative path plus the export name. Canvas-level, one row per
 *  target; the repo itself is never read to store it. */
export const codeLinks = pgTable(
  'code_links',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /** 'component' | 'frame' */
    targetKind: text('target_kind').notNull(),
    targetId: text('target_id').notNull(),
    path: text('path').notNull(),
    exportName: text('export_name'),
    /** 'manual' | 'suggested' | 'generated' — how the mapping was made */
    source: text('source').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [uniqueIndex('code_links_target_idx').on(t.canvasId, t.targetKind, t.targetId)],
)

/** Model duels (server/duels.ts): one brief sent to 2-3 model picks, each
 *  entry a sibling frame and its scoped card (`entries`, DuelEntry[]). */
export const modelDuels = pgTable(
  'model_duels',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    brief: text('brief').notNull(),
    kind: text('kind'),
    createdBy: text('created_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    entries: jsonb('entries').notNull(),
    pickedFrameId: text('picked_frame_id'),
    decidedAt: bigint('decided_at', { mode: 'number' }),
  },
  (t) => [index('model_duels_canvas_idx').on(t.canvasId, t.createdAt)],
)

/** The instance's sign-in policy (shared/instanceSettings.ts): one row, id
 *  'instance', written by admins in Admin → Sign-in and read into memory at
 *  boot. Absent row = the defaults. */
export const instanceSettings = pgTable('instance_settings', {
  id: text('id').primaryKey(),
  emailPasswordSignup: boolean('email_password_signup').notNull().default(true),
  ssoAutoRedirect: boolean('sso_auto_redirect').notNull().default(false),
  defaultWorkspaceId: text('default_workspace_id'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  updatedBy: text('updated_by'),
})

/** Design libraries (shared/library.ts, server/libraries.ts): a canvas is a
 *  library when it has a row here. `rules` is LibraryRules, read through
 *  parseLibraryRules; `disabled_at` keeps the rules and curation of a
 *  library that stopped being one for 30 days. */
export const libraries = pgTable('libraries', {
  canvasId: text('canvas_id').primaryKey(),
  description: text('description').notNull().default(''),
  rules: jsonb('rules').notNull(),
  taxonomy: jsonb('taxonomy').$type<LibraryTaxonomy>().notNull(),
  visibility: text('visibility').$type<LibraryVisibility>().notNull().default('private'),
  indexState: jsonb('index_state').$type<LibraryIndexState>(),
  rulesVersion: integer('rules_version').notNull().default(1),
  disabledAt: bigint('disabled_at', { mode: 'number' }),
  /** AI descriptions and tags for thin items (server/libraryDescribe.ts); off by default */
  describeItems: boolean('describe_items').notNull().default(false),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  updatedBy: text('updated_by'),
})

/** The items of each library: a projection of its frames, dropped and
 *  rebuilt at will (server/libraryIndex.ts). Never the source of truth. */
export const libraryItems = pgTable(
  'library_items',
  {
    canvasId: text('canvas_id').notNull(),
    itemId: text('item_id').notNull(),
    parentId: text('parent_id'),
    frameId: text('frame_id').notNull(),
    pageId: text('page_id').notNull(),
    position: integer('position').notNull(),
    label: text('label').notNull(),
    description: text('description').notNull(),
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    category: text('category').notNull(),
    tags: jsonb('tags').$type<string[]>().notNull(),
    mode: text('mode').$type<ItemMode>().notNull(),
    locator: jsonb('locator').$type<ItemLocator>().notNull(),
    box: jsonb('box').$type<ItemBox>(),
    scripted: boolean('scripted').notNull(),
    status: text('status').$type<ItemStatus>().notNull(),
    findings: jsonb('findings').$type<RuleFinding[]>().notNull(),
    hash: text('hash').notNull(),
    rev: integer('rev').notNull(),
    searchText: text('search_text').notNull(),
    sourceUrl: text('source_url'),
    license: text('license'),
    /** the page it was captured from, normalised (shared/libraryProvenance.ts) */
    sourceKey: text('source_key'),
    /** the frame it was copied from, `<canvasId>:<frameId>` */
    origin: text('origin'),
    indexedAt: bigint('indexed_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.canvasId, t.itemId] }),
    index('library_items_frame_idx').on(t.canvasId, t.frameId),
    index('library_items_parent_idx').on(t.canvasId, t.parentId),
    index('library_items_category_idx').on(t.canvasId, t.category),
  ],
)

/** What people curate on an item, never touched by a rebuild. A null
 *  field falls through to the indexed value (effectiveItem). */
export const libraryItemMeta = pgTable(
  'library_item_meta',
  {
    canvasId: text('canvas_id').notNull(),
    itemId: text('item_id').notNull(),
    label: text('label'),
    description: text('description'),
    category: text('category'),
    tags: jsonb('tags').$type<string[]>(),
    status: text('status').$type<'active' | 'deprecated' | 'hidden'>(),
    useCount: integer('use_count').notNull().default(0),
    lastUsedAt: bigint('last_used_at', { mode: 'number' }),
    /** a model's description and tags, until a person accepts them */
    suggested: jsonb('suggested').$type<ItemSuggestion>(),
    /* Motion Studio: the stored verdict of the last seek-safety check
       (shared/motionLint rules over the item's HTML) — insert_clip trusts
       it only when 'safe' */
    seekSafe: text('seek_safe').$type<'safe' | 'issues'>(),
    seekSafeFindings: jsonb('seek_safe_findings').$type<{ rule: string; message: string }[]>(),
    seekSafeAt: bigint('seek_safe_at', { mode: 'number' }),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by'),
  },
  (t) => [primaryKey({ columns: [t.canvasId, t.itemId] })],
)

/** AI curation jobs (server/libraryCuration.ts): several source canvases
 *  read into one proposed library, reviewed, then applied to a new canvas.
 *  The whole job (progress, plan, apply state) is one JSON document. */
export const libraryCurations = pgTable(
  'library_curations',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    status: text('status').notNull(),
    job: jsonb('job').$type<CurationJob>().notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('library_curations_owner_idx').on(t.ownerId)],
)

/** Motion Studio compositions (shared/motion.ts): one timeline per page —
 *  duration/fps/size as columns, the tracks document as JSON. Mirrored in
 *  memory on the canvas like skills, so they hydrate with it and fall with
 *  page/canvas deletion. `revision` powers the writers' expectedRevision. */
export const compositions = pgTable(
  'compositions',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    pageId: text('page_id').notNull(),
    duration: doublePrecision('duration').notNull(),
    fps: integer('fps').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    posterTime: doublePrecision('poster_time'),
    tracks: jsonb('tracks').$type<MotionTrack[]>().notNull(),
    direction: jsonb('direction').$type<Direction>(),
    motionBlur: jsonb('motion_blur').$type<NonNullable<Composition['motionBlur']>>(),
    revision: integer('revision').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull(),
  },
  (t) => [
    uniqueIndex('compositions_page_idx').on(t.canvasId, t.pageId),
    index('compositions_canvas_idx').on(t.canvasId),
  ],
)

/** Composition history, undo-friendly like frame_versions: the state a
 *  composition had before a write replaced it. Append-only, pruned to the
 *  newest few per composition; cold path — no in-memory mirror. */
export const compositionVersions = pgTable(
  'composition_versions',
  {
    id: text('id').primaryKey(),
    compositionId: text('composition_id').notNull(),
    canvasId: text('canvas_id').notNull(),
    /** the whole composition document (minus bookkeeping) before the write */
    state: jsonb('state').$type<Composition>().notNull(),
    savedAt: bigint('saved_at', { mode: 'number' }).notNull(),
    savedBy: text('saved_by').notNull(),
    savedByKind: text('saved_by_kind'),
    runId: text('run_id'),
  },
  (t) => [
    index('composition_versions_composition_idx').on(t.compositionId),
    index('composition_versions_canvas_idx').on(t.canvasId),
  ],
)

/** Motion render jobs (shared/motion.ts RenderJob): records, not a runner —
 *  a browser or the desktop shell claims one, reports progress and uploads
 *  the file, which lands as an /a/ asset. Rows survive restarts; a job
 *  still 'rendering' across a boot is marked failed at hydrate. */
export const renderJobs = pgTable(
  'render_jobs',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    pageId: text('page_id').notNull(),
    compositionId: text('composition_id').notNull(),
    format: text('format').$type<RenderFormat>().notNull(),
    target: text('target').$type<RenderTarget>().notNull(),
    engine: text('engine').$type<BlenderEngine>(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    fps: integer('fps').notNull(),
    rangeStart: doublePrecision('range_start').notNull(),
    rangeEnd: doublePrecision('range_end').notNull(),
    status: text('status').$type<RenderStatus>().notNull(),
    progress: real('progress').notNull(),
    outputAssetId: text('output_asset_id'),
    error: text('error'),
    claimedBy: text('claimed_by'),
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    createdBy: text('created_by').notNull(),
    createdByName: text('created_by_name').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    finishedAt: bigint('finished_at', { mode: 'number' }),
  },
  (t) => [index('render_jobs_canvas_idx').on(t.canvasId), index('render_jobs_composition_idx').on(t.compositionId)],
)

/** Dev tasks (shared/devTasks.ts, server/devTasks.ts): a coding agent sent
 *  to an Orca worktree from a ready-for-dev frame. The worktree's absolute
 *  path is never stored — `orca_identity` is the opaque `wt2:` key — and
 *  `agent_state` is the state the coding agent itself pushed through
 *  update_dev_task, which outranks device polls for pr_open/done. `handoff`
 *  is the brief stored at launch (get_handoff serves it verbatim), kept
 *  out of the row's public shape. */
export const frameDevTasks = pgTable(
  'frame_dev_tasks',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    /** one frame, or every frame a multi-frame brief covers */
    frameIds: jsonb('frame_ids').$type<string[]>().notNull(),
    /** `approval.approvedFrameUpdatedAt` at launch — flags a stale build */
    frameRevision: bigint('frame_revision', { mode: 'number' }),
    /** groups duel contestants; null for a solo launch */
    duelId: text('duel_id'),
    requestedByUserId: text('requested_by').notNull(),
    requestedByName: text('requested_by_name').notNull(),
    /** the install that answered the launch; null until its first report */
    deviceId: text('device_id'),
    /** the runner that owns execution — 'orca' */
    runner: text('runner').notNull().default('orca'),
    agent: text('agent').notNull(),
    model: text('model'),
    effort: text('effort'),
    /** a label for the launch target — "This Mac" or the environment name */
    hostLabel: text('host_label').notNull(),
    /** the `--environment` selector the launch ran against; null = local */
    environment: text('environment'),
    /** Orca's opaque `wt2:<host>:<instance>` key */
    orcaIdentity: text('orca_identity'),
    orcaSessionId: text('orca_session_id'),
    branch: text('branch'),
    prUrl: text('pr_url'),
    state: text('state').$type<DevTaskState>().notNull(),
    /** the last state the coding agent itself reported */
    agentState: text('agent_state').$type<DevTaskState>(),
    summary: text('summary'),
    drift: jsonb('drift').$type<DevTaskDrift>(),
    /** the dev-server URL `orca ports` reported (phase 2) */
    devUrl: text('dev_url'),
    /** the brief stored at launch — get_handoff's payload, never broadcast */
    handoff: jsonb('handoff').$type<DevTaskBrief>().notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    finishedAt: bigint('finished_at', { mode: 'number' }),
  },
  (t) => [index('frame_dev_tasks_canvas_idx').on(t.canvasId)],
)

/** One Blender tool call an agent asked for and the desktop shell executes
 *  through its allowlisted blender-mcp bridge (phase 4, ADR 0011). `klass`
 *  mirrors the approval the shell must hold before running it. */
export const blenderOps = pgTable(
  'blender_ops',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    tool: text('tool').notNull(),
    klass: text('klass').notNull(),
    args: jsonb('args'),
    state: text('state').notNull(),
    result: jsonb('result'),
    error: text('error'),
    deviceId: text('device_id'),
    requestedBy: text('requested_by').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('blender_ops_state_idx').on(t.state, t.requestedBy)],
)

/** Per-page state of one media asset on the timeline (shared/motionMedia.ts):
 *  trim, transcript-cut ranges, beat markers, the transcript with word
 *  timings and speakers, and the recipe a generated layer was made with.
 *  Clips reference the asset; this row is what they play. */
export const sceneMedia = pgTable(
  'scene_media',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id').notNull(),
    pageId: text('page_id').notNull(),
    assetId: text('asset_id').notNull(),
    kind: text('kind').$type<'video' | 'audio'>().notNull(),
    trimIn: doublePrecision('trim_in').notNull(),
    /** null = to the asset's end */
    trimOut: doublePrecision('trim_out'),
    cuts: jsonb('cuts').$type<{ start: number; end: number }[]>().notNull(),
    beats: jsonb('beats').$type<{ markers: number[]; bpm?: number }>(),
    transcript: jsonb('transcript').$type<Transcript>(),
    generation: jsonb('generation').$type<GenerationRecipe>(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    index('scene_media_page_idx').on(t.canvasId, t.pageId),
    uniqueIndex('scene_media_asset_idx').on(t.pageId, t.assetId),
  ],
)

/* ---- speech (proposal 18): engines install in one click on the person's
   Mac or on the server sidecar; jobs route per the person's preferences;
   the cloud only ever runs on their own key ---- */

/** Server-target installs only — desktop installs live in the shell's
 *  speech.json and are reported with each poll. */
export const speechInstalls = pgTable('speech_installs', {
  id: text('id').primaryKey(),
  modelId: text('model_id').notNull(),
  engine: text('engine').notNull(),
  revision: text('revision').notNull(),
  state: text('state').$type<SpeechInstall['state']>().notNull(),
  bytes: bigint('bytes', { mode: 'number' }).notNull(),
  error: text('error'),
  installedBy: text('installed_by').notNull(),
  installedAt: bigint('installed_at', { mode: 'number' }).notNull(),
  lastUsedAt: bigint('last_used_at', { mode: 'number' }),
})

/** A transcribe or speak job, wherever it runs (desktop, server, cloud).
 *  The desktop claims its own through the poll relay. */
export const speechJobs = pgTable(
  'speech_jobs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<SpeechJob['kind']>().notNull(),
    target: text('target').$type<SpeechJob['target']>().notNull(),
    deviceId: text('device_id'),
    modelId: text('model_id').notNull(),
    inputAssetId: text('input_asset_id'),
    inputText: text('input_text'),
    state: text('state').$type<SpeechJob['state']>().notNull(),
    progress: real('progress').notNull().default(0),
    output: jsonb('output'),
    request: jsonb('request').$type<import('../../shared/speech.ts').SpeechRequest>(),
    outputAssetId: text('output_asset_id'),
    requestedBy: text('requested_by').notNull(),
    error: text('error'),
    canvasId: text('canvas_id'),
    mediaId: text('media_id'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    index('speech_jobs_state_idx').on(t.state, t.target),
    uniqueIndex('speech_jobs_active_user_idx')
      .on(t.requestedBy)
      .where(sql`${t.state} in ('queued', 'running')`),
  ],
)

/** One row per person (18.12): which target each kind routes to. */
export const speechPreferences = pgTable('speech_preferences', {
  userId: text('user_id').primaryKey(),
  prefs: jsonb('prefs').$type<SpeechPreferences>().notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

/** A model a person (or an instance admin, for the server) added (18.9):
 *  pinned commit, per-file size + SHA-256, licence acknowledgement, sealed
 *  HF token, disabled until its smoke test passes. */
export const speechCustomModels = pgTable('speech_custom_models', {
  id: text('id').primaryKey(),
  model: jsonb('model').$type<CustomModel>().notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

/** A cloned voice (18.14): consent is a checkbox at upload; the sample is a
 *  private asset that never leaves the instance. */
export const voices = pgTable(
  'voices',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    voice: jsonb('voice').$type<Voice>().notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('voices_owner_idx').on(t.ownerId)],
)
