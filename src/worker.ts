/**
 * Autotrain on Cloudflare Workers: the same HTTP/OAuth handler and tools as src/http.ts.
 *
 *   request ──▶ handler (built once per isolate: OAuth state, rate limits)
 *           ──▶ /mcp: fresh Effect runtime for this request ──▶ tools ──▶ dispose
 *
 * Workers forbid one request from waiting on I/O that another request started, so the Effect runtime
 * (HTTP client, response cache, request gate) is per request. Only plain data outlives a request:
 * the Garmin access token (GarminTokenCache) and the OAuth single-use/rate-limit maps, per isolate.
 *
 * Bindings (wrangler.jsonc + `wrangler secret put`):
 *   AUTOTRAIN_ACCESS_TOKEN    secret, ≥ 32 chars: bearer token + OAuth sign-in secret
 *   GARMIN_PERSONAL_API_KEY   secret (not needed with AUTOTRAIN_DEMO=1)
 *   AUTOTRAIN_KV              KV namespace holding the athlete profile
 *   AUTOTRAIN_PUBLIC_URL, AUTOTRAIN_PROFILE_JSON, AUTOTRAIN_ALLOWED_REDIRECT_HOSTS, AUTOTRAIN_LOG_LEVEL, AUTOTRAIN_DEMO
 */
import { FetchHttpClient } from "@effect/platform"
import { ConfigProvider, Layer, ManagedRuntime } from "effect"
import { appLayer, demoLeaves, StderrLogger } from "./app/layers.ts"
import { type KvLike, ProfileStore } from "./app/profile.ts"
import { localDate } from "./domain/dates.ts"
import { GarminConfig, GarminTokenCache } from "./garmin/client.ts"
import { type AppRuntime, makeHttpHandler, MIN_ACCESS_TOKEN_LENGTH } from "./http/server.ts"

export interface Env {
  readonly AUTOTRAIN_ACCESS_TOKEN?: string
  readonly GARMIN_PERSONAL_API_KEY?: string
  readonly AUTOTRAIN_PUBLIC_URL?: string
  readonly AUTOTRAIN_PROFILE_JSON?: string
  readonly AUTOTRAIN_ALLOWED_REDIRECT_HOSTS?: string
  readonly AUTOTRAIN_LOG_LEVEL?: string
  readonly AUTOTRAIN_DEMO?: string
  readonly AUTOTRAIN_KV?: KvLike
}

/** Plain data that may outlive a request: the Garmin access token. */
const tokenCache = GarminTokenCache.make()

const parseSeed = (json: string | undefined): unknown => {
  if (json === undefined || json.trim() === "") return undefined
  try {
    return JSON.parse(json) as unknown
  } catch {
    return json // decoding it reports "not valid JSON"-style schema errors with the source named
  }
}

/** The app layer for one request, configured from the Worker's bindings. */
export const workerLayer = (env: Env) => {
  const strings = new Map(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"))
  const config = Layer.setConfigProvider(ConfigProvider.fromMap(strings))
  if (env.AUTOTRAIN_DEMO === "1") {
    const demo = demoLeaves(localDate(Date.now(), "Asia/Jakarta"))
    return appLayer({
      config: demo.config,
      http: demo.http,
      profile: ProfileStore.kv(env.AUTOTRAIN_KV, demo.profileSeed, "demo-profile"),
      tokenCache
    }).pipe(Layer.merge(StderrLogger(env.AUTOTRAIN_LOG_LEVEL)))
  }
  return appLayer({
    config: GarminConfig.layer.pipe(Layer.provide(config)),
    http: FetchHttpClient.layer,
    profile: ProfileStore.kv(env.AUTOTRAIN_KV, parseSeed(env.AUTOTRAIN_PROFILE_JSON)),
    tokenCache
  }).pipe(Layer.merge(StderrLogger(env.AUTOTRAIN_LOG_LEVEL)))
}

const misconfigured = (message: string) =>
  new Response(JSON.stringify({ error: "server_misconfigured", error_description: message }), {
    status: 500,
    headers: { "content-type": "application/json" }
  })

/**
 * One handler per bindings object. Workers pass the same `env` to every request in an isolate, so this
 * keeps OAuth single-use and rate-limit state for the isolate's lifetime; a different `env` gets its own.
 */
const handlers = new WeakMap<Env, (req: Request) => Promise<Response>>()

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const accessToken = env.AUTOTRAIN_ACCESS_TOKEN ?? ""
    if (accessToken.length < MIN_ACCESS_TOKEN_LENGTH) {
      return misconfigured(
        `Set the AUTOTRAIN_ACCESS_TOKEN secret (≥ ${MIN_ACCESS_TOKEN_LENGTH} chars): wrangler secret put AUTOTRAIN_ACCESS_TOKEN`
      )
    }
    let handler = handlers.get(env)
    if (handler === undefined) {
      handler = makeHttpHandler({
        accessToken,
        publicUrl: env.AUTOTRAIN_PUBLIC_URL || undefined,
        extraRedirectHosts: (env.AUTOTRAIN_ALLOWED_REDIRECT_HOSTS ?? "").split(",").map((h) => h.trim()).filter((h) => h !== ""),
        log: (line) => console.log(line),
        useRuntime: async (f) => {
          const runtime: AppRuntime = ManagedRuntime.make(workerLayer(env))
          try {
            return await f(runtime)
          } finally {
            await runtime.dispose()
          }
        }
      })
      handlers.set(env, handler)
    }
    return handler(request)
  }
}
