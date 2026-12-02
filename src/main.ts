#!/usr/bin/env bun
/**
 * Autotrain MCP server over stdio (Claude Desktop / Claude Code).
 *
 *   GARMIN_PERSONAL_API_KEY   Personal API key from Garmin Connect (required for live data)
 *   AUTOTRAIN_PROFILE         profile JSON path (default ~/.autotrain/profile.json)
 *   AUTOTRAIN_DEMO=1          serve a synthetic Garmin account instead (no key needed)
 *   AUTOTRAIN_LOG_LEVEL       debug | info | warning | error (stderr)
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { Layer, ManagedRuntime } from "effect"
import { demoLayer, LiveLayer, StderrLogger } from "./app/layers.ts"
import { localDate } from "./domain/dates.ts"
import { createMcpServer } from "./mcp/server.ts"

const demo = process.env["AUTOTRAIN_DEMO"] === "1" || process.argv.includes("--demo")
const app = demo ? demoLayer(localDate(Date.now(), "Asia/Jakarta")) : LiveLayer
const runtime = ManagedRuntime.make(Layer.merge(app, StderrLogger(process.env["AUTOTRAIN_LOG_LEVEL"])))

try {
  await runtime.runtime()
} catch (e) {
  console.error(`autotrain failed to start: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}

const server = createMcpServer(runtime)
let closing = false
const shutdown = async () => {
  if (closing) return
  closing = true
  await server.close().catch(() => undefined)
  await runtime.dispose()
  process.exit(0)
}
server.onclose = () => void shutdown()
process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())

await server.connect(new StdioServerTransport())
console.error(`autotrain MCP server ready on stdio${demo ? " (DEMO data, not your Garmin account)" : ""}`)
