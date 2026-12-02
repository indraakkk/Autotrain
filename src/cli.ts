#!/usr/bin/env bun
/**
 * Run any tool from a terminal and print its JSON, e.g.
 *
 *   bun run src/cli.ts list
 *   bun run src/cli.ts plan_week --demo
 *   bun run src/cli.ts project_race '{"asOf":"2026-12-02"}'
 *
 * Uses the same layers as the MCP server, so output is identical to what Claude receives.
 */
import { Effect, Layer, ManagedRuntime } from "effect"
import { demoLayer, LiveLayer, StderrLogger } from "./app/layers.ts"
import { TOOLS } from "./app/tools.ts"
import { localDate } from "./domain/dates.ts"
import { listTools, toCallToolResult } from "./mcp/server.ts"

const args = process.argv.slice(2).filter((a) => a !== "--demo")
const demo = process.env["AUTOTRAIN_DEMO"] === "1" || process.argv.includes("--demo")
const [name, json] = args

if (name === undefined || name === "list" || name === "--help") {
  for (const t of listTools(TOOLS)) console.log(`${t.name.padEnd(18)} ${t.title}`)
  console.log("\nUsage: bun run src/cli.ts <tool> ['{json args}'] [--demo]")
  process.exit(0)
}
const tool = TOOLS.find((t) => t.name === name)
if (tool === undefined) {
  console.error(`Unknown tool ${name}. Run "bun run src/cli.ts list".`)
  process.exit(2)
}
let parsed: unknown = {}
try {
  parsed = json === undefined ? {} : JSON.parse(json)
} catch {
  console.error("Arguments must be a JSON object, e.g. '{\"weekStart\":\"2026-12-07\"}'")
  process.exit(2)
}

const app = demo ? demoLayer(localDate(Date.now(), "Asia/Jakarta")) : LiveLayer
const runtime = ManagedRuntime.make(Layer.merge(app, StderrLogger(process.env["AUTOTRAIN_LOG_LEVEL"])))
const result = toCallToolResult(await runtime.runPromiseExit(Effect.suspend(() => tool.call(parsed))))
await runtime.dispose()
const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")
if (result.isError) {
  console.error(text)
  process.exit(1)
}
console.log(text)
