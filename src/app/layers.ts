/**
 * Layer graph.
 *
 *   GarminConfig ─┐
 *   HttpClient ───┴─▶ GarminClient ─▶ TrainingData ─┐
 *                                    ProfileStore ──┴─▶ AthleteContext
 *                                         └──────────────▶ (update_profile)
 *
 * Live and demo differ only at the leaves (HttpClient, GarminConfig, ProfileStore): demo swaps
 * in the fake Personal API and a built-in profile; everything above runs the production code.
 * Each layer value is built once at startup and shared, so there is one token cache and one
 * request gate per process.
 */
import { FetchHttpClient, HttpClient } from "@effect/platform"
import { Duration, Layer, Logger, LogLevel, Option, Redacted } from "effect"
import { type IsoDate } from "../domain/dates.ts"
import { DEFAULT_BASE_URL, GarminClient, GarminConfig } from "../garmin/client.ts"
import { DEMO_API_KEY, fakeGarminHttp, makeDemoDataset } from "../garmin/demo.ts"
import { TrainingData } from "../garmin/training-data.ts"
import { AthleteContext } from "./athlete-context.ts"
import { ProfileStore } from "./profile.ts"

/**
 * Leaves can only fail on misconfiguration (e.g. a non-numeric GARMIN_MIN_REQUEST_INTERVAL_MS):
 * that is a startup defect, not a tool error, so it dies and main.ts reports it before serving.
 */
const appLayer = <E1, E2>(leaves: {
  readonly config: Layer.Layer<GarminConfig, E1>
  readonly http: Layer.Layer<HttpClient.HttpClient>
  readonly profile: Layer.Layer<ProfileStore, E2>
}) => {
  const garmin = GarminClient.layer.pipe(Layer.provide(Layer.orDie(leaves.config)), Layer.provide(leaves.http))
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

/** Demo: synthetic account served by the fake Personal API. */
export const demoLayer = (today: IsoDate) => {
  const dataset = makeDemoDataset(today)
  return appLayer({
    config: Layer.succeed(GarminConfig, {
      apiKey: Option.some(Redacted.make(DEMO_API_KEY)),
      baseUrl: DEFAULT_BASE_URL,
      minRequestIntervalMs: 0,
      retryBaseDelayMs: 10,
      requestTimeout: Duration.seconds(20),
      cacheTtl: Duration.minutes(5)
    }),
    http: Layer.succeed(HttpClient.HttpClient, fakeGarminHttp(dataset)),
    profile: ProfileStore.fixed(dataset.profile)
  })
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
