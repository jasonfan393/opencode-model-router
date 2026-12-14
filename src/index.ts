import { Plugin } from "@opencode/plugin"
import { ModelRouterRpc } from "./rpc.js"
import {
  bestFreeEndpoint,
  formatPriceLabel,
  groupModels,
  selectKept,
  type ModelCandidate,
  type ModelGroup,
  type RouterOptions,
} from "./grouping.js"

interface StoredState {
  approvePaid?: boolean
}

interface SnapshotEndpoint {
  providerID: string
  id: string
  name?: string
  family?: string
  key: string
  rank: number
  tier: number
  approval: string
  free: boolean
  priceScore: number | null
  priceLabel: string
  costInput: number | null
  costOutput: number | null
  context: number | null
  outputLimit: number | null
  tools: boolean
}

interface SnapshotGroup {
  key: string
  endpoints: SnapshotEndpoint[]
}

interface Snapshot {
  groups: SnapshotGroup[]
  approvePaid: boolean
  updatedAt: string
  defaultModel?: { providerID: string; id: string } | null
}

function numOpt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function strRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

function numRecord(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v
  }
  return out
}

function strArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((v): v is string => typeof v === "string")
  return out.length > 0 ? out : undefined
}

function safeNum(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = typeof value === "number" ? value : Number(value as any)
  return Number.isFinite(n) ? n : null
}

function serializeGroups(groups: readonly ModelGroup[]): SnapshotGroup[] {
  // Only plain JSON scalars cross the RPC boundary: catalog cost/limit
  // objects can contain non-JSON numeric wrappers that fail client-side
  // output validation, so extract formatted/number fields here instead.
  return groups.map((group) => ({
    key: group.key,
    endpoints: group.endpoints.map((e) => ({
      providerID: e.providerID,
      id: e.id,
      ...(e.name ? { name: e.name } : {}),
      ...(e.family ? { family: e.family } : {}),
      key: e.key,
      rank: e.rank,
      tier: e.tier,
      approval: e.approval,
      free: e.free,
      priceScore: Number.isFinite(e.priceScore) ? e.priceScore : null,
      priceLabel: formatPriceLabel(e),
      costInput: safeNum(e.cost?.[0]?.input),
      costOutput: safeNum(e.cost?.[0]?.output),
      context: safeNum(e.limit?.context),
      outputLimit: safeNum(e.limit?.output),
      tools: e.capabilities?.tools ?? false,
    })),
  }))
}

function renderRoutesText(snap: Snapshot): string {
  const lines: string[] = [
    `Model Router routes (${snap.groups.length} logical models, paid routes ${snap.approvePaid ? "approved" : "hidden"})`,
    "",
  ]
  for (const group of snap.groups.slice(0, 60)) {
    lines.push(`**${group.key}**`)
    for (const e of group.endpoints) {
      const price = formatPriceLabel(e as unknown as ModelCandidate)
      lines.push(
        `- P${e.rank} ${e.providerID}/${e.id} — ${price}, tier ${e.tier} (${e.approval})${e.free ? ", free" : ""}`,
      )
    }
  }
  if (snap.groups.length > 60) lines.push("", `…and ${snap.groups.length - 60} more groups`)
  return lines.join("\n")
}

export default Plugin.define({
  id: "model-router",
  async setup(ctx) {
    const rawOptions = (ctx.options ?? {}) as Record<string, unknown>
    const opts: RouterOptions & { setDefault: boolean; pinAgents: boolean } = {
      keepPerGroup: Math.max(1, Math.round(numOpt(rawOptions.keepPerGroup, 2))),
      maxAutoTier: numOpt(rawOptions.maxAutoTier, 1),
      providerTiers: numRecord(rawOptions.providerTiers),
      overrides: strRecord(rawOptions.overrides),
      localProviders: strArray(rawOptions.localProviders),
      setDefault: rawOptions.setDefault === true,
      pinAgents: rawOptions.pinAgents === true,
    }

    const stored = (await ctx.storage.get("state.v1")) as StoredState | undefined
    let approvePaid =
      typeof stored?.approvePaid === "boolean"
        ? stored.approvePaid
        : rawOptions.approvePaid === true

    let lastGroups: ModelGroup[] = []
    let snapshot: Snapshot = {
      groups: [],
      approvePaid,
      updatedAt: new Date(0).toISOString(),
      defaultModel: null,
    }

    const persist = async () => {
      await ctx.storage.set("state.v1", { approvePaid } satisfies StoredState)
    }

    const refreshSnapshotAndReload = async () => {
      await ctx.model.reload()
      // Reading the registry replays transforms and repopulates the snapshot.
      await ctx.model.list()
      return snapshot
    }

    // --- Model curation transform -------------------------------------------
    await ctx.model.transform((editor) => {
      // Editor operations key off modelID (Model.Info also carries a plain id).
      const candidates = (editor.list() as unknown as ModelCandidate[]).map((m) => ({
        ...m,
        id: (m as unknown as { modelID?: string }).modelID ?? m.id,
      }))
      const groups = groupModels(candidates, opts, { approvePaid })
      lastGroups = groups
      const { kept, removed } = selectKept(groups, opts)
      const keptIds = new Set(kept.map((e) => `${e.providerID}\u0000${e.id}`))

      for (const endpoint of removed) {
        editor.remove(endpoint.providerID, endpoint.id)
      }

      for (const endpoint of kept) {
        const base = endpoint.name && endpoint.name !== endpoint.id ? endpoint.name : endpoint.id
        const price = formatPriceLabel(endpoint)
        editor.update(endpoint.providerID, endpoint.id, (draft: any) => {
          draft.name = `${base} · ${endpoint.providerID} P${endpoint.rank} ${price}`
        })
      }

      const currentDefault = editor.default.get()
      let desired: { providerID: string; id: string } | undefined
      if (opts.setDefault && kept.length > 0) {
        const overall = [...kept].sort((a, b) => a.tier - b.tier || a.priceScore - b.priceScore)[0]
        if (overall) desired = { providerID: overall.providerID, id: overall.id }
      } else if (currentDefault) {
        const currentKey = `${currentDefault.providerID}\u0000${currentDefault.modelID}`
        if (!keptIds.has(currentKey)) {
          const group = groups.find((g) =>
            g.endpoints.some(
              (e) => e.providerID === currentDefault.providerID && e.id === currentDefault.modelID,
            ),
          )
          const replacement = group?.endpoints.find((e) => keptIds.has(`${e.providerID}\u0000${e.id}`))
          if (replacement) {
            desired = { providerID: replacement.providerID, id: replacement.id }
          } else if (kept.length > 0) {
            // Whole group gated/removed: fall back to the best kept endpoint
            // overall instead of leaving the default pointing at a removed model.
            const overall = [...kept].sort((a, b) => a.tier - b.tier || a.priceScore - b.priceScore)[0]
            if (overall) desired = { providerID: overall.providerID, id: overall.id }
          }
        }
      }
      if (desired) editor.default.set(desired.providerID, desired.id)

      snapshot = {
        groups: serializeGroups(groups),
        approvePaid,
        updatedAt: new Date().toISOString(),
        defaultModel: desired
          ? { providerID: desired.providerID, id: desired.id }
          : currentDefault
            ? { providerID: currentDefault.providerID, id: currentDefault.modelID }
            : null,
      }
    })

    // Materialize once so commands/RPC have a snapshot immediately.
    await ctx.model.list().catch(() => undefined)

    // Optionally pin auxiliary agents to the best free endpoint. The model
    // ref shape is { providerID, id } with branded string IDs in the schema
    // types, hence the cast through the mutable draft.
    if (opts.pinAgents) {
      await ctx.agent.transform((editor) => {
        const best = bestFreeEndpoint(lastGroups)
        if (!best) return
        for (const agentID of ["explore", "general", "title", "compaction", "summary"]) {
          editor.update(agentID, (agent: any) => {
            agent.model = { providerID: best.providerID, id: best.id }
          })
        }
      })
    }

    const ensureSnapshot = async (): Promise<Snapshot> => {
      if (snapshot.groups.length === 0) await ctx.model.list().catch(() => undefined)
      return snapshot
    }

    const setApprovePaid = async (value: boolean): Promise<boolean> => {
      approvePaid = value
      await persist()
      await refreshSnapshotAndReload()
      return approvePaid
    }

    // --- RPC for the TUI part -------------------------------------------------
    const registration = await ctx.rpc.register(ModelRouterRpc, {
      getSnapshot: async () => ensureSnapshot(),
      refresh: async () => refreshSnapshotAndReload(),
      pinModel: async (input: unknown, rpcCtx: any) => {
        const { sessionID, providerID, id } = input as {
          sessionID: string
          providerID: string
          id: string
        }
        const endpoint = lastGroups
          .flatMap((g) => g.endpoints)
          .find((e) => e.providerID === providerID && e.id === id)
        if (!endpoint) {
          return rpcCtx.error("not_found", "Unknown or removed endpoint", { providerID, id })
        }
        if (endpoint.approval !== "auto") {
          return rpcCtx.error(
            "approval_required",
            "Endpoint requires paid-route approval",
            { providerID, id },
          )
        }
        await ctx.session.switchModel({ sessionID, model: { providerID, id } })
        return { providerID, id }
      },
      setApprovePaid: async (input: unknown) => {
        const { value: requested } = input as { value: boolean }
        const value = await setApprovePaid(requested)
        await registration.events.emit("updated", {
          text: value ? "Paid routes approved" : "Paid routes hidden",
        })
        return { approvePaid: value }
      },
    })

    // --- Refresh when the catalog/provider registry changes -------------------
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({
          signal: controller.signal,
          types: ["models-dev.refreshed", "model.updated", "provider.updated"],
        })) {
          await ctx.model.list().catch(() => undefined)
          if (opts.pinAgents) await ctx.agent.reload().catch(() => undefined)
          await registration.events
            .emit("updated", { text: "Routes refreshed" })
            .catch(() => undefined)
        }
      } catch {
        // Subscription closed on unload.
      }
    })()

    // --- Slash commands ---------------------------------------------------------
    await ctx.command.transform((editor) => {
      editor.add({
        name: "model-router-routes",
        description: "Print the model router priority table into this session",
        execute: async ({ sessionID }) => {
          const snap = await ensureSnapshot()
          await ctx.session.synthetic({ sessionID, text: renderRoutesText(snap) })
        },
      })
      editor.add({
        name: "model-router-free",
        description: "Switch this session to the best free endpoint",
        execute: async ({ sessionID }) => {
          const best = bestFreeEndpoint(lastGroups)
          if (!best) {
            await ctx.session.synthetic({
              sessionID,
              text: "Model Router: no free/local endpoint available in the current catalog.",
            })
            return
          }
          await ctx.session.switchModel({
            sessionID,
            model: { providerID: best.providerID, id: best.id },
          })
          await ctx.session.synthetic({
            sessionID,
            text: `Model Router: switched to ${best.providerID}/${best.id} (${best.key}, ${formatPriceLabel(best)}).`,
          })
        },
      })
      editor.add({
        name: "model-router-approve",
        description: "Approve (or revoke) pay-as-you-go model routes project-wide",
        execute: async ({ sessionID }) => {
          const value = await setApprovePaid(!approvePaid)
          await ctx.session.synthetic({
            sessionID,
            text: value
              ? "Model Router: pay-as-you-go routes approved and now visible in /models."
              : "Model Router: pay-as-you-go routes hidden again.",
          })
        },
      })
    })

    console.log(
      `[model-router] loaded (keepPerGroup=${opts.keepPerGroup}, approvePaid=${approvePaid}, groups=${lastGroups.length})`,
    )

    return () => {
      controller.abort()
    }
  },
})
