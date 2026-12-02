#!/usr/bin/env bun
/**
 * Autotrain as a remote MCP server (Claude custom connector: web, desktop, mobile).
 *
 *   AUTOTRAIN_ACCESS_TOKEN    required, ≥ 32 chars (openssl rand -hex 32): bearer token + OAuth sign-in secret
 *   GARMIN_PERSONAL_API_KEY   Garmin Personal API key (unless AUTOTRAIN_DEMO=1)
 *   AUTOTRAIN_PUBLIC_URL      https://your-host (recommended; otherwise derived from proxy headers)
 *   AUTOTRAIN_PROFILE         profile file (default /data/profile.json in the Docker image)
 *   AUTOTRAIN_PROFILE_JSON    optional initial profile, used until update_profile writes the file
 *   AUTOTRAIN_ALLOWED_REDIRECT_HOSTS  extra OAuth redirect hosts for non-Claude MCP clients (comma-separated)
 *   PORT                      default 8787
 */
import { Layer, ManagedRuntime } from "effect"
import { demoLayer, LiveLayer, StderrLogger } from "./app/layers.ts"
import { localDate } from "./domain/dates.ts"
import { makeHttpHandler, MIN_ACCESS_TOKEN_LENGTH } from "./http/server.ts"

const env = process.env
const accessToken = env["AUTOTRAIN_ACCESS_TOKEN"] ?? ""
if (accessToken.length < MIN_ACCESS_TOKEN_LENGTH) {
  console.error(`AUTOTRAIN_ACCESS_TOKEN must be set to at least ${MIN_ACCESS_TOKEN_LENGTH} characters, e.g. \`openssl rand -hex 32\`.`)
  process.exit(1)
}
const publicUrl = env["AUTOTRAIN_PUBLIC_URL"]
if (publicUrl !== undefined && publicUrl !== "" && !/^https:\/\/[^/]+$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(publicUrl.replace(/\/+$/, ""))) {
  console.error("AUTOTRAIN_PUBLIC_URL must look like https://your-host (no path).")
  process.exit(1)
}

const demo = env["AUTOTRAIN_DEMO"] === "1"
const app = demo ? demoLayer(localDate(Date.now(), "Asia/Jakarta")) : LiveLayer
const runtime = ManagedRuntime.make(Layer.merge(app, StderrLogger(env["AUTOTRAIN_LOG_LEVEL"])))
try {
  await runtime.runtime()
} catch (e) {
  console.error(`autotrain failed to start: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}

const server = Bun.serve({
  port: Number(env["PORT"] ?? 8787),
  hostname: "0.0.0.0",
  // Bun closes idle connections after 10 s by default; a projection can take longer than that.
  idleTimeout: 120,
  fetch: makeHttpHandler({
    runtime,
    accessToken,
    publicUrl: publicUrl || undefined,
    extraRedirectHosts: (env["AUTOTRAIN_ALLOWED_REDIRECT_HOSTS"] ?? "").split(",").map((h) => h.trim()).filter((h) => h.length > 0),
    log: (line) => console.error(line)
  })
})

const shutdown = async () => {
  await server.stop()
  await runtime.dispose()
  process.exit(0)
}
process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())

console.error(
  `autotrain HTTP MCP server on :${server.port}${demo ? " (DEMO data)" : ""}. ` +
    `Connector URL: ${publicUrl ? `${publicUrl.replace(/\/+$/, "")}/mcp` : "https://<your-host>/mcp"}`
)
