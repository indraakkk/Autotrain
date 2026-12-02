/**
 * Layer graph.
 *
 *   GarminConfig ─┐
 *   HttpClient ───┴─▶ GarminClient ─▶ TrainingData ─┐
 *                                    ProfileStore ──┴─▶ AthleteContext
 *                                         └──────────────▶ (update_profile)
 *
 * Live, demo and Cloudflare differ only at the leaves (HttpClient, GarminConfig, ProfileStore, and an
 * optional shared Garmin token cache); everything above runs the production code. In a long-running
 * process the layer is built once, so there is one token cache and one request gate per process.
 * Workers build it per request and pass a token cache that outlives the request.
 */
import { FetchHttpClient, HttpClient } from "@effect/platform"
import { Duration, Layer, Logger, LogLevel, Option, Redacted, type Ref } from "effect"
import { type IsoDate } from "../domain/dates.ts"
import { type CachedToken, DEFAULT_BASE_URL, GarminClient, GarminConfig, GarminTokenCache } from "../garmin/client.ts"
import { DEMO_API_KEY, fakeGarminHttp, makeDemoDataset } from "../garmin/demo.ts"
import { TrainingData } from "../garmin/training-data.ts"
import { AthleteContext } from "./athlete-context.ts"
import { ProfileStore } from "./profile.ts"

/**
 * Leaves can only fail on misconfiguration (e.g. a non-numeric GARMIN_MIN_REQUEST_INTERVAL_MS):
 * that is a startup defect, not a tool error, so it dies and main.ts reports it before serving.
 */
export const appLayer = <E1, E2>(leaves: {
  readonly config: Layer.Layer<GarminConfig, E1>
  readonly http: Layer.Layer<HttpClient.HttpClient>
  readonly profile: Layer.Layer<ProfileStore, E2>
  /** Share the Garmin access token beyond this layer's lifetime (per-request runtimes). */
  readonly tokenCache?: Ref.Ref<Option.Option<CachedToken>>
}) => {
  const client = leaves.tokenCache === undefined
    ? GarminClient.layer
    : GarminClient.layer.pipe(Layer.provide(Layer.succeed(GarminTokenCache, leaves.tokenCache)))
  const garmin = client.pipe(Layer.provide(Layer.orDie(leaves.config)), Layer.provide(leaves.http))
  const trainingData = TrainingData.layer.pipe(Layer.provide(garmin))
  // One profile layer value, used twice: built once, so reads and update_profile share the same store.
  const profile = Layer.orDie(leaves.profile)
  const athlete = AthleteContext.layer.pipe(Layer.provide(trainingData), Layer.provide(profile))
  return Layer.mergeAll(garmin, trainingData, athlete, profile)
}

/** Production: real Garmin Personal API, profile file from AUTOTRAIN_PROFILE. */
export const LiveLayer = appLayer({
  config: GarminConfig.layer,
  http: FetchHttpClient.layer,
  profile: ProfileStore.layer
})

/** Leaves of the demo account: fake Personal API, matching config, and the demo profile (JSON form). */
export const demoLeaves = (today: IsoDate) => {
  const dataset = makeDemoDataset(today)
  return {
    config: Layer.succeed(GarminConfig, {
      apiKey: Option.some(Redacted.make(DEMO_API_KEY)),
      baseUrl: DEFAULT_BASE_URL,
      minRequestIntervalMs: 0,
      retryBaseDelayMs: 10,
      requestTimeout: Duration.seconds(20),
      cacheTtl: Duration.minutes(5)
    }),
    http: Layer.succeed(HttpClient.HttpClient, fakeGarminHttp(dataset)),
    profileSeed: dataset.profile
  }
}

/** Demo: synthetic account served by the fake Personal API, profile in memory. */
export const demoLayer = (today: IsoDate) => {
  const demo = demoLeaves(today)
  return appLayer({ config: demo.config, http: demo.http, profile: ProfileStore.fixed(demo.profileSeed) })
}

/**
 * stdout carries MCP JSON-RPC, so logs must go to stderr. Level from AUTOTRAIN_LOG_LEVEL
 * (debug | info | warning | error), default info.
 */
export const StderrLogger = (level: string | undefined) =>
  Layer.merge(
    Logger.replace(Logger.defaultLogger, Logger.withConsoleError(Logger.logfmtLogger)),
    Logger.minimumLogLevel(
      level === "debug" ? LogLevel.Debug : level === "warning" ? LogLevel.Warning : level === "error" ? LogLevel.Error : LogLevel.Info
    )
  )
