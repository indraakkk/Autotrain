/**
 * Garmin DTO → domain. Pure, total functions: after this point nothing touches Garmin's shapes.
 */
import { type Activity, classifySport } from "../domain/activity.ts"
import type { GarminTrainingPrefs, GarminZoneConfig } from "../domain/athlete.ts"
import { type IsoDate, WEEKDAYS, type Weekday } from "../domain/dates.ts"
import type { DailySleep, HeartRateZones, SummarizedActivity, UserSettings } from "./schemas.ts"

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const positive = (n: number | undefined): number | undefined => (n !== undefined && n > 0 ? n : undefined)

/** Returns undefined when the activity has no usable local start date. */
export const toActivity = (dto: SummarizedActivity): Activity | undefined => {
  const date = dto.startTimeLocal.slice(0, 10)
  if (!ISO_DATE_RE.test(date)) return undefined
  const typeKey = dto.activityType?.typeKey ?? "other"
  const durationS = dto.duration ?? dto.movingDuration ?? dto.elapsedDuration ?? 0
  return {
    id: dto.activityId,
    name: dto.activityName ?? typeKey,
    date: date as IsoDate,
    startLocal: dto.startTimeLocal,
    typeKey,
    sport: classifySport(typeKey),
    isRace: dto.eventType?.typeKey === "race",
    distanceKm: (dto.distance ?? 0) / 1000,
    durationMin: durationS / 60,
    elapsedMin: (dto.elapsedDuration ?? durationS) / 60,
    movingMin: (dto.movingDuration ?? durationS) / 60,
    elevationGainM: dto.elevationGain ?? 0,
    elevationLossM: dto.elevationLoss ?? 0,
    avgHr: positive(dto.averageHR),
    maxHr: positive(dto.maxHR),
    garminLoad: positive(dto.activityTrainingLoad),
    aerobicTrainingEffect: dto.aerobicTrainingEffect,
    gradeAdjustedSpeedMps: positive(dto.avgGradeAdjustedSpeed)
  }
}

export const toZoneConfig = (dto: HeartRateZones): GarminZoneConfig => ({
  sport: dto.sport,
  max: positive(dto.maxHeartRateUsed),
  rest: positive(dto.restingHeartRateUsed),
  lactateThreshold: positive(dto.lactateThresholdHeartRateUsed),
  floors: [
    positive(dto.zone1Floor),
    positive(dto.zone2Floor),
    positive(dto.zone3Floor),
    positive(dto.zone4Floor),
    positive(dto.zone5Floor)
  ]
})

const asWeekdays = (xs: ReadonlyArray<string>): ReadonlyArray<Weekday> =>
  WEEKDAYS.filter((d) => xs.some((x) => x.toUpperCase() === d))

export const toTrainingPrefs = (dto: UserSettings): GarminTrainingPrefs => ({
  availableDays: asWeekdays(dto.availableTrainingDays),
  preferredLongDays: asWeekdays(dto.preferredLongTrainingDays),
  // Garmin uses "gmt" as a placeholder zone in some accounts.
  timeZone: dto.timeZone && dto.timeZone.includes("/") ? dto.timeZone : undefined
})

export interface SleepNight {
  readonly date: IsoDate
  readonly sleepHours: number | undefined
  readonly score: number | undefined
  readonly quality: string | undefined
  readonly deepHours: number | undefined
  readonly remHours: number | undefined
  readonly avgSleepStress: number | undefined
  readonly avgHr: number | undefined
}

const hours = (s: number | undefined) => (s === undefined ? undefined : Math.round((s / 3600) * 100) / 100)

export const toSleepNight = (dto: DailySleep): SleepNight => {
  const overall = dto.sleepScores?.["overall"]
  return {
    date: dto.calendarDate as IsoDate,
    sleepHours: hours(dto.sleepTimeSeconds),
    score: overall?.value,
    quality: overall?.qualifierKey,
    deepHours: hours(dto.deepSleepSeconds),
    remHours: hours(dto.remSleepSeconds),
    avgSleepStress: dto.avgSleepStress,
    avgHr: dto.avgHeartRate
  }
}
