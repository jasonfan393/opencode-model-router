import { Rpc } from "@opencode/plugin/rpc"

/**
 * Snapshot offered to the TUI part. Group/endpoint entries are plain JSON
 * objects produced by the grouping module; the schema intentionally keeps
 * only the top-level shape strict so catalog fields can evolve upstream.
 */
const endpointSchema = { type: "object" } as const
const groupSchema = {
  type: "object",
  properties: {
    key: { type: "string" },
    endpoints: { type: "array", items: endpointSchema },
  },
  required: ["key", "endpoints"],
  additionalProperties: false,
} as const

const snapshotSchema = {
  type: "object",
  properties: {
    groups: { type: "array", items: groupSchema },
    approvePaid: { type: "boolean" },
    updatedAt: { type: "string" },
    defaultModel: {
      type: ["object", "null"],
      properties: {
        providerID: { type: "string" },
        id: { type: "string" },
      },
      required: ["providerID", "id"],
      additionalProperties: false,
    },
  },
  required: ["groups", "approvePaid", "updatedAt"],
  additionalProperties: false,
} as const

export const ModelRouterRpc = Rpc.define({
  id: "model-router",
  methods: {
    getSnapshot: {
      input: { type: "object", additionalProperties: false },
      output: snapshotSchema,
    },
    setApprovePaid: {
      input: {
        type: "object",
        properties: { value: { type: "boolean" } },
        required: ["value"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { approvePaid: { type: "boolean" } },
        required: ["approvePaid"],
        additionalProperties: false,
      },
    },
    refresh: {
      input: { type: "object", additionalProperties: false },
      output: snapshotSchema,
    },
    pinModel: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          providerID: { type: "string" },
          id: { type: "string" },
        },
        required: ["sessionID", "providerID", "id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          providerID: { type: "string" },
          id: { type: "string" },
        },
        required: ["providerID", "id"],
        additionalProperties: false,
      },
      errors: {
        approval_required: {
          type: "object",
          properties: {
            providerID: { type: "string" },
            id: { type: "string" },
          },
          required: ["providerID", "id"],
          additionalProperties: false,
        },
        not_found: {
          type: "object",
          properties: {
            providerID: { type: "string" },
            id: { type: "string" },
          },
          required: ["providerID", "id"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
})
