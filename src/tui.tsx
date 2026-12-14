import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { ModelRouterRpc } from "./rpc.js"
import { formatPriceLabel } from "./grouping.js"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"

interface SnapshotEndpoint {
  providerID: string
  id: string
  name?: string
  key?: string
  rank?: number
  tier?: number
  approval?: string
  free?: boolean
  priceLabel?: string
  cost?: { input?: number; output?: number }[]
  context?: number | null
  limit?: { context?: number }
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

interface PanelProps {
  panel: {
    name: string
    sessionID: string
    focus: () => unknown
    close: () => unknown
    toggleFullscreen: () => unknown
  }
}

function locOf(context: any) {
  try {
    return context.location ?? context.data?.location?.default()
  } catch {
    return undefined
  }
}

let cacheValue: Snapshot | undefined
let cacheAt = 0
let cacheError = ""
let shownError = ""
let pending: Promise<Snapshot | undefined> | null = null

async function fetchSnapshot(context: any, force = false): Promise<Snapshot | undefined> {
  if (!force && Date.now() - cacheAt < 10_000 && (cacheValue || cacheError)) {
    return cacheValue
  }
  if (!force && pending) return pending
  pending = fetchSnapshotUncached(context).finally(() => {
    pending = null
  })
  return pending
}

async function fetchSnapshotUncached(context: any): Promise<Snapshot | undefined> {
  try {
    const rpc: any = context.client.rpc(ModelRouterRpc)
    const loc = locOf(context)
    const result: any = await rpc.getSnapshot({}, loc ? { location: loc } : undefined)
    const snap = result?.data ?? result
    if (snap && Array.isArray(snap.groups)) {
      cacheValue = snap as Snapshot
      cacheAt = Date.now()
      cacheError = ""
      return cacheValue
    }
    cacheError = "unexpected snapshot shape"
  } catch (error: any) {
    cacheError = String(error?.message ?? error?.type ?? error ?? "rpc failed").slice(0, 160)
  }
  cacheAt = Date.now()
  return cacheValue
}

function endpointLine(e: SnapshotEndpoint): string {
  const running = e as unknown as Parameters<typeof formatPriceLabel>[0]
  const price = e.priceLabel ?? formatPriceLabel(running)
  const contextSize = e.context ?? e.limit?.context
  const ctx = contextSize ? `${Math.round(contextSize / 1000)}k` : "ctx?"
  const label = e.name && e.name !== e.id ? ` — ${e.name}` : ""
  return `  P${e.rank ?? "?"} ${e.providerID}/${e.id}${label} · ${price} · tier ${e.tier ?? "?"} (${e.approval ?? "?"}) · ${ctx}`
}

function currentRouteLabel(snap: Snapshot | undefined, providerID?: string, modelID?: string): string {
  if (!providerID || !modelID) return "router: no model selected"
  if (!snap) return `router: ${providerID}/${modelID}`
  for (const group of snap.groups) {
    const hit = group.endpoints.find((e) => e.providerID === providerID && e.id === modelID)
    if (hit) {
      return `router: ${group.key} via ${providerID} (P${hit.rank ?? "?"}, ${hit.approval ?? "?"})`
    }
  }
  return `router: ${providerID}/${modelID} (ungrouped)`
}

function FooterStatus() {
  const context = usePlugin()
  const [snap, setSnap] = createSignal<Snapshot | undefined>(undefined)

  onMount(async () => {
    const initial = await fetchSnapshot(context)
    setSnap(initial)
    if (!initial && cacheError && cacheError !== shownError) {
      shownError = cacheError
      context.ui.toast.show({
        title: "Model Router",
        message: `Snapshot unavailable: ${cacheError}`,
        variant: "warning",
      })
    }
    const rpc: any = (context.client as any).rpc(ModelRouterRpc)
    const off = rpc.events?.on?.("updated", async () => {
      setSnap(await fetchSnapshot(context, true))
    })
    onCleanup(() => off?.())
  })

  return (
    <text>
      {currentRouteLabel(snap(), context.ui.model.current()?.providerID, context.ui.model.current()?.modelID)}
    </text>
  )
}

function Dashboard(props: PanelProps) {
  const context = usePlugin()
  const [snap, setSnap] = createSignal<Snapshot | undefined>(undefined)
  const [error, setError] = createSignal("")

  const refresh = async () => {
    const next = await fetchSnapshot(context, true)
    if (next) {
      setSnap(next)
      setError("")
    } else {
      setError("Router server part unreachable — snapshot unavailable.")
    }
  }

  const toggleApprove = async () => {
    const current = snap()
    if (!current) return
    const rpc: any = (context.client as any).rpc(ModelRouterRpc)
    if (!current.approvePaid) {
      const ok = await context.ui.dialog.confirm({
        title: "Approve pay-as-you-go routes?",
        message:
          "Tier 2 (paid) endpoints will become visible/selectable in the model picker. " +
          "They can still be saved as a session default, so review before approving.",
        label: { confirm: "Approve", cancel: "Cancel" },
      })
      if (!ok) return
    }
    try {
      const loc = locOf(context)
      const result: any = await rpc.setApprovePaid(
        { value: !current.approvePaid },
        loc ? { location: loc } : undefined,
      )
      const value = result?.data?.approvePaid ?? result?.approvePaid ?? !current.approvePaid
      context.ui.toast.show({
        title: "Model Router",
        message: value ? "Paid routes approved" : "Paid routes hidden again",
        variant: "success",
      })
      await refresh()
    } catch {
      context.ui.toast.show({ title: "Model Router", message: "Approval update failed", variant: "error" })
    }
  }

  onMount(async () => {
    await refresh()
    const rpc: any = (context.client as any).rpc(ModelRouterRpc)
    const off = rpc.events?.on?.("updated", () => void refresh())
    onCleanup(() => off?.())
  })

  context.keymap.layer(() => ({
    commands: [
      {
        id: "model-router.panel.approve",
        title: "Toggle paid-route approval",
        bind: "a",
        run: () => void toggleApprove(),
      },
      {
        id: "model-router.panel.refresh",
        title: "Refresh routes",
        bind: "r",
        run: () => void refresh(),
      },
      {
        id: "model-router.panel.fullscreen",
        title: "Toggle fullscreen",
        bind: "f",
        run: () => {
          props.panel.toggleFullscreen()
        },
      },
    ],
  }))

  const lines = () => {
    const s = snap()
    if (error()) return [error()]
    if (!s) return ["Loading routes…"]
    const out: string[] = [
      `Model Router — ${s.groups.length} logical models · paid routes ${s.approvePaid ? "APPROVED" : "hidden"} · updated ${s.updatedAt}`,
      "Keys: a = approve/revoke paid · r = refresh · f = fullscreen",
      "",
    ]
    for (const group of s.groups.slice(0, 40)) {
      out.push(group.key)
      for (const e of group.endpoints) out.push(endpointLine(e))
      out.push("")
    }
    if (s.groups.length > 40) out.push(`…and ${s.groups.length - 40} more groups (use /models to switch models)`)
    return out
  }

  return (
    <box flexDirection="column">
      <For each={lines()}>{(line) => <text>{line || " "}</text>}</For>
      <Show when={snap()}>
        <text>{`Default: ${snap()!.defaultModel ? `${snap()!.defaultModel!.providerID}/${snap()!.defaultModel!.id}` : "none reported"}`}</text>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "model-router.tui",
  setup(context) {
    const stops: Array<() => void> = []

    stops.push(
      context.ui.slot({ append: "prompt.footer.status", render: () => <FooterStatus /> }),
    )
    stops.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) => (
          <Show when={panel.name === "model-router.dashboard"}>
            <Dashboard panel={panel} />
          </Show>
        ),
      }),
    )

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "model-router.open",
          title: "Open model router dashboard",
          group: "Model Router",
          palette: true,
          slash: { name: "model-router" },
          suggested: true,
          run: () => {
            const opened = context.ui.panel.open("model-router.dashboard")
            if (!opened) {
              context.ui.toast.show({
                title: "Model Router",
                message: "Open the dashboard from inside a session",
                variant: "warning",
              })
            }
          },
        },
        {
          id: "model-router.approve",
          title: "Approve paid routes (model router)",
          group: "Model Router",
          palette: true,
          slash: { name: "model-router-paid" },
          run: async () => {
            const rpc: any = (context.client as any).rpc(ModelRouterRpc)
            const snap = await fetchSnapshot(context, true)
            const loc = locOf(context)
            const locArg = loc ? { location: loc } : undefined
            if (!snap) {
              context.ui.toast.show({
                title: "Model Router",
                message: `Snapshot unavailable: ${cacheError || "unknown error"}`,
                variant: "error",
              })
              return
            }
            if (snap.approvePaid) {
              await rpc.setApprovePaid({ value: false }, locArg)
              context.ui.toast.show({ message: "Paid routes hidden again", variant: "success" })
              return
            }
            const ok = await context.ui.dialog.confirm({
              title: "Approve pay-as-you-go routes?",
              message: "Tier 2 endpoints will become visible/selectable in /models.",
              label: { confirm: "Approve", cancel: "Cancel" },
            })
            if (ok) {
              await rpc.setApprovePaid({ value: true }, locArg)
              context.ui.toast.show({ message: "Paid routes approved", variant: "success" })
            }
          },
        },
      ],
      bindings: ["model-router.open", "model-router.approve"],
    }))

    return () => {
      for (const stop of stops) stop()
    }
  },
})
