/**
 * Normalized activity: the only activity shape the engines see.
 * Built from Garmin's SummarizedActivityDTO in garmin/normalize.ts.
 */
import type { IsoDate } from "./dates.ts"

export type Sport =
  | "run"
  | "trail_run"
  | "hike"
  | "walk"
  | "strength"
  | "mobility"
  | "cardio"
  | "bike"
  | "swim"
  | "other"

export interface Activity {
  readonly id: number
  readonly name: string
  /** Local calendar date the activity started. */
  readonly date: IsoDate
  /** Local start, "YYYY-MM-DD HH:mm:ss" as Garmin reports it. */
  readonly startLocal: string
  readonly typeKey: string
  readonly sport: Sport
  /** Garmin event type is "race". */
  readonly isRace: boolean
  readonly distanceKm: number
  /** Timer duration (what averageHR is computed over). */
  readonly durationMin: number
  readonly elapsedMin: number
  readonly movingMin: number
  readonly elevationGainM: number
  readonly elevationLossM: number
  readonly avgHr: number | undefined
  readonly maxHr: number | undefined
  /** Garmin's EPOC-based activity training load. */
  readonly garminLoad: number | undefined
  readonly aerobicTrainingEffect: number | undefined
  readonly gradeAdjustedSpeedMps: number | undefined
}

/** Garmin activity typeKey → sport family. Exact keys first, then substring heuristics. */
export const classifySport = (typeKey: string): Sport => {
  const k = typeKey.toLowerCase()
  switch (k) {
    case "trail_running":
    case "ultra_run":
    case "obstacle_run":
    case "mountain_running":
      return "trail_run"
    case "hiking":
    case "mountaineering":
    case "rucking":
      return "hike"
    case "strength_training":
      return "strength"
    case "yoga":
    case "pilates":
    case "breathwork":
    case "mobility":
    case "stretching":
      return "mobility"
  }
  if (k.includes("trail")) return "trail_run"
  if (k.includes("run")) return "run"
  if (k.includes("hik") || k.includes("mountaineer")) return "hike"
  if (k.includes("walk")) return "walk"
  if (k.includes("strength")) return "strength"
  if (k.includes("swim")) return "swim"
  if (k.includes("cycl") || k.includes("bik") || k.includes("ride")) return "bike"
  if (k.includes("cardio") || k.includes("hiit") || k.includes("elliptical") || k.includes("stair")) return "cardio"
  return "other"
}

/** Sports that count toward running volume (time on feet, km-effort, vert). */
export const isOnFeet = (s: Sport): boolean => s === "run" || s === "trail_run" || s === "hike"

export const isRunning = (s: Sport): boolean => s === "run" || s === "trail_run"

/**
 * ITRA effort distance: 1 km-effort = 1 km flat or 100 m of climbing.
 * The common currency for comparing trail runs with different vert.
 */
export const kmEffort = (distanceKm: number, elevationGainM: number): number => distanceKm + elevationGainM / 100

export const activityKmEffort = (a: Activity): number => kmEffort(a.distanceKm, a.elevationGainM)
