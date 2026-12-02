/**
 * Wellness readings the engines consume (already normalized from Garmin).
 */
import type { IsoDate } from "./dates.ts"

export interface HrvNight {
  readonly date: IsoDate
  readonly lastNightAvg: number | undefined
  readonly weeklyAvg: number | undefined
  /** Garmin HRV status: NONE | POOR | LOW | UNBALANCED | BALANCED | INVALID */
  readonly status: string | undefined
  readonly baselineLow: number | undefined
  readonly baselineHigh: number | undefined
}

export interface RestingHrDay {
  readonly date: IsoDate
  readonly restingHr: number
}

export interface Vo2MaxPoint {
  readonly date: IsoDate
  readonly vo2max: number
}
