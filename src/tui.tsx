import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { ModelRouterRpc } from "./rpc.js"
import { formatPriceLabel, moveSelection, windowRange } from "./grouping.js"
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
  const [selected, setSelected] = createSignal(0)
  let selectionInit = false

  type Row = { group: string; e: SnapshotEndpoint }
  const rowsFor = (s: Snapshot): Row[] =>
    s.groups.flatMap((g) => g.endpoints.map((e) => ({ group: g.key, e })))
  const rows = (): Row[] => {
    const s = snap()
    return s ? rowsFor(s) : []
  }
  const selectedIndex = () => moveSelection(selected(), 0, rows().length)

  const ensureSelection = (s: Snapshot) => {
    if (selectionInit) return
    selectionInit = true
    const current = context.ui.model.current()
    const idx = current
      ? rowsFor(s).findIndex(
          (r) => r.e.providerID === current.providerID && r.e.id === current.modelID,
        )
      : -1
    setSelected(idx >= 0 ? idx : 0)
  }

  const moveBy = (delta: number) => {
    setSelected(moveSelection(selected(), delta, rows().length))
  }

  const refresh = async () => {
    const next = await fetchSnapshot(context, true)
    if (next) {
      setSnap(next)
      setError("")
      ensureSelection(next)
    } else {
      setError("Router server part unreachable — snapshot unavailable.")
    }
  }

  const toggleApprove = async (): Promise<boolean> => {
    const current = snap()
    if (!current) return false
    const rpc: any = (context.client as any).rpc(ModelRouterRpc)
    if (!current.approvePaid) {
      const ok = await context.ui.dialog.confirm({
        title: "Approve pay-as-you-go routes?",
        message:
          "Tier 2 (paid) endpoints will become visible/selectable in the model picker. " +
          "They can still be saved as a session default, so review before approving.",
        label: { confirm: "Approve", cancel: "Cancel" },
      })
      if (!ok) return false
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
      return value
    } catch {
      context.ui.toast.show({ title: "Model Router", message: "Approval update failed", variant: "error" })
      return false
    }
  }

  const pinSelected = async () => {
    const row = rows()[selectedIndex()]
    if (!row) return
    const rpc: any = (context.client as any).rpc(ModelRouterRpc)
    const loc = locOf(context)
    const locArg = loc ? { location: loc } : undefined
    const pin = () =>
      rpc.pinModel(
        { sessionID: props.panel.sessionID, providerID: row.e.providerID, id: row.e.id },
        locArg,
      )
    try {
      await pin()
      context.ui.toast.show({
        title: "Model Router",
        message: `Switched to ${row.e.providerID}/${row.e.id}`,
        variant: "success",
      })
      await refresh()
    } catch (error: any) {
      if (error?.type === "approval_required") {
        const approved = await toggleApprove()
        if (!approved) return
        try {
          await pin()
          context.ui.toast.show({
            title: "Model Router",
            message: `Switched to ${row.e.providerID}/${row.e.id}`,
            variant: "success",
          })
          await refresh()
        } catch (retryError: any) {
          context.ui.toast.show({
            title: "Model Router",
            message: `Switch failed: ${retryError?.message ?? retryError?.type ?? "unknown"}`,
            variant: "error",
          })
        }
        return
      }
      context.ui.toast.show({
        title: "Model Router",
        message: `Switch failed: ${error?.message ?? error?.type ?? "unknown"}`,
        variant: "error",
      })
    }
  }

  onMount(async () => {
    try {
      props.panel.focus()
    } catch {
      // Host may already own focus; the keymap layer still applies.
    }
    await refresh()
    const rpc: any = (context.client as any).rpc(ModelRouterRpc)
    const off = rpc.events?.on?.("updated", () => void refresh())
    onCleanup(() => off?.())
  })

  // Mirror stock dialog navigation: up/down (also ctrl+p/ctrl+n, j/k),
  // page up/down, home/end, enter to select.
  context.keymap.layer(() => ({
    priority: 50,
    commands: [
      { id: "model-router.panel.prev", title: "Previous endpoint", bind: "up", run: () => moveBy(-1) },
      { id: "model-router.panel.prev2", title: "Previous endpoint", bind: "ctrl+p", run: () => moveBy(-1) },
      { id: "model-router.panel.prev3", title: "Previous endpoint", bind: "k", run: () => moveBy(-1) },
      { id: "model-router.panel.next", title: "Next endpoint", bind: "down", run: () => moveBy(1) },
      { id: "model-router.panel.next2", title: "Next endpoint", bind: "ctrl+n", run: () => moveBy(1) },
      { id: "model-router.panel.next3", title: "Next endpoint", bind: "j", run: () => moveBy(1) },
      { id: "model-router.panel.page-up", title: "Page up", bind: "pageup", run: () => moveBy(-10) },
      { id: "model-router.panel.page-down", title: "Page down", bind: "pagedown", run: () => moveBy(10) },
      {
        id: "model-router.panel.home",
        title: "First endpoint",
        bind: "home",
        run: () => setSelected(0),
      },
      {
        id: "model-router.panel.end",
        title: "Last endpoint",
        bind: "end",
        run: () => setSelected(Math.max(0, rows().length - 1)),
      },
      {
        id: "model-router.panel.select",
        title: "Switch session to selected endpoint",
        bind: "return",
        run: () => void pinSelected(),
      },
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
    const all = rowsFor(s)
    const sel = moveSelection(selected(), 0, all.length)
    const { start, end } = windowRange(sel, all.length, 28)
    const out: string[] = [
      `Model Router — ${s.groups.length} logical models · ${all.length} endpoints · paid routes ${s.approvePaid ? "APPROVED" : "hidden"} · updated ${s.updatedAt}`,
      "Up/Down (j/k, Ctrl+P/N) move · PgUp/PgDn · Home/End · Enter switch · a approve · r refresh · f fullscreen",
      `Selected ${all.length > 0 ? sel + 1 : 0}/${all.length}${start > 0 || end < all.length ? ` · showing ${start + 1}-${end}` : ""}`,
      "",
    ]
    let lastGroup = ""
    for (let i = start; i < end; i++) {
      const row = all[i]!
      if (row.group !== lastGroup) {
        out.push(row.group)
        lastGroup = row.group
      }
      out.push(`${i === sel ? "›" : " "} ${endpointLine(row.e)}`)
    }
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
