import { HttpClient, HttpClientResponse } from "@effect/platform"
import { describe, expect, test } from "bun:test"
import { ConfigProvider, Duration, Effect, Exit, Layer, Option, Redacted, Schema } from "effect"
import {
  DEFAULT_BASE_URL,
  GarminClient,
  GarminConfig,
  isGarminBaseUrl,
  parseTokenBody,
  requestKey,
  TOKEN_PATH
} from "../src/garmin/client.ts"
import { fakeJwt } from "../src/garmin/demo.ts"

interface Call {
  readonly method: string
  readonly path: string
  readonly auth: string
}
interface Reply {
  readonly status: number
  readonly body?: string
  readonly headers?: Record<string, string>
}

/** HttpClient that answers from `handler` and records every call. */
const scripted = (handler: (call: Call, calls: ReadonlyArray<Call>) => Reply | "hang") => {
  const calls: Array<Call> = []
  const client = HttpClient.make((request, url) =>
    Effect.suspend(() => {
      const call = { method: request.method, path: url.pathname, auth: request.headers["authorization"] ?? "" }
      calls.push(call)
      const r = handler(call, calls)
      if (r === "hang") return Effect.never
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(r.body ?? null, { status: r.status, headers: r.headers ?? {} }))
      )
    })
  )
  return { client, calls, gets: () => calls.filter((c) => c.method === "GET"), posts: () => calls.filter((c) => c.method === "POST") }
}

const tokenReply = (): Reply => ({ status: 200, body: fakeJwt(Math.floor(Date.now() / 1000) + 86400), headers: { "content-type": "text/plain" } })
const ok = (body: unknown): Reply => ({ status: 200, body: JSON.stringify(body), headers: { "content-type": "application/json" } })

/** `apiKey: null` runs without a configured key. */
const run = <A, E>(
  effect: Effect.Effect<A, E, GarminClient>,
  http: HttpClient.HttpClient,
  apiKey: string | null = "test-key",
  requestTimeout: Duration.Duration = Duration.seconds(20)
) =>
  Effect.runPromiseExit(
    effect.pipe(
      Effect.provide(
        GarminClient.layer.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          Layer.provide(
            Layer.succeed(GarminConfig, {
              apiKey: apiKey === null ? Option.none() : Option.some(Redacted.make(apiKey)),
              baseUrl: DEFAULT_BASE_URL,
              minRequestIntervalMs: 0,
              retryBaseDelayMs: 1,
              requestTimeout,
      cacheTtl: Duration.minutes(5)
            })
          )
        )
      )
    )
  )

const get = (path: string, schema: Schema.Schema<any, any> = Schema.Unknown) =>
  Effect.flatMap(GarminClient, (g) => g.get(path, schema))

const errorOf = (exit: Exit.Exit<unknown, any>): any => {
  if (Exit.isSuccess(exit)) throw new Error("expected failure")
  const failure = exit.cause._tag === "Fail" ? exit.cause.error : undefined
  return failure
}

describe("GarminClient", () => {
  test("exchanges the key once (ApiKey header) and reuses the token (Bearer) across requests", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : ok({ path: c.path })))
    const exit = await run(Effect.all([get("/a"), get("/b"), get("/c")]), s.client)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(s.posts().length).toBe(1)
    expect(s.posts()[0]!.path).toBe(TOKEN_PATH)
    expect(s.posts()[0]!.auth).toBe("ApiKey test-key")
    expect(s.gets().length).toBe(3)
    expect(s.gets().every((c) => c.auth.startsWith("Bearer eyJ"))).toBe(true)
  })

  test("a rejected token is dropped, re-exchanged and the request retried once", async () => {
    let rejected = false
    const s = scripted((c) => {
      if (c.method === "POST") return tokenReply()
      if (!rejected) {
        rejected = true
        return { status: 401 }
      }
      return ok([1, 2, 3])
    })
    const exit = await run(get("/x"), s.client)
    expect(Exit.isSuccess(exit) && exit.value).toEqual([1, 2, 3])
    expect(s.posts().length).toBe(2)
  })

  test("persistent 401 on data → GarminAuthError(request) after one refresh", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : { status: 401 }))
    const e = errorOf(await run(get("/x"), s.client))
    expect(e._tag).toBe("GarminAuthError")
    expect(e.stage).toBe("request")
    expect(s.gets().length).toBe(2)
  })

  test("rejected key → GarminAuthError(token), no data requests, no retries", async () => {
    const s = scripted(() => ({ status: 401 }))
    const e = errorOf(await run(get("/x"), s.client))
    expect(e._tag).toBe("GarminAuthError")
    expect(e.stage).toBe("token")
    expect(s.posts().length).toBe(1)
    expect(s.gets().length).toBe(0)
  })

  test("429 is retried with backoff", async () => {
    const s = scripted((c, calls) =>
      c.method === "POST" ? tokenReply() : calls.filter((x) => x.method === "GET").length === 1 ? { status: 429 } : ok("fine")
    )
    const exit = await run(get("/x"), s.client)
    expect(Exit.isSuccess(exit) && exit.value).toBe("fine")
    expect(s.gets().length).toBe(2)
  })

  test("persistent 5xx → GarminUnavailable after 3 retries", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : { status: 503 }))
    const e = errorOf(await run(get("/x"), s.client))
    expect(e._tag).toBe("GarminUnavailable")
    expect(s.gets().length).toBe(4)
  })

  test("404 → GarminRequestError, not retried", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : { status: 404, body: "no such endpoint" }))
    const e = errorOf(await run(get("/nope"), s.client))
    expect(e._tag).toBe("GarminRequestError")
    expect(e.status).toBe(404)
    expect(e.detail).toContain("no such endpoint")
    expect(s.gets().length).toBe(1)
  })

  test("non-JSON and wrong-shape bodies → GarminDecodeError naming the path", async () => {
    const bad = scripted((c) => (c.method === "POST" ? tokenReply() : { status: 200, body: "<html>" }))
    expect(errorOf(await run(get("/html"), bad.client))._tag).toBe("GarminDecodeError")
    const wrong = scripted((c) => (c.method === "POST" ? tokenReply() : ok({ activityName: "no id" })))
    const e = errorOf(await run(get("/shape", Schema.Struct({ activityId: Schema.Number })), wrong.client))
    expect(e._tag).toBe("GarminDecodeError")
    expect(e.path).toBe("/shape")
    expect(e.detail).toContain("activityId")
  })

  test("204 uses onEmpty; without it, an empty body is a decode error", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : { status: 204 }))
    const exit = await run(Effect.flatMap(GarminClient, (g) => g.get("/hrv", Schema.Unknown, { onEmpty: () => "none" })), s.client)
    expect(Exit.isSuccess(exit) && exit.value).toBe("none")
    expect(errorOf(await run(get("/hrv2"), s.client))._tag).toBe("GarminDecodeError")
  })

  test("missing key → MissingApiKey without touching the network", async () => {
    const s = scripted(() => ok({}))
    expect(errorOf(await run(get("/x"), s.client, null))._tag).toBe("MissingApiKey")
    expect(s.calls.length).toBe(0)
  })

  test("identical requests within the TTL are served from cache", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : ok(1)))
    const g = (q: number) => Effect.flatMap(GarminClient, (x) => x.get("/same", Schema.Unknown, { query: { a: q, b: "x" } }))
    await run(Effect.all([g(1), g(1), g(2)]), s.client)
    expect(s.gets().length).toBe(2)
  })

  test("a request that never answers times out as GarminUnavailable and is retried", async () => {
    const s = scripted((c) => (c.method === "POST" ? tokenReply() : "hang"))
    const e = errorOf(await run(get("/slow"), s.client, "test-key", Duration.millis(30)))
    expect(e._tag).toBe("GarminUnavailable")
    expect(e.detail).toContain("no response within")
    expect(s.gets().length).toBe(4)
  })

  test("a key echoed in an error body is redacted", async () => {
    const s = scripted(() => ({ status: 400, body: "bad key: super-secret-key-123" }))
    const e = errorOf(await run(get("/x"), s.client, "super-secret-key-123"))
    expect(e._tag).toBe("GarminRequestError")
    expect(e.detail).toContain("[redacted]")
    expect(e.detail).not.toContain("super-secret-key-123")
  })

  test("concurrent 401s refresh the token once, not once per request", async () => {
    let issued = 0
    const s = scripted((c) => {
      if (c.method === "POST") {
        issued++
        return { status: 200, body: `tok-${issued}.payload.sig` }
      }
      return c.auth === "Bearer tok-1.payload.sig" ? { status: 401 } : ok("fine")
    })
    const exit = await run(Effect.all([get("/a"), get("/b"), get("/c")], { concurrency: "unbounded" }), s.client)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(s.posts().length).toBe(2)
  })

  test("errors never contain the key or token", async () => {
    const s = scripted((c) => (c.method === "POST" ? { status: 500, body: "boom" } : ok(1)))
    const e = errorOf(await run(get("/x"), s.client, "super-secret-key"))
    expect(JSON.stringify(e)).not.toContain("super-secret-key")
  })
})

describe("configuration", () => {
  test("only Garmin HTTPS hosts may receive the key", () => {
    expect(isGarminBaseUrl("https://personal.connectapi.garmin.com")).toBe(true)
    expect(isGarminBaseUrl("https://personal.connectapi.garmin.cn/")).toBe(true)
    expect(isGarminBaseUrl("http://personal.connectapi.garmin.com")).toBe(false)
    expect(isGarminBaseUrl("https://garmin.com.evil.example")).toBe(false)
    expect(isGarminBaseUrl("https://evil.example/garmin.com")).toBe(false)
    expect(isGarminBaseUrl("not a url")).toBe(false)
  })

  test("GarminConfig.layer rejects a non-Garmin base URL and a negative interval", async () => {
    const load = (env: Record<string, string>) =>
      Effect.runPromiseExit(
        GarminConfig.pipe(
          Effect.provide(GarminConfig.layer),
          Effect.withConfigProvider(ConfigProvider.fromMap(new Map(Object.entries(env))))
        )
      )
    expect(Exit.isSuccess(await load({}))).toBe(true)
    expect(Exit.isFailure(await load({ GARMIN_API_BASE_URL: "http://localhost:8080" }))).toBe(true)
    expect(Exit.isFailure(await load({ GARMIN_MIN_REQUEST_INTERVAL_MS: "-5" }))).toBe(true)
    const ok = await load({ GARMIN_PERSONAL_API_KEY: "  " })
    expect(Exit.isSuccess(ok) && Option.isNone(ok.value.apiKey)).toBe(true)
  })
})

describe("token and key helpers", () => {
  test("parseTokenBody accepts plain JWT, JSON string and JSON object; rejects junk", () => {
    expect(parseTokenBody("eyJabc.def.ghi\n")).toBe("eyJabc.def.ghi")
    expect(parseTokenBody("\"eyJabc.def.ghi\"")).toBe("eyJabc.def.ghi")
    expect(parseTokenBody("{\"access_token\":\"t1\"}")).toBe("t1")
    expect(parseTokenBody("{\"accessToken\":\"t2\"}")).toBe("t2")
    expect(parseTokenBody("{\"nope\":1}")).toBeUndefined()
    expect(parseTokenBody("not a token")).toBeUndefined()
    expect(parseTokenBody("")).toBeUndefined()
  })

  test("requestKey is order-independent and drops undefined params", () => {
    expect(requestKey("/p", { b: 2, a: "x", c: undefined })).toBe(requestKey("/p", { a: "x", b: 2 }))
    expect(requestKey("/p", {})).toBe("/p")
  })
})
