/**
 * Pure grouping/ranking logic for the model router plugin.
 *
 * A "logical model" is the underlying model (e.g. Claude Sonnet 5.5, Qwen4),
 * independent of which provider serves it. Providers expose the same model
 * under different IDs ("anthropic/claude-sonnet-5.5" on OpenRouter vs
 * "claude-sonnet-5.5" direct, "meta/muse-ember-1.1:free" vs
 * "muse-ember-1.1-free"), so this module normalizes IDs into a canonical
 * group key, then ranks each group's endpoints by approval/cost tier.
 *
 * This file has no OpenCode imports so it can be unit-tested standalone.
 */

export interface CostTier {
  input?: number
  output?: number
  cache?: { read?: number; write?: number }
}

export interface ModelCandidate {
  providerID: string
  id: string
  name?: string
  family?: string
  type?: string
  enabled?: boolean
  cost?: CostTier[]
  limit?: { context?: number; output?: number }
  capabilities?: { tools?: boolean; input?: string[]; output?: string[] }
  status?: string
}

export type Approval = "auto" | "ask" | "deny"

export interface RouteEndpoint extends ModelCandidate {
  /** Canonical logical-model key shared across providers. */
  key: string
  /** 0 = local/free, 1 = subscription allowance, 2 = pay-as-you-go, 3 = blocked by tier policy. */
  tier: number
  approval: Approval
  /** Lower is cheaper. Infinity when pricing is unknown. */
  priceScore: number
  free: boolean
  /** 1-based rank within its logical-model group after sorting. */
  rank: number
}

export interface ModelGroup {
  key: string
  endpoints: RouteEndpoint[]
}

export interface RouterOptions {
  /** Endpoints kept visible per logical model after ranking. */
  keepPerGroup?: number
  /** Highest tier allowed without an explicit approval toggle. */
  maxAutoTier?: number
  /** Per-provider tier overrides, e.g. { "openrouter": 1 }. */
  providerTiers?: Record<string, number>
  /** Exact "providerID/modelID" -> canonical key overrides. */
  overrides?: Record<string, string>
  /** Provider IDs treated as local/self-hosted (tier 0). */
  localProviders?: string[]
}

export interface RouterState {
  /** User has approved spending tiers above maxAutoTier (via dashboard/command). */
  approvePaid: boolean
}

const DEFAULT_LOCAL_PROVIDERS = ["ollama", "lmstudio", "lm-studio", "vllm", "local"]

/** Vendor path segments that do not identify the model itself. */
const VENDOR_PREFIXES = new Set([
  "anthropic",
  "openai",
  "google",
  "meta",
  "meta-llama",
  "llama",
  "qwen",
  "deepseek",
  "moonshotai",
  "minimax",
  "z-ai",
  "x-ai",
  "mistralai",
  "amazon",
  "cohere",
  "bytedance-seed",
  "openrouter",
])

/** Endpoint/pricing suffixes that do not identify a different model. */
const ENDPOINT_SUFFIXES = [":free", ":tee", ":nitro", ":thinking", "-free"]

/**
 * Normalize a provider-local model ID to its canonical logical-model key.
 * "anthropic/claude-sonnet-5.5" and "claude-sonnet-5.5" collide;
 * "meta/muse-ember-1.1:free" and "muse-ember-1.1-free" collide.
 */
export function canonicalModelKey(
  providerID: string,
  id: string,
  overrides: Record<string, string> = {},
): string {
  const exact = overrides[`${providerID}/${id}`]
  if (exact) return exact.toLowerCase()

  let key = id.toLowerCase().trim()
  for (const suffix of ENDPOINT_SUFFIXES) {
    if (key.endsWith(suffix)) key = key.slice(0, -suffix.length)
  }
  const parts = key.split("/").filter(Boolean)
  // Catalog IDs are conventionally "publisher/model": the publisher segment
  // (anthropic/, recursive/, qwen/, …) never identifies the model itself,
  // and the same model appears bare on its home provider. Drop one leading
  // publisher segment, then any further known vendor segments.
  if (parts.length > 1) parts.shift()
  while (parts.length > 1 && VENDOR_PREFIXES.has(parts[0]!)) parts.shift()
  return parts.join("/").replace(/[\s_]+/g, "-")
}

export function isFreeCost(cost: CostTier[] | undefined): boolean {
  if (!cost || cost.length === 0) return false
  return cost.every((tier) => tier.input === 0 && tier.output === 0)
}

/** Cheapest comparable scalar for sorting: first tier's input+output. */
export function priceScoreOf(candidate: ModelCandidate): number {
  const tier = candidate.cost?.[0]
  if (!tier || typeof tier.input !== "number" || typeof tier.output !== "number") {
    return Number.POSITIVE_INFINITY
  }
  return tier.input + tier.output
}

export function formatPriceLabel(candidate: ModelCandidate): string {
  if (isFreeCost(candidate.cost)) return "$0"
  const tier = candidate.cost?.[0]
  if (!tier || typeof tier.input !== "number" || typeof tier.output !== "number") {
    return "price n/a"
  }
  return `$${tier.input}/$${tier.output} per M`
}

function tierFor(candidate: ModelCandidate, opts: RouterOptions): number {
  const override = opts.providerTiers?.[candidate.providerID]
  if (typeof override === "number") return override
  const local = opts.localProviders ?? DEFAULT_LOCAL_PROVIDERS
  if (local.includes(candidate.providerID)) return 0
  if (isFreeCost(candidate.cost)) return 0
  if (candidate.providerID === "opencode-go") return 1
  return 2
}

function approvalForTier(tier: number, opts: RouterOptions, state: RouterState): Approval {
  const maxAuto = opts.maxAutoTier ?? 1
  if (tier <= maxAuto) return "auto"
  if (tier >= 3) return "deny"
  return state.approvePaid ? "auto" : "ask"
}

function compareEndpoints(a: RouteEndpoint, b: RouteEndpoint): number {
  if (a.tier !== b.tier) return a.tier - b.tier
  if (a.priceScore !== b.priceScore) return a.priceScore - b.priceScore
  const aTools = a.capabilities?.tools ? 0 : 1
  const bTools = b.capabilities?.tools ? 0 : 1
  if (aTools !== bTools) return aTools - bTools
  const aCtx = a.limit?.context ?? 0
  const bCtx = b.limit?.context ?? 0
  if (aCtx !== bCtx) return bCtx - aCtx
  if (a.providerID !== b.providerID) return a.providerID < b.providerID ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Group enabled chat candidates by logical model and rank each group's
 * endpoints. Non-chat and disabled candidates are left out entirely so the
 * caller can leave them untouched.
 */
export function groupModels(
  candidates: readonly ModelCandidate[],
  opts: RouterOptions = {},
  state: RouterState = { approvePaid: false },
): ModelGroup[] {
  const byKey = new Map<string, RouteEndpoint[]>()
  for (const candidate of candidates) {
    if (candidate.type && candidate.type !== "chat") continue
    if (candidate.enabled === false) continue
    const key = canonicalModelKey(candidate.providerID, candidate.id, opts.overrides)
    const tier = tierFor(candidate, opts)
    const endpoint: RouteEndpoint = {
      ...candidate,
      key,
      tier,
      approval: approvalForTier(tier, opts, state),
      priceScore: priceScoreOf(candidate),
      free: isFreeCost(candidate.cost),
      rank: 0,
    }
    const list = byKey.get(key) ?? []
    list.push(endpoint)
    byKey.set(key, list)
  }
  const groups: ModelGroup[] = []
  for (const [key, endpoints] of byKey) {
    endpoints.sort(compareEndpoints)
    endpoints.forEach((endpoint, index) => {
      endpoint.rank = index + 1
    })
    groups.push({ key, endpoints })
  }
  groups.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return groups
}

export type RankedEndpoint = RouteEndpoint

/** Endpoints usable without an approval toggle, per group. */
export function allowedEndpoints(group: ModelGroup): RankedEndpoint[] {
  return group.endpoints.filter((e) => e.approval === "auto") as RankedEndpoint[]
}

/**
 * Split every group into kept endpoints (top-ranked, approval-allowed, up to
 * keepPerGroup) and removed endpoints (everything else in chat groups).
 */
export function selectKept(
  groups: readonly ModelGroup[],
  opts: RouterOptions = {},
): { kept: RankedEndpoint[]; removed: RankedEndpoint[] } {
  const keep = Math.max(1, opts.keepPerGroup ?? 2)
  const kept: RankedEndpoint[] = []
  const removed: RankedEndpoint[] = []
  for (const group of groups) {
    let keptCount = 0
    for (const endpoint of group.endpoints as RankedEndpoint[]) {
      if (endpoint.approval === "auto" && keptCount < keep) {
        kept.push(endpoint)
        keptCount++
      } else {
        removed.push(endpoint)
      }
    }
  }
  return { kept, removed }
}

/** Best free/local tool-capable endpoint overall (for auxiliary agents). */
export function bestFreeEndpoint(groups: readonly ModelGroup[]): RankedEndpoint | undefined {
  const all = groups.flatMap((g) => g.endpoints as RankedEndpoint[])
  const free = all.filter((e) => e.tier === 0 && e.free)
  const pool = free.length > 0 ? free : all.filter((e) => e.tier === 0)
  pool.sort((a, b) => {
    const aTools = a.capabilities?.tools ? 0 : 1
    const bTools = b.capabilities?.tools ? 0 : 1
    if (aTools !== bTools) return aTools - bTools
    return compareEndpoints(a, b)
  })
  return pool[0]
}

/** All endpoints in display order: groups in order, ranked within each group. */
export function flattenEndpoints(groups: readonly ModelGroup[]): RankedEndpoint[] {
  return groups.flatMap((g) => g.endpoints as RankedEndpoint[])
}

/** Move a selection index by delta, clamped to [0, total-1]. */
export function moveSelection(current: number, delta: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(total - 1, Math.max(0, current + delta))
}

/** A [start, end) window of `size` rows that keeps `selected` visible. */
export function windowRange(
  selected: number,
  total: number,
  size: number,
): { start: number; end: number } {
  if (total <= 0) return { start: 0, end: 0 }
  const clampedSize = Math.max(1, size)
  const sel = Math.min(total - 1, Math.max(0, selected))
  const start = Math.min(
    Math.max(0, sel - Math.floor(clampedSize / 2)),
    Math.max(0, total - clampedSize),
  )
  return { start, end: Math.min(total, start + clampedSize) }
}

/** Human-readable one-line summary of a group's best route. */
export function describeGroup(group: ModelGroup): string {
  const best = group.endpoints[0]
  if (!best) return `${group.key}: no endpoints`
  return `${group.key} → ${best.providerID}/${best.id} (${formatPriceLabel(best)}, tier ${best.tier}, ${best.approval})`
}
