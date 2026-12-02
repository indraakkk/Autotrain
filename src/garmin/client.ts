/**
 * GarminClient: authenticated, read-only access to Garmin's official Personal API.
 *
 * Graph of one `get`:
 *
 *   get(path, schema)
 *     ──▶ cache.get(key)                       5 min TTL on success, failures never cached
 *           ──▶ withToken(fetchOnce)           401/403 → drop token, re-exchange once
 *                 ──▶ token                    cached in memory until shortly before JWT exp
 *                 ──▶ spaced(GET)              one request in flight, min interval between requests
 *                 ──▶ triage(status)           2xx → body | 4xx/5xx/429 → tagged error
 *           retried while transient            429 / 5xx / network: exponential backoff, 3 retries
 *     ──▶ decode(schema)                       boundary: ParseError → GarminDecodeError
 *
 * Auth (Garmin Personal API FAQ): POST the key with `Authorization: ApiKey <key>` to the token
 * endpoint, get an access token valid for 24 h, no refresh tokens. Data calls use `Bearer <token>`.
 * The key and token live only in memory as `Redacted` values and are never logged or echoed.
 */
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "@effect/platform"
import { Buffer } from "node:buffer"
import {
  Cache,
  Clock,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  ParseResult,
  Redacted,
  Ref,
  Schedule,
  Schema
} from "effect"
import {
  GarminAuthError,
  type GarminError,
  GarminDecodeError,
  GarminRateLimited,
  GarminRequestError,
  GarminUnavailable,
  MissingApiKey
} from "../domain/errors.ts"

export type Query = Readonly<Record<string, string | number | boolean | undefined>>

export interface GetOptions<A> {
  readonly query?: Query
  /** Value for 204 / empty bodies. Without it an empty body is a decode error. */
  readonly onEmpty?: () => A
}

export const DEFAULT_BASE_URL = "https://personal.connectapi.garmin.com"
export const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token"

export class GarminConfig extends Context.Tag("autotrain/GarminConfig")<
  GarminConfig,
  {
    readonly apiKey: Option.Option<Redacted.Redacted<string>>
    readonly baseUrl: string
    readonly minRequestIntervalMs: number
    readonly retryBaseDelayMs: number
    readonly requestTimeout: Duration.Duration
    readonly cacheTtl: Duration.Duration
  }
>() {
  /** Reads GARMIN_PERSONAL_API_KEY, GARMIN_API_BASE_URL, GARMIN_MIN_REQUEST_INTERVAL_MS. */
  static readonly layer = Layer.effect(
    GarminConfig,
    Effect.gen(function*() {
      const apiKey = yield* Config.option(Config.redacted("GARMIN_PERSONAL_API_KEY"))
      const baseUrl = yield* Config.string("GARMIN_API_BASE_URL").pipe(
        Config.withDefault(DEFAULT_BASE_URL),
        Config.validate({
          message: "GARMIN_API_BASE_URL must be an https:// URL on garmin.com or garmin.cn (the API key is sent there)",
          validation: isGarminBaseUrl
        })
      )
      const minRequestIntervalMs = yield* Config.integer("GARMIN_MIN_REQUEST_INTERVAL_MS").pipe(
        Config.withDefault(250),
        Config.validate({ message: "GARMIN_MIN_REQUEST_INTERVAL_MS must be 0–10000", validation: (n) => n >= 0 && n <= 10_000 })
      )
      return {
        apiKey: Option.filter(apiKey, (k) => Redacted.value(k).trim().length > 0),
        baseUrl: baseUrl.replace(/\/+$/, ""),
        minRequestIntervalMs,
        retryBaseDelayMs: 1000,
        requestTimeout: Duration.seconds(20),
        cacheTtl: Duration.minutes(5)
      }
    })
  )
}

/** The key goes to this host, so only Garmin's own HTTPS hosts are accepted. */
export const isGarminBaseUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw)
    return url.protocol === "https:" && (url.hostname.endsWith(".garmin.com") || url.hostname.endsWith(".garmin.cn"))
  } catch {
    return false
  }
}

/**
 * Optional: a token cache that outlives one GarminClient. Without it each client keeps its own.
 * Holds plain data only (no I/O objects), so it is safe to share across requests.
 */
export class GarminTokenCache extends Context.Tag("autotrain/GarminTokenCache")<
  GarminTokenCache,
  Ref.Ref<Option.Option<CachedToken>>
>() {
  static readonly make = (): Ref.Ref<Option.Option<CachedToken>> => Effect.runSync(Ref.make(Option.none<CachedToken>()))
}

export class GarminClient extends Context.Tag("autotrain/GarminClient")<
  GarminClient,
  {
    /** GET a Personal API path (e.g. "/hrv-service/hrv/daily/2026-11-01/2026-11-28") and decode it. */
    readonly get: <A, I>(
      path: string,
      schema: Schema.Schema<A, I>,
      options?: GetOptions<A>
    ) => Effect.Effect<A, GarminError>
  }
>() {
  /** Live client. Requires an `HttpClient` (FetchHttpClient in production) and `GarminConfig`. */
  static readonly layer = Layer.effect(
    GarminClient,
    Effect.gen(function*() {
      const config = yield* GarminConfig
      const http = yield* HttpClient.HttpClient
      return yield* makeLive(config, http)
    })
  )
}

// ---------------------------------------------------------------------------

type Body = { readonly _tag: "Json"; readonly value: unknown } | { readonly _tag: "Empty" }

export interface CachedToken {
  readonly token: Redacted.Redacted<string>
  readonly refreshAtMs: number
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
const TOKEN_FALLBACK_TTL_MS = 23 * 3_600_000
const MAX_RETRY_AFTER_SECONDS = 30
const MAX_DETAIL_CHARS = 300

const isTransient = (e: GarminError): boolean => e._tag === "GarminUnavailable" || e._tag === "GarminRateLimited"

const truncate = (s: string, n = MAX_DETAIL_CHARS) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Stable cache key: path + sorted, defined query params. */
export const requestKey = (path: string, query: Query | undefined): string => {
  const entries = Object.entries(query ?? {})
    .filter((e): e is [string, string | number | boolean] => e[1] !== undefined)
    .map(([k, v]): [string, string] => [k, String(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return entries.length === 0 ? path : `${path}?${new URLSearchParams(entries).toString()}`
}

const splitKey = (key: string): { path: string; params: ReadonlyArray<readonly [string, string]> } => {
  const i = key.indexOf("?")
  if (i < 0) return { path: key, params: [] }
  return { path: key.slice(0, i), params: [...new URLSearchParams(key.slice(i + 1)).entries()] }
}

/** Expiry from the JWT `exp` claim, if the token is a readable JWT. */
const jwtExpiryMs = (token: string): number | undefined => {
  const payload = token.split(".")[1]
  if (payload === undefined) return undefined
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown }
    return typeof json.exp === "number" ? json.exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/**
 * The token endpoint is documented only as "returns an access token". Reports say it is a bare
 * JWT as text/plain; accept that, a JSON string, or a JSON object with a token field.
 */
export const parseTokenBody = (body: string): string | undefined => {
  const text = body.trim()
  if (text.length === 0) return undefined
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      const t = obj["access_token"] ?? obj["accessToken"] ?? obj["token"]
      return typeof t === "string" && t.length > 0 ? t : undefined
    } catch {
      return undefined
    }
  }
  if (text.startsWith("\"")) {
    try {
      const t = JSON.parse(text) as unknown
      return typeof t === "string" && t.length > 0 ? t : undefined
    } catch {
      return undefined
    }
  }
  return /\s/.test(text) ? undefined : text
}

const retryAfterSeconds = (response: HttpClientResponse.HttpClientResponse): number | undefined => {
  const raw = response.headers["retry-after"]
  if (raw === undefined) return undefined
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

const makeLive = (config: Context.Tag.Service<GarminConfig>, http: HttpClient.HttpClient) =>
  Effect.gen(function*() {
    const gate = yield* Effect.makeSemaphore(1)
    const tokenLock = yield* Effect.makeSemaphore(1)
    const lastRequestAt = yield* Ref.make(0)
    // A GarminTokenCache in context lets clients built per request (Cloudflare Workers) share one token.
    const sharedToken = yield* Effect.serviceOption(GarminTokenCache)
    const tokenRef = Option.isSome(sharedToken) ? sharedToken.value : yield* Ref.make(Option.none<CachedToken>())

    /** One request in flight at a time, at least `minRequestIntervalMs` apart. */
    const spaced = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      gate.withPermits(1)(
        Effect.gen(function*() {
          const now = yield* Clock.currentTimeMillis
          const wait = (yield* Ref.get(lastRequestAt)) + config.minRequestIntervalMs - now
          if (wait > 0) yield* Effect.sleep(Duration.millis(wait))
          return yield* effect
        }).pipe(Effect.ensuring(Effect.flatMap(Clock.currentTimeMillis, (t) => Ref.set(lastRequestAt, t))))
      )

    /** Never echo secrets back, even if Garmin includes them in an error body. */
    const scrub = (text: string, secrets: ReadonlyArray<string>) =>
      secrets.reduce((t, s) => (s.length >= 8 ? t.split(s).join("[redacted]") : t), text)

    /** One HTTP exchange, bounded by `requestTimeout`; a hang becomes a retryable GarminUnavailable. */
    const send = (request: HttpClientRequest.HttpClientRequest, path: string) =>
      http.execute(request).pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (text) => ({ response, text }))
        ),
        Effect.scoped,
        Effect.mapError((e) => new GarminUnavailable({ path, detail: truncate(e.message) })),
        Effect.timeoutFail({
          duration: config.requestTimeout,
          onTimeout: () => new GarminUnavailable({ path, detail: `no response within ${Duration.format(config.requestTimeout)}` })
        })
      )

    // --- token ---------------------------------------------------------------

    const exchangeKey = (key: Redacted.Redacted<string>) =>
      Effect.gen(function*() {
        const request = HttpClientRequest.post(`${config.baseUrl}${TOKEN_PATH}`).pipe(
          HttpClientRequest.setHeader("Authorization", `ApiKey ${Redacted.value(key)}`),
          HttpClientRequest.setHeader("Accept", "text/plain, application/json")
        )
        const { response, text } = yield* spaced(send(request, TOKEN_PATH))
        const status = response.status
        if (status === 401 || status === 403) return yield* new GarminAuthError({ status, stage: "token" })
        if (status === 429) {
          return yield* new GarminRateLimited({ path: TOKEN_PATH, retryAfterSeconds: retryAfterSeconds(response) })
        }
        if (status >= 500) return yield* new GarminUnavailable({ path: TOKEN_PATH, detail: `HTTP ${status}` })
        if (status < 200 || status >= 300) {
          return yield* new GarminRequestError({ path: TOKEN_PATH, status, detail: truncate(scrub(text, [Redacted.value(key)])) })
        }
        const token = parseTokenBody(text)
        if (token === undefined) {
          return yield* new GarminDecodeError({ path: TOKEN_PATH, detail: "token endpoint returned no usable token" })
        }
        const now = yield* Clock.currentTimeMillis
        const expiry = Math.min(jwtExpiryMs(token) ?? now + TOKEN_FALLBACK_TTL_MS, now + 24 * 3_600_000)
        return { token: Redacted.make(token), refreshAtMs: expiry - TOKEN_REFRESH_MARGIN_MS } satisfies CachedToken
      })

    const currentToken: Effect.Effect<Redacted.Redacted<string>, GarminError> = tokenLock.withPermits(1)(
      Effect.gen(function*() {
        const now = yield* Clock.currentTimeMillis
        const cached = yield* Ref.get(tokenRef)
        if (Option.isSome(cached) && cached.value.refreshAtMs > now) return cached.value.token
        const key = yield* Option.match(config.apiKey, {
          onNone: () => Effect.fail(new MissingApiKey()),
          onSome: Effect.succeed
        })
        const fresh = yield* exchangeKey(key)
        yield* Ref.set(tokenRef, Option.some(fresh))
        return fresh.token
      })
    )

    /** Drop the token only if it is still the one that was rejected (a concurrent caller may have refreshed it). */
    const dropToken = (rejected: Redacted.Redacted<string>) =>
      Ref.update(tokenRef, (cur) => (Option.isSome(cur) && cur.value.token === rejected ? Option.none() : cur))

    // --- data requests -----------------------------------------------------

    const fetchOnce = (key: string, token: Redacted.Redacted<string>) =>
      Effect.gen(function*() {
        const { params, path } = splitKey(key)
        const request = HttpClientRequest.get(`${config.baseUrl}${path}`).pipe(
          HttpClientRequest.setUrlParams(params),
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.acceptJson
        )
        const { response, text } = yield* spaced(send(request, path))
        const status = response.status
        yield* Effect.logDebug(`garmin GET ${path} → ${status}`)
        if (status === 401 || status === 403) return yield* new GarminAuthError({ status, stage: "request" })
        if (status === 429) {
          const retryAfter = retryAfterSeconds(response)
          if (retryAfter !== undefined) {
            yield* Effect.sleep(Duration.seconds(Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS)))
          }
          return yield* new GarminRateLimited({ path, retryAfterSeconds: retryAfter })
        }
        if (status >= 500) return yield* new GarminUnavailable({ path, detail: `HTTP ${status}` })
        if (status < 200 || status >= 300) {
          return yield* new GarminRequestError({ path, status, detail: truncate(scrub(text, [Redacted.value(token)])) })
        }
        if (status === 204 || text.trim().length === 0) return { _tag: "Empty" } as Body
        return yield* Effect.try({
          try: (): Body => ({ _tag: "Json", value: JSON.parse(text) }),
          catch: () => new GarminDecodeError({ path, detail: `response is not JSON: ${truncate(text, 120)}` })
        })
      })

    /** Escape hatch: a rejected token is dropped and re-exchanged once; a second rejection is final. */
    const withToken = (key: string) =>
      Effect.flatMap(currentToken, (token) =>
        fetchOnce(key, token).pipe(
          Effect.catchTag("GarminAuthError", (e) =>
            e.stage === "request"
              ? Effect.zipRight(dropToken(token), Effect.flatMap(currentToken, (fresh) => fetchOnce(key, fresh)))
              : Effect.fail(e))
        ))

    const retrying = (key: string) =>
      withToken(key).pipe(
        Effect.retry({
          schedule: Schedule.exponential(Duration.millis(config.retryBaseDelayMs), 2).pipe(
            Schedule.jittered,
            Schedule.intersect(Schedule.recurs(3))
          ),
          while: isTransient
        })
      )

    const cache = yield* Cache.makeWith({
      capacity: 512,
      lookup: retrying,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? config.cacheTtl : Duration.zero)
    })

    const get = <A, I>(path: string, schema: Schema.Schema<A, I>, options?: GetOptions<A>) =>
      cache.get(requestKey(path, options?.query)).pipe(
        Effect.flatMap((body): Effect.Effect<A, GarminError> => {
          if (body._tag === "Empty") {
            return options?.onEmpty
              ? Effect.succeed(options.onEmpty())
              : Effect.fail(new GarminDecodeError({ path, detail: "empty response body" }))
          }
          return Schema.decodeUnknown(schema)(body.value).pipe(
            Effect.mapError((e) =>
              new GarminDecodeError({ path, detail: truncate(ParseResult.TreeFormatter.formatErrorSync(e), 600) })
            )
          )
        })
      )

    return { get } satisfies Context.Tag.Service<GarminClient>
  })
