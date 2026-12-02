/**
 * TrainingData: Garmin endpoints in domain terms.
 *
 *   activities(from, to) ──▶ paginate(search) ──▶ decode each item ──▶ normalize
 *   hrv / sleep / restingHr / vo2max(from, to) ──▶ chunk by the endpoint's max range ──▶ decode ──▶ normalize
 *   hrZones / trainingPrefs ──▶ decode ──▶ normalize
 *
 * Activity lists are decoded item by item: one malformed activity is skipped and counted,
 * instead of failing the whole plan. Everything else decodes strictly.
 */
import { Context, Effect, Either, Layer, Schema } from "effect"
import type { Activity } from "../domain/activity.ts"
import type { GarminTrainingPrefs, GarminZoneConfig } from "../domain/athlete.ts"
import { chunkRange, type IsoDate } from "../domain/dates.ts"
import type { GarminError } from "../domain/errors.ts"
import type { HrvNight, RestingHrDay, Vo2MaxPoint } from "../domain/wellness.ts"
import { GarminClient } from "./client.ts"
import { type SleepNight, toActivity, toSleepNight, toTrainingPrefs, toZoneConfig } from "./normalize.ts"
import {
  ActivityDetail,
  DailySleep,
  DailySummaries,
  HeartRateZones,
  HrvDaily,
  MaxMet,
  SummarizedActivity,
  UserSettings
} from "./schemas.ts"

export const PATHS = {
  activities: "/activitylist-service/activities/search/activities",
  activity: (id: number) => `/activity-service/activity/${id}`,
  hrvDaily: (from: IsoDate, to: IsoDate) => `/hrv-service/hrv/daily/${from}/${to}`,
  sleep: "/sleep-service/sleep/dailySleepSummariesByDate",
  dailySummaries: "/usersummary-service/v2/dailysummaries",
  maxMet: (from: IsoDate, to: IsoDate) => `/metrics-service/metrics/maxmet/daily/${from}/${to}`,
  hrZones: "/biometric-service/heartRateZones/v2",
  settings: "/userprofile-service/userprofile/settings"
} as const

/** Documented default page size of the activity search. */
export const ACTIVITY_PAGE_SIZE = 99
const MAX_ACTIVITY_PAGES = 30
/** Sleep allows 31 days, steps/stress 28; HRV and VO2 max do not say. 28 is safe everywhere. */
const SHORT_RANGE_DAYS = 28
const DAILY_SUMMARY_RANGE_DAYS = 365

export interface ActivityWindow {
  readonly from: IsoDate
  readonly to: IsoDate
  readonly activities: ReadonlyArray<Activity>
  /** Items Garmin returned that could not be decoded. */
  readonly skipped: number
  /** The page cap was hit: older activities in the range were not fetched. */
  readonly truncated: boolean
}

export class TrainingData extends Context.Tag("autotrain/TrainingData")<
  TrainingData,
  {
    readonly activities: (from: IsoDate, to: IsoDate) => Effect.Effect<ActivityWindow, GarminError>
    readonly activity: (id: number) => Effect.Effect<ActivityDetail, GarminError>
    readonly hrv: (from: IsoDate, to: IsoDate) => Effect.Effect<ReadonlyArray<HrvNight>, GarminError>
    readonly sleep: (from: IsoDate, to: IsoDate) => Effect.Effect<ReadonlyArray<SleepNight>, GarminError>
    readonly restingHr: (from: IsoDate, to: IsoDate) => Effect.Effect<ReadonlyArray<RestingHrDay>, GarminError>
    readonly vo2max: (from: IsoDate, to: IsoDate) => Effect.Effect<ReadonlyArray<Vo2MaxPoint>, GarminError>
    readonly hrZones: Effect.Effect<ReadonlyArray<GarminZoneConfig>, GarminError>
    readonly trainingPrefs: Effect.Effect<GarminTrainingPrefs, GarminError>
  }
>() {
  static readonly layer = Layer.effect(
    TrainingData,
    Effect.gen(function*() {
      const garmin = yield* GarminClient

      const activities = Effect.fn("TrainingData.activities")(function*(from: IsoDate, to: IsoDate) {
        const raw: Array<unknown> = []
        let truncated = true
        for (let page = 0; page < MAX_ACTIVITY_PAGES; page++) {
          const items = yield* garmin.get(PATHS.activities, Schema.Array(Schema.Unknown), {
            query: { startDate: from, endDate: to, start: page * ACTIVITY_PAGE_SIZE, limit: ACTIVITY_PAGE_SIZE },
            onEmpty: () => []
          })
          raw.push(...items)
          if (items.length < ACTIVITY_PAGE_SIZE) {
            truncated = false
            break
          }
        }
        const decode = Schema.decodeUnknownEither(SummarizedActivity)
        const decoded = raw.map((item) => Either.map(decode(item), toActivity))
        const acts = decoded
          .flatMap((r) => (Either.isRight(r) && r.right !== undefined ? [r.right] : []))
          .filter((a) => a.date >= from && a.date <= to)
        // Pages can overlap if new activities sync mid-pagination.
        const unique = [...new Map(acts.map((a) => [a.id, a])).values()]
          .sort((a, b) => (a.startLocal < b.startLocal ? -1 : a.startLocal > b.startLocal ? 1 : a.id - b.id))
        const skipped = decoded.filter((r) => Either.isLeft(r) || r.right === undefined).length
        return { from, to, activities: unique, skipped, truncated }
      })

      const activity = (id: number) => garmin.get(PATHS.activity(id), ActivityDetail)

      const hrv = (from: IsoDate, to: IsoDate) =>
        Effect.forEach(chunkRange(from, to, SHORT_RANGE_DAYS), (c) =>
          garmin.get(PATHS.hrvDaily(c.from, c.to), HrvDaily, { onEmpty: () => ({ hrvSummaries: [] }) })).pipe(
            Effect.map((chunks) =>
              chunks.flatMap((c) =>
                c.hrvSummaries.map((h): HrvNight => ({
                  date: h.calendarDate as IsoDate,
                  lastNightAvg: h.lastNightAvg,
                  weeklyAvg: h.weeklyAvg,
                  status: h.status,
                  baselineLow: h.baseline?.balancedLow,
                  baselineHigh: h.baseline?.balancedUpper
                }))
              ).sort(byDate)
            )
          )

      const sleep = (from: IsoDate, to: IsoDate) =>
        Effect.forEach(chunkRange(from, to, SHORT_RANGE_DAYS), (c) =>
          garmin.get(PATHS.sleep, Schema.Array(DailySleep), {
            query: { startDate: c.from, endDate: c.to },
            onEmpty: () => []
          })).pipe(Effect.map((chunks) => chunks.flat().map(toSleepNight).sort(byDate)))

      const restingHr = (from: IsoDate, to: IsoDate) =>
        Effect.forEach(chunkRange(from, to, DAILY_SUMMARY_RANGE_DAYS), (c) =>
          garmin.get(PATHS.dailySummaries, DailySummaries, {
            query: { startDate: c.from, endDate: c.to },
            onEmpty: () => ({ data: [] })
          })).pipe(
            Effect.map((chunks) =>
              chunks
                .flatMap((c) => c.data)
                .flatMap((d): Array<RestingHrDay> => {
                  const rhr = d.heartRate?.restingValue
                  return rhr !== undefined && rhr > 0 ? [{ date: d.calendarDate as IsoDate, restingHr: rhr }] : []
                })
                .sort(byDate)
            )
          )

      const vo2max = (from: IsoDate, to: IsoDate) =>
        Effect.forEach(chunkRange(from, to, SHORT_RANGE_DAYS), (c) =>
          garmin.get(PATHS.maxMet(c.from, c.to), Schema.Array(MaxMet), { onEmpty: () => [] })).pipe(
            Effect.map((chunks) =>
              chunks
                .flat()
                .flatMap((m): Array<Vo2MaxPoint> => {
                  const g = m.generic
                  const value = g?.vo2MaxPreciseValue ?? g?.vo2MaxValue
                  return g?.calendarDate && value !== undefined && value > 0
                    ? [{ date: g.calendarDate as IsoDate, vo2max: value }]
                    : []
                })
                .sort(byDate)
            )
          )

      const hrZones = garmin.get(PATHS.hrZones, Schema.Array(HeartRateZones), {
        query: { generateDefaults: true },
        onEmpty: () => []
      }).pipe(Effect.map((zs) => zs.map(toZoneConfig)))

      const trainingPrefs = garmin.get(PATHS.settings, UserSettings).pipe(Effect.map(toTrainingPrefs))

      return { activities, activity, hrv, sleep, restingHr, vo2max, hrZones, trainingPrefs }
    })
  )
}

const byDate = <T extends { readonly date: IsoDate }>(a: T, b: T) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)

