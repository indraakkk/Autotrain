/**
 * Boundary decoders for Garmin Personal API responses.
 *
 * Field names and units come from Garmin's published OpenAPI spec
 * ("Garmin Connect Personal API" 1.0.0, developer.garmin.com/gc-developer-program/personal/swagger-docs/).
 * Only the fields the engines use are declared; everything else is ignored.
 * Garmin serializes absent values as `null`, so every optional field accepts null.
 */
import { Schema } from "effect"

const num = Schema.optionalWith(Schema.Number, { nullable: true })
const str = Schema.optionalWith(Schema.String, { nullable: true })
const nullableStruct = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.optionalWith(Schema.Struct(fields), { nullable: true })

// --- Activities -------------------------------------------------------------

/** GET /activitylist-service/activities/search/activities → array of these. */
export const SummarizedActivity = Schema.Struct({
  activityId: Schema.Number,
  activityName: str,
  /** "yyyy-MM-dd HH:mm:ss", local time, no offset. */
  startTimeLocal: Schema.String,
  startTimeGMT: str,
  activityType: nullableStruct({ typeKey: Schema.String, typeId: num, parentTypeId: num }),
  eventType: nullableStruct({ typeKey: str }),
  /** meters */
  distance: num,
  /** seconds (timer time) */
  duration: num,
  elapsedDuration: num,
  movingDuration: num,
  /** meters */
  elevationGain: num,
  elevationLoss: num,
  /** m/s */
  averageSpeed: num,
  avgGradeAdjustedSpeed: num,
  averageHR: num,
  maxHR: num,
  activityTrainingLoad: num,
  aerobicTrainingEffect: num,
  anaerobicTrainingEffect: num,
  vO2MaxValue: num
})
export type SummarizedActivity = typeof SummarizedActivity.Type

/** GET /activity-service/activity/{activityId}: summary plus split summaries. */
export const ActivityDetail = Schema.Struct({
  activityId: Schema.Number,
  activityName: str,
  activityTypeDTO: nullableStruct({ typeKey: str }),
  summaryDTO: nullableStruct({
    startTimeLocal: str,
    distance: num,
    duration: num,
    movingDuration: num,
    elapsedDuration: num,
    elevationGain: num,
    elevationLoss: num,
    averageSpeed: num,
    averageMovingSpeed: num,
    avgGradeAdjustedSpeed: num,
    averageHR: num,
    maxHR: num,
    activityTrainingLoad: num,
    trainingEffect: num,
    anaerobicTrainingEffect: num
  }),
  splitSummaries: Schema.optionalWith(
    Schema.Array(
      Schema.Struct({
        splitType: str,
        noOfSplits: num,
        distance: num,
        duration: num,
        movingDuration: num,
        elevationGain: num,
        elevationLoss: num,
        averageSpeed: num,
        averageHR: num,
        maxHR: num
      })
    ),
    { nullable: true, default: () => [] }
  )
})
export type ActivityDetail = typeof ActivityDetail.Type

// --- Health -----------------------------------------------------------------

/** GET /hrv-service/hrv/daily/{fromDate}/{toDate} (204 when there is no data). */
export const HrvDaily = Schema.Struct({
  hrvSummaries: Schema.optionalWith(
    Schema.Array(
      Schema.Struct({
        calendarDate: Schema.String,
        weeklyAvg: num,
        lastNightAvg: num,
        lastNight5MinHigh: num,
        /** NONE | POOR | LOW | UNBALANCED | BALANCED | INVALID */
        status: str,
        baseline: nullableStruct({ lowUpper: num, balancedLow: num, balancedUpper: num })
      })
    ),
    { nullable: true, default: () => [] }
  )
})
export type HrvDaily = typeof HrvDaily.Type

/** GET /sleep-service/sleep/dailySleepSummariesByDate?startDate&endDate (max 31 days) → array. */
export const DailySleep = Schema.Struct({
  calendarDate: Schema.String,
  sleepTimeSeconds: num,
  deepSleepSeconds: num,
  lightSleepSeconds: num,
  remSleepSeconds: num,
  awakeSleepSeconds: num,
  avgSleepStress: num,
  avgHeartRate: num,
  sleepScores: Schema.optionalWith(
    Schema.Record({
      key: Schema.String,
      value: Schema.NullOr(Schema.Struct({ value: num, qualifierKey: str }))
    }),
    { nullable: true }
  )
})
export type DailySleep = typeof DailySleep.Type

/** GET /usersummary-service/v2/dailysummaries?startDate&endDate (max 1 year). */
export const DailySummaries = Schema.Struct({
  data: Schema.optionalWith(
    Schema.Array(
      Schema.Struct({
        calendarDate: Schema.String,
        heartRate: nullableStruct({ restingValue: num, minValue: num, maxValue: num })
      })
    ),
    { nullable: true, default: () => [] }
  )
})
export type DailySummaries = typeof DailySummaries.Type

/** GET /metrics-service/metrics/maxmet/daily/{startDate}/{endDate} → array. */
export const MaxMet = Schema.Struct({
  generic: nullableStruct({ calendarDate: str, vo2MaxPreciseValue: num, vo2MaxValue: num })
})
export type MaxMet = typeof MaxMet.Type

/** GET /biometric-service/heartRateZones/v2 → array (one entry per sport). */
export const HeartRateZones = Schema.Struct({
  /** DEFAULT | RUNNING | CYCLING | SWIMMING | ROWING */
  sport: str,
  trainingMethod: str,
  restingHeartRateUsed: num,
  lactateThresholdHeartRateUsed: num,
  maxHeartRateUsed: num,
  zone1Floor: num,
  zone2Floor: num,
  zone3Floor: num,
  zone4Floor: num,
  zone5Floor: num
})
export type HeartRateZones = typeof HeartRateZones.Type

/** GET /userprofile-service/userprofile/settings. */
export const UserSettings = Schema.Struct({
  timeZone: str,
  measurementSystem: str,
  /** MONDAY … SUNDAY */
  availableTrainingDays: Schema.optionalWith(Schema.Array(Schema.String), { nullable: true, default: () => [] }),
  preferredLongTrainingDays: Schema.optionalWith(Schema.Array(Schema.String), { nullable: true, default: () => [] })
})
export type UserSettings = typeof UserSettings.Type
