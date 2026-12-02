/**
 * Periodization: which phase a week is in, and how big it should be.
 *
 * Phases are counted backwards from the goal race week, so the plan always lands on race day:
 *
 *   weeksToRace  ≥14 base │ 6–13 build │ 2–5 peak │ 1 taper │ 0 race │ −1,−2 recovery │ <−2 maintenance
 *
 * Every 4th week before the taper is a down week (3:1), also counted from the race, so the
 * last down week falls right before the final three peak weeks.
 *
 * Volume is in hours on feet (run + trail run + hike). Time, not distance, is the robust unit
 * for trail: a 10 km-effort week on technical terrain and on a flat road are very different.
 */
import { addDays, diffDays, type IsoDate, mondayOf, toDayNumber } from "../domain/dates.ts"

export const PHASES = ["base", "build", "peak", "taper", "race", "recovery", "maintenance"] as const
export type Phase = (typeof PHASES)[number]

export interface PhaseInfo {
  readonly phase: Phase
  /** Whole weeks from this week's Monday to the race week's Monday; undefined without a goal race. */
  readonly weeksToRace: number | undefined
  readonly downWeek: boolean
}

export const phaseFor = (weekStart: IsoDate, raceDate: IsoDate | undefined): PhaseInfo => {
  if (raceDate === undefined) {
    // No race: maintenance with a calendar-fixed 3:1 rhythm.
    const weekIndex = Math.floor((toDayNumber(mondayOf(weekStart)) + 3) / 7)
    return { phase: "maintenance", weeksToRace: undefined, downWeek: weekIndex % 4 === 3 }
  }
  const w = Math.round(diffDays(mondayOf(raceDate), mondayOf(weekStart)) / 7)
  if (w < -2) return { phase: "maintenance", weeksToRace: w, downWeek: false }
  if (w < 0) return { phase: "recovery", weeksToRace: w, downWeek: false }
  if (w === 0) return { phase: "race", weeksToRace: w, downWeek: false }
  if (w === 1) return { phase: "taper", weeksToRace: w, downWeek: false }
  const downWeek = (w - 2) % 4 === 3
  if (w <= 5) return { phase: "peak", weeksToRace: w, downWeek }
  if (w <= 13) return { phase: "build", weeksToRace: w, downWeek }
  return { phase: "base", weeksToRace: w, downWeek }
}

/** What the recent weeks looked like, most recent first. */
export interface VolumeHistory {
  /** On-feet hours of the last (up to) 4 complete weeks, most recent first. */
  readonly recentHours: ReadonlyArray<number>
  /** Longest single on-feet session in those weeks, minutes. */
  readonly recentLongestMin: number
  /** Mean weekly elevation gain in those weeks, meters. */
  readonly recentWeeklyVertM: number
}

export interface TargetContext {
  readonly maxWeeklyHours: number
  readonly startingWeeklyHours: number
  /** Meters of climbing per hour the goal race demands (D+ / expected race hours). */
  readonly raceVertPerHour: number
  readonly strengthOverride: number | undefined
}

export interface WeekTarget {
  readonly hours: number
  readonly longRunMin: number
  readonly vertM: number
  readonly qualitySessions: number
  readonly strengthSessions: number
  readonly backToBack: boolean
  /** Human-readable reasons for every number above. */
  readonly rationale: ReadonlyArray<string>
}

/** Acute:chronic cap: a week may not exceed 1.2 × the 4-week average. */
export const ACWR_CAP = 1.2
/** Reference volume never drops below this fraction of the best of the last 4 weeks. */
export const RESUME_FRACTION = 0.95
const GROWTH: Readonly<Record<Phase, number>> = {
  base: 1.06,
  build: 1.06,
  peak: 1.04,
  maintenance: 1.0,
  taper: 1,
  race: 1,
  recovery: 1
}
const LONG_SHARE: Readonly<Record<Phase, number>> = {
  base: 0.3,
  build: 0.33,
  peak: 0.4,
  maintenance: 0.3,
  taper: 0.3,
  race: 0,
  recovery: 0.3
}
const LONG_CAP_MIN: Readonly<Record<Phase, number>> = {
  base: 180,
  build: 240,
  peak: 330,
  maintenance: 150,
  taper: 150,
  race: 0,
  recovery: 90
}
const VERT_FACTOR: Readonly<Record<Phase, number>> = {
  base: 0.5,
  build: 0.75,
  peak: 1,
  maintenance: 0.5,
  taper: 0.5,
  race: 0.25,
  recovery: 0.3
}
const QUALITY: Readonly<Record<Phase, number>> = {
  base: 1,
  build: 2,
  peak: 2,
  maintenance: 1,
  taper: 1,
  race: 0,
  recovery: 0
}
const STRENGTH: Readonly<Record<Phase, number>> = {
  base: 2,
  build: 2,
  peak: 1,
  maintenance: 2,
  taper: 1,
  race: 0,
  recovery: 1
}

const roundTo = (x: number, step: number) => Math.round(x / step) * step
const mean = (xs: ReadonlyArray<number>) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length)

export const weekTarget = (info: PhaseInfo, history: VolumeHistory, ctx: TargetContext): WeekTarget => {
  const why: Array<string> = []
  const hasHistory = history.recentHours.some((h) => h > 0)
  const chronic = hasHistory ? mean(history.recentHours) : ctx.startingWeeklyHours
  const last = hasHistory ? (history.recentHours[0] ?? 0) : ctx.startingWeeklyHours
  const peakRef = hasHistory ? Math.max(...history.recentHours) : ctx.startingWeeklyHours
  if (!hasHistory) why.push(`No on-feet history: starting from ${ctx.startingWeeklyHours} h/week.`)
  // After a down week, resume near the pre-down level instead of restarting from the dip.
  const ref = Math.max(last, chronic, RESUME_FRACTION * peakRef)
  const { phase, downWeek } = info

  // --- hours
  let hours: number
  switch (phase) {
    case "taper":
      hours = peakRef * 0.6
      why.push(`Taper: 60% of recent peak week (${peakRef.toFixed(1)} h).`)
      break
    case "race":
      hours = peakRef * 0.35
      why.push(`Race week: 35% of recent peak week, race not included.`)
      break
    case "recovery":
      hours = chronic * (info.weeksToRace === -1 ? 0.4 : 0.6)
      why.push(`Post-race recovery: ${info.weeksToRace === -1 ? 40 : 60}% of the pre-race average.`)
      break
    default:
      if (downWeek) {
        hours = ref * 0.7
        why.push(`Down week (3:1 cycle): 70% of the reference ${ref.toFixed(1)} h.`)
      } else {
        hours = ref * GROWTH[phase]
        why.push(
          `${phase} week: reference ${ref.toFixed(1)} h (max of last week ${last.toFixed(1)} h, ` +
            `4-week avg ${chronic.toFixed(1)} h, ${RESUME_FRACTION} × best recent week ${peakRef.toFixed(1)} h) × ${GROWTH[phase]}.`
        )
        if (hasHistory && hours > chronic * ACWR_CAP) {
          hours = chronic * ACWR_CAP
          why.push(`Capped at ${ACWR_CAP} × 4-week average (acute:chronic ratio).`)
        }
      }
  }
  if (hours > ctx.maxWeeklyHours) {
    hours = ctx.maxWeeklyHours
    why.push(`Capped at max weekly hours ${ctx.maxWeeklyHours}.`)
  }
  hours = Math.max(1.5, roundTo(hours, 0.25))

  // --- long run
  const longCapProgression = history.recentLongestMin > 0
    ? Math.max(history.recentLongestMin * 1.15, history.recentLongestMin + 20)
    : 90
  let longRunMin: number
  if (phase === "race") {
    longRunMin = 0
  } else if (phase === "taper") {
    longRunMin = Math.min(Math.max(history.recentLongestMin * 0.5, 60), LONG_CAP_MIN.taper)
    why.push("Taper long run: half of the recent longest, 60–150 min.")
  } else {
    longRunMin = Math.min(hours * 60 * LONG_SHARE[phase], LONG_CAP_MIN[phase], longCapProgression)
    if (downWeek && history.recentLongestMin > 0) longRunMin = Math.min(longRunMin, history.recentLongestMin * 0.7)
    longRunMin = Math.max(longRunMin, Math.min(45, hours * 60 * 0.5))
    if (longRunMin === longCapProgression) {
      why.push(`Long run capped by progression: recent longest ${Math.round(history.recentLongestMin)} min +15% / +20 min.`)
    }
  }
  longRunMin = roundTo(longRunMin, 5)

  // --- vert
  let vertM = hours * ctx.raceVertPerHour * VERT_FACTOR[phase] * (downWeek ? 0.6 : 1)
  if (history.recentWeeklyVertM > 0) {
    const cap = Math.max(history.recentWeeklyVertM * 1.25, history.recentWeeklyVertM + 400)
    if (vertM > cap) {
      vertM = cap
      why.push(`Vert capped at recent weekly average ${Math.round(history.recentWeeklyVertM)} m +25% / +400 m.`)
    }
  }
  vertM = roundTo(vertM, 50)

  // --- sessions
  let qualitySessions = downWeek ? 0 : QUALITY[phase]
  if (hours < 3) qualitySessions = Math.min(qualitySessions, 1)
  const baseStrength = downWeek ? 1 : STRENGTH[phase]
  const strengthSessions = ctx.strengthOverride === undefined
    ? baseStrength
    : phase === "taper" || phase === "race" || phase === "recovery" || downWeek
    ? Math.min(ctx.strengthOverride, baseStrength)
    : ctx.strengthOverride
  const backToBack = phase === "peak" && !downWeek && hours >= 6

  return { hours, longRunMin, vertM, qualitySessions, strengthSessions, backToBack, rationale: why }
}

/** Climbing rate the race demands. Without a race, a generic hilly-trail 120 m/h. */
export const raceVertPerHour = (
  race: { readonly elevationGainM: number; readonly distanceKm: number } | undefined,
  expectedRaceMinutes: number | undefined
): number => {
  if (race === undefined) return 120
  const minutes = expectedRaceMinutes ?? (race.distanceKm + race.elevationGainM / 100) * 10
  return minutes > 0 ? race.elevationGainM / (minutes / 60) : 120
}

/** The Mondays from `from` to `to` inclusive (both snapped to Mondays). */
export const mondaysBetween = (from: IsoDate, to: IsoDate): ReadonlyArray<IsoDate> => {
  const out: Array<IsoDate> = []
  for (let w = mondayOf(from); w <= mondayOf(to); w = addDays(w, 7)) out.push(w)
  return out
}
