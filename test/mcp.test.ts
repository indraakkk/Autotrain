import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { ManagedRuntime } from "effect"
import { demoLayer } from "../src/app/layers.ts"
import { createMcpServer } from "../src/mcp/server.ts"
import { d } from "./helpers.ts"

const runtime = ManagedRuntime.make(demoLayer(d("2026-12-02")))
const server = createMcpServer(runtime)
const client = new Client({ name: "test", version: "0.0.0" })

beforeAll(async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
})
afterAll(async () => {
  await client.close()
  await runtime.dispose()
})

const text = (r: any) => (r.content as Array<{ type: string; text: string }>)[0]!.text

describe("MCP protocol", () => {
  test("advertises ten tools; only update_profile writes (to the profile, never Garmin)", async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      "athlete_profile",
      "garmin_activities",
      "garmin_activity",
      "garmin_get",
      "garmin_wellness",
      "plan_season",
      "plan_week",
      "project_race",
      "training_load",
      "update_profile"
    ])
    const writers = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name)
    expect(writers).toEqual(["update_profile"])
    expect(tools.find((t) => t.name === "update_profile")!.annotations?.openWorldHint).toBe(false)
    expect(client.getInstructions()).toContain("deterministic")
  })

  test("tools/call returns JSON text", async () => {
    const r = await client.callTool({ name: "project_race", arguments: { asOf: "2026-12-02" } })
    expect(r.isError).toBeFalsy()
    expect(JSON.parse(text(r)).summary).toContain("likely")
  })

  test("bad arguments and unknown tools come back as tool errors, not protocol errors", async () => {
    const bad = await client.callTool({ name: "plan_week", arguments: { longRunDay: "FUNDAY" } })
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain("Invalid arguments for plan_week")
    const unknown = await client.callTool({ name: "nope", arguments: {} })
    expect(unknown.isError).toBe(true)
  })
})
