import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  canonicalModelKey,
  groupModels,
  selectKept,
  bestFreeEndpoint,
  flattenEndpoints,
  moveSelection,
  windowRange,
  type ModelCandidate,
} from "../src/grouping.js"

const free = (input = 0, output = 0) => [{ input, output }]
const paid = (input: number, output: number) => [{ input, output }]

function candidate(p: Partial<ModelCandidate> & { providerID: string; id: string }): ModelCandidate {
  return { type: "chat", enabled: true, capabilities: { tools: true }, limit: { context: 200_000 }, ...p }
}

describe("canonicalModelKey", () => {
  it("collides vendor-prefixed and bare IDs", () => {
    assert.equal(canonicalModelKey("openrouter", "anthropic/claude-sonnet-5.5"), "claude-sonnet-5.5")
    assert.equal(canonicalModelKey("anthropic", "claude-sonnet-5.5"), "claude-sonnet-5.5")
    assert.equal(canonicalModelKey("openrouter", "qwen/qwen4-35b-a3b"), "qwen4-35b-a3b")
    assert.equal(canonicalModelKey("openrouter", "deepseek/deepseek-v4.1-flash"), "deepseek-v4.1-flash")
  })

  it("drops unknown publisher segments generically", () => {
    assert.equal(canonicalModelKey("openrouter", "recursive/flint-v1.1:free"), "flint-v1.1")
    assert.equal(canonicalModelKey("openrouter", "baidu/ernie-5.5-flash-preview"), "ernie-5.5-flash-preview")
    assert.equal(canonicalModelKey("openrouter", "liquid/lfm-3-1.7b:free"), "lfm-3-1.7b")
    assert.equal(canonicalModelKey("opencode", "flint-v1.1-free"), "flint-v1.1")
  })

  it("collides free/tee endpoint suffix variants", () => {
    assert.equal(canonicalModelKey("openrouter", "meta/muse-ember-1.1:free"), "muse-ember-1.1")
    assert.equal(canonicalModelKey("opencode", "muse-ember-1.1-free"), "muse-ember-1.1")
    assert.equal(canonicalModelKey("openrouter", "qwen/qwen4-35b-a3b:tee"), "qwen4-35b-a3b")
  })

  it("honors exact overrides", () => {
    const overrides = { "acme/xyz-9000-turbo": "xyz-9000" }
    assert.equal(canonicalModelKey("acme", "xyz-9000-turbo", overrides), "xyz-9000")
  })

  it("keeps distinct models distinct", () => {
    assert.notEqual(
      canonicalModelKey("x", "gemma-small"),
      canonicalModelKey("x", "gemma-small-e4b"),
    )
  })
})

describe("groupModels ranking", () => {
  const candidates: ModelCandidate[] = [
    candidate({ providerID: "openrouter", id: "qwen/qwen4-35b-a3b", cost: paid(0.5, 2) }),
    candidate({ providerID: "opencode-go", id: "qwen4-35b-a3b", cost: paid(0.2, 0.8) }),
    candidate({ providerID: "openrouter", id: "qwen/qwen4-35b-a3b:free", cost: free() }),
    candidate({ providerID: "ollama", id: "qwen4:35b", cost: undefined }),
    candidate({ providerID: "openrouter", id: "some/image-model", type: "image", cost: paid(1, 1) }),
    candidate({ providerID: "openrouter", id: "disabled/model", enabled: false, cost: free() }),
  ]

  it("groups by logical model across providers and skips non-chat/disabled", () => {
    const groups = groupModels(candidates)
    assert.equal(groups.length, 2)
    const qwen = groups.find((g) => g.key === "qwen4-35b-a3b")!
    assert.equal(qwen.endpoints.length, 3)
  })

  it("ranks free first, then Go allowance, then pay-as-you-go", () => {
    const groups = groupModels(candidates)
    const qwen = groups.find((g) => g.key === "qwen4-35b-a3b")!
    assert.deepEqual(
      qwen.endpoints.map((e) => e.providerID),
      ["openrouter", "opencode-go", "openrouter"],
    )
    assert.equal(qwen.endpoints[0]!.free, true)
    assert.equal(qwen.endpoints[0]!.tier, 0)
    assert.equal(qwen.endpoints[1]!.tier, 1)
    assert.equal(qwen.endpoints[2]!.tier, 2)
    assert.deepEqual(qwen.endpoints.map((e) => e.rank), [1, 2, 3])
  })

  it("marks pay-as-you-go as ask until approved, deny at tier 3", () => {
    const groups = groupModels(candidates)
    const qwen = groups.find((g) => g.key === "qwen4-35b-a3b")!
    assert.equal(qwen.endpoints[2]!.approval, "ask")

    const approved = groupModels(candidates, {}, { approvePaid: true })
    assert.equal(approved.find((g) => g.key === "qwen4-35b-a3b")!.endpoints[2]!.approval, "auto")

    const blocked = groupModels(candidates, { providerTiers: { openrouter: 3 } })
    const blockedQwen = blocked.find((g) => g.key === "qwen4-35b-a3b")!
    assert.ok(blockedQwen.endpoints.filter((e) => e.providerID === "openrouter").every((e) => e.approval === "deny"))
    assert.equal(blockedQwen.endpoints[0]!.providerID, "opencode-go")
  })

  it("treats local providers as tier 0 even without pricing", () => {
    const groups = groupModels([candidate({ providerID: "ollama", id: "llama3.1", cost: undefined })])
    assert.equal(groups[0]!.endpoints[0]!.tier, 0)
    assert.equal(groups[0]!.endpoints[0]!.priceScore, Number.POSITIVE_INFINITY)
  })
})

describe("selectKept", () => {
  it("keeps top N approved endpoints and removes the rest", () => {
    const candidates: ModelCandidate[] = [
      candidate({ providerID: "openrouter", id: "model-a:free", cost: free() }),
      candidate({ providerID: "opencode-go", id: "model-a", cost: paid(1, 4) }),
      candidate({ providerID: "openrouter", id: "model-a", cost: paid(2, 9) }),
      candidate({ providerID: "openrouter", id: "model-b", cost: paid(3, 12) }),
    ]
    const groups = groupModels(candidates)
    const { kept, removed } = selectKept(groups, { keepPerGroup: 2 })
    // model-a: free + go kept; pay-as-you-go removed (over keep count and ask-tier)
    assert.equal(kept.filter((e) => e.key === "model-a").length, 2)
    assert.equal(removed.filter((e) => e.key === "model-a").length, 1)
    // model-b: only endpoint is ask-tier, so nothing kept without approval
    assert.equal(kept.filter((e) => e.key === "model-b").length, 0)
    assert.equal(removed.filter((e) => e.key === "model-b").length, 1)

    const approved = selectKept(groupModels(candidates, {}, { approvePaid: true }), { keepPerGroup: 2 })
    assert.equal(approved.kept.filter((e) => e.key === "model-b").length, 1)
  })
})

describe("dashboard navigation helpers", () => {
  const groups = groupModels([
    candidate({ providerID: "openrouter", id: "b/model:free", cost: free() }),
    candidate({ providerID: "openrouter", id: "a/model:free", cost: free() }),
    candidate({ providerID: "openrouter", id: "a/model", cost: paid(1, 1) }),
  ])

  it("flattens in group order with ranked endpoints first", () => {
    const flat = flattenEndpoints(groups)
    assert.equal(flat.length, 3)
    assert.equal(flat[0]!.key, "model")
    assert.equal(flat[0]!.rank, 1)
  })

  it("clamps selection movement like a stock list", () => {
    assert.equal(moveSelection(0, -1, 10), 0)
    assert.equal(moveSelection(0, 1, 10), 1)
    assert.equal(moveSelection(9, 1, 10), 9)
    assert.equal(moveSelection(9, -10, 10), 0)
    assert.equal(moveSelection(5, 10, 3), 2)
    assert.equal(moveSelection(0, 1, 0), 0)
  })

  it("windows around the selection", () => {
    assert.deepEqual(windowRange(0, 100, 10), { start: 0, end: 10 })
    assert.deepEqual(windowRange(50, 100, 10), { start: 45, end: 55 })
    assert.deepEqual(windowRange(99, 100, 10), { start: 90, end: 100 })
    assert.deepEqual(windowRange(0, 5, 10), { start: 0, end: 5 })
    assert.deepEqual(windowRange(0, 0, 10), { start: 0, end: 0 })
  })
})

describe("bestFreeEndpoint", () => {
  it("prefers a free tool-capable endpoint", () => {
    const groups = groupModels([
      candidate({ providerID: "openrouter", id: "x/big-paid", cost: paid(5, 25) }),
      candidate({ providerID: "openrouter", id: "x/small-free:free", cost: free() }),
    ])
    const best = bestFreeEndpoint(groups)
    assert.equal(best?.id, "x/small-free:free")
  })
})
