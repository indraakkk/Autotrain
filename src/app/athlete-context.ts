/**
 * AthleteContext: who the athlete is today, merged from Garmin and the local profile.
 *
 *   profile.load ─┐
 *   hrZones ──────┼──▶ resolveAthlete ──▶ today in the athlete's time zone
 *   trainingPrefs ┘
 *
 * HR zones and settings are optional inputs: if Garmin answers those two endpoints with a
 * client error or an unexpected shape, the context degrades to profile/defaults with a warning
 * (divergent strategy, handled inline). Auth, rate-limit and network errors still fail, because
 * every tool that needs the context also needs activities from the same API.
 */
import { Clock, Context, Effect, Layer } from "effect"
import { type Athlete, type GarminTrainingPrefs, type GarminZoneConfig, resolveAthlete } from "../domain/athlete.ts"
import { type IsoDate, localDate } from "../domain/dates.ts"
import type { AppError, GarminError } from "../domain/errors.ts"
import { TrainingData } from "../garmin/training-data.ts"
import { type LoadedProfile, ProfileStore } from "./profile.ts"

export interface AthleteSnapshot {
  readonly athlete: Athlete
  readonly today: IsoDate
  readonly profilePath: string
  readonly profileFound: boolean
  readonly profileSource: LoadedProfile["source"]
  readonly warnings: ReadonlyArray<string>
}

const isSoftFailure = (e: GarminError) => e._tag === "GarminRequestError" || e._tag === "GarminDecodeError"

export class AthleteContext extends Context.Tag("autotrain/AthleteContext")<
  AthleteContext,
  { readonly get: (asOf?: IsoDate) => Effect.Effect<AthleteSnapshot, AppError> }
>() {
  static readonly layer = Layer.effect(
    AthleteContext,
    Effect.gen(function*() {
      const profiles = yield* ProfileStore
      const data = yield* TrainingData

      const get = Effect.fn("AthleteContext.get")(function*(asOf?: IsoDate) {
        const warnings: Array<string> = []
        const loaded = yield* profiles.load
        if (!loaded.found) {
          warnings.push(
            `No athlete profile yet (${loaded.path}): no goal race or past races. Set them with update_profile ` +
              "(or copy profile.example.json there) to enable periodization and projections."
          )
        }
        const zones: ReadonlyArray<GarminZoneConfig> = yield* data.hrZones.pipe(
          Effect.catchIf(isSoftFailure, (e) => {
            warnings.push(`Garmin HR zones unavailable (${e._tag}); using profile or estimates.`)
            return Effect.succeed([])
          })
        )
        const prefs: GarminTrainingPrefs | undefined = yield* data.trainingPrefs.pipe(
          Effect.catchIf(isSoftFailure, (e) => {
            warnings.push(`Garmin settings unavailable (${e._tag}); using profile or defaults for training days.`)
            return Effect.succeed(undefined)
          })
        )
        const athlete = resolveAthlete(loaded.profile, zones, prefs)
        const now = yield* Clock.currentTimeMillis
        return {
          athlete,
          today: asOf ?? localDate(now, athlete.timeZone),
          profilePath: loaded.path,
          profileFound: loaded.found,
          profileSource: loaded.source,
          warnings
        }
      })

      return { get }
    })
  )
}
