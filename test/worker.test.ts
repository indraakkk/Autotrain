import { HttpClient, HttpClientResponse } from "@effect/platform"
import { describe, expect, test } from "bun:test"
import { Duration, Effect, Layer, Option, Redacted, Schema } from "effect"
import { ProfileStore } from "../src/app/profile.ts"
import { DEFAULT_BASE_URL, GarminClient, GarminConfig, GarminTokenCache } from "../src/garmin/client.ts"
import { fakeJwt } from "../src/garmin/demo.ts"
import worker, { type Env } from "../src/worker.ts"
import { d } from "./helpers.ts"

/** In-memory stand-in for a Cloudflare KV namespace. */
const fakeKv = () => {
  const data = new Map<string, string>()
  return { data, get: async (k: string) => data.get(k) ?? null, put: async (k: string, v: string) => void data.set(k, v) }
}

const SECRET = "worker-test-secret-".padEnd(48, "x")
const kv = fakeKv()
const env: Env = { AUTOTRAIN_ACCESS_TOKEN: SECRET, AUTOTRAIN_DEMO: "1", AUTOTRAIN_KV: kv }
const BASE = "https://autotrain.example.workers.dev"

const mcp = (body: unknown, e: Env = env) =>
  worker.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body)
    }),
    e
  )

const callTool = async (name: string, args: Record<string, unknown>) => {
  const res = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  const json = (await res.json()) as any
  return { status: res.status, isError: json.result?.isError === true, body: JSON.parse(json.result.content[0].text) }
}

describe("Cloudflare Worker entry", () => {
  test("refuses to serve without a strong AUTOTRAIN_ACCESS_TOKEN, and says how to fix it", async () => {
    const res = await worker.fetch(new Request(`${BASE}/healthz`), { ...env, AUTOTRAIN_ACCESS_TOKEN: "short" })
    expect(res.status).toBe(500)
    expect(await res.text()).toContain("wrangler secret put AUTOTRAIN_ACCESS_TOKEN")
  })

  test("serves health, OAuth metadata (issuer from the request URL) and rejects anonymous MCP", async () => {
    expect(await (await worker.fetch(new Request(`${BASE}/healthz`), env)).text()).toBe("ok")
    const as = (await (await worker.fetch(new Request(`${BASE}/.well-known/oauth-authorization-server`), env)).json()) as any
    expect(as.issuer).toBe(BASE)
    const anon = await worker.fetch(new Request(`${BASE}/mcp`, { method: "POST", body: "{}" }), env)
    expect(anon.status).toBe(401)
  })

  test("runs tools on a per-request runtime", async () => {
    const r = await callTool("plan_week", { asOf: "2026-12-02", weekStart: "2026-12-14" })
    expect(r.status).toBe(200)
    expect(r.isError).toBe(false)
    expect(r.body.days.length).toBe(7)
  })

  test("profile edits persist in KV across requests", async () => {
    const goal = { name: "KV Goal 60K", date: "2027-08-01", distanceKm: 60, elevationGainM: 3000, goalTime: "13:00" }
    const saved = await callTool("update_profile", { goalRace: goal })
    expect(saved.isError).toBe(false)
    expect(kv.data.has("demo-profile")).toBe(true)
    const profile = await callTool("athlete_profile", { asOf: "2026-12-02" })
    expect(profile.body.profile.source).toBe("kv")
    expect(profile.body.goalRace.name).toBe("KV Goal 60K")
  })

  test("without a KV binding, profile reads use the seed and saves explain the missing binding", async () => {
    const noKv: Env = { AUTOTRAIN_ACCESS_TOKEN: SECRET, AUTOTRAIN_DEMO: "1" }
    const res = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_profile", arguments: { startingWeeklyHours: 5 } } }, noKv)
    const json = (await res.json()) as any
    expect(json.result.isError).toBe(true)
    expect(json.result.content[0].text).toContain("AUTOTRAIN_KV")
  })
})

describe("ProfileStore.kv", () => {
  const run = <A>(layer: Layer.Layer<ProfileStore>, f: (s: ProfileStore["Type"]) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.flatMap(ProfileStore, f).pipe(Effect.provide(layer)) as Effect.Effect<A>)

  test("empty, seeded, saved, and corrupted states", async () => {
    const store = fakeKv()
    expect((await run(ProfileStore.kv(store), (s) => s.load)).source).toBe("none")
    const seed = { goalRace: { name: "Seed", date: "2027-05-01", distanceKm: 42, elevationGainM: 1000 } }
    expect((await run(ProfileStore.kv(store, seed), (s) => s.load)).profile.goalRace?.name).toBe("Seed")
    await run(ProfileStore.kv(store, seed), (s) =>
      s.save({ pastRaces: [{ name: "Saved", date: d("2026-05-01"), distanceKm: 30, elevationGainM: 1500, finishTime: 330 }] }))
    expect(JSON.parse(store.data.get("profile")!).pastRaces[0].finishTime).toBe("5:30")
    const loaded = await run(ProfileStore.kv(store, seed), (s) => s.load)
    expect(loaded.source).toBe("kv")
    expect(loaded.profile.goalRace).toBeUndefined()
    store.data.set("profile", "{not json")
    const exit = await Effect.runPromiseExit(Effect.flatMap(ProfileStore, (s) => s.load).pipe(Effect.provide(ProfileStore.kv(store))))
    expect(exit._tag).toBe("Failure")
  })
})

describe("GarminTokenCache", () => {
  test("clients built per request share one Garmin token", async () => {
    let posts = 0
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.method === "POST") {
          posts++
          return HttpClientResponse.fromWeb(request, new Response(fakeJwt(Math.floor(Date.now() / 1000) + 3600), { status: 200 }))
        }
        return HttpClientResponse.fromWeb(request, new Response("[]", { status: 200 }))
      })
    )
    const cache = GarminTokenCache.make()
    const perRequestClient = () =>
      GarminClient.layer.pipe(
        Layer.provide(Layer.succeed(GarminTokenCache, cache)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(
          Layer.succeed(GarminConfig, {
            apiKey: Option.some(Redacted.make("key-for-tests")),
            baseUrl: DEFAULT_BASE_URL,
            minRequestIntervalMs: 0,
            retryBaseDelayMs: 1,
            requestTimeout: Duration.seconds(5),
            cacheTtl: Duration.minutes(5)
          })
        )
      )
    for (let i = 0; i < 3; i++) {
      await Effect.runPromise(Effect.flatMap(GarminClient, (g) => g.get(`/x/${i}`, Schema.Unknown)).pipe(Effect.provide(perRequestClient())))
    }
    expect(posts).toBe(1)
  })
})
