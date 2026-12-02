/**
 * Training load: per-activity stress, daily series, CTL/ATL/TSB, weekly volume.
 * Pure functions of (activities, HR profile, dates).
 */
import { type Activity, activityKmEffort, isOnFeet, isRunning, type Sport } from "../domain/activity.ts"
import type { HrZones } from "../domain/athlete.ts"
import { addDays, dateRange, type IsoDate, mondayOf } from "../domain/dates.ts"

export const CTL_DAYS = 42
export const ATL_DAYS = 7

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
export const round = (x: number, digits = 1) => {
  const f = 10 ** digits
  return Math.round(x * f) / f
}

export const median = (xs: ReadonlyArray<number>): number | undefined => {
  if (xs.length === 0) return undefined
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

export const mean = (xs: ReadonlyArray<number>): number | undefined =>
  xs.length === 0 ? undefined : xs.reduce((a, b) => a + b, 0) / xs.length

// ---------------------------------------------------------------------------
// Per-activity stress
// ---------------------------------------------------------------------------

/** Banister TRIMP with the classic exponential weighting (b = 1.92). */
export const trimp = (durationMin: number, avgHr: number, hr: Pick<HrZones, "max" | "rest">): number => {
  const reserve = hr.max - hr.rest
  if (reserve <= 0 || durationMin <= 0) return 0
  const x = clamp((avgHr - hr.rest) / reserve, 0, 1)
  return durationMin * x * 0.64 * Math.exp(1.92 * x)
}

/** hrTSS: TRIMP scaled so that 60 minutes at lactate-threshold HR scores 100 (TSS-like units). */
export const hrTss = (durationMin: number, avgHr: number, hr: HrZones): number => {
  const ref = trimp(60, hr.lactateThreshold, hr)
  return ref > 0 ? (100 * trimp(durationMin, avgHr, hr)) / ref : 0
}

/**
 * Stress per hour when HR cannot be used. Roughly easy-aerobic TSS rates (IF ≈ 0.7–0.75);
 * strength and mobility are always estimated, because HR understates their load.
 */
export const ESTIMATED_STRESS_PER_HOUR: Readonly<Record<Sport, number>> = {
  run: 55,
  trail_run: 60,
  hike: 40,
  walk: 20,
  strength: 35,
  mobility: 10,
  cardio: 45,
  bike: 45,
  swim: 50,
  other: 30
}

export type StressSource = "hr" | "estimate"

export const activityStress = (
  a: Activity,
  hr: HrZones | undefined
): { readonly stress: number; readonly source: StressSource } => {
  const hrUsable = hr !== undefined && a.avgHr !== undefined && a.sport !== "strength" && a.sport !== "mobility"
  if (hrUsable) return { stress: hrTss(a.durationMin, a.avgHr as number, hr), source: "hr" }
  return { stress: (a.durationMin / 60) * ESTIMATED_STRESS_PER_HOUR[a.sport], source: "estimate" }
}

// ---------------------------------------------------------------------------
// Daily series and CTL / ATL / TSB
// ---------------------------------------------------------------------------

export interface DailyStress {
  readonly date: IsoDate
  readonly stress: number
}

export const dailyStress = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  from: IsoDate,
  to: IsoDate
): ReadonlyArray<DailyStress> => {
  const byDate = new Map<IsoDate, number>()
  for (const a of activities) {
    if (a.date < from || a.date > to) continue
    byDate.set(a.date, (byDate.get(a.date) ?? 0) + activityStress(a, hr).stress)
  }
  return dateRange(from, to).map((date) => ({ date, stress: byDate.get(date) ?? 0 }))
}

export interface LoadState {
  /** Chronic training load ("fitness"), 42-day exponentially weighted average of daily stress. */
  readonly ctl: number
  /** Acute training load ("fatigue"), 7-day exponentially weighted average. */
  readonly atl: number
}

export interface LoadPoint extends LoadState {
  readonly date: IsoDate
  readonly stress: number
  /** Form going into this day: yesterday's CTL − yesterday's ATL (TrainingPeaks convention). */
  readonly tsb: number
}

const decay = (days: number) => 1 - Math.exp(-1 / days)

export const stepLoad = (state: LoadState, stress: number): LoadState => ({
  ctl: state.ctl + (stress - state.ctl) * decay(CTL_DAYS),
  atl: state.atl + (stress - state.atl) * decay(ATL_DAYS)
})

/** Runs the load model over a contiguous daily series, starting from `seed`. */
export const loadSeries = (
  days: ReadonlyArray<DailyStress>,
  seed: LoadState = { ctl: 0, atl: 0 }
): ReadonlyArray<LoadPoint> => {
  const out: Array<LoadPoint> = []
  let state = seed
  for (const d of days) {
    const tsb = state.ctl - state.atl
    state = stepLoad(state, d.stress)
    out.push({ date: d.date, stress: d.stress, ctl: state.ctl, atl: state.atl, tsb })
  }
  return out
}

/**
 * CTL/ATL/TSB on `asOf`, warming up from zero over `warmupDays` of history.
 * 120 days of warm-up puts the zero-seed error under 6 % of CTL.
 */
export const loadOn = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  asOf: IsoDate,
  warmupDays = 120
): LoadPoint => {
  const series = loadSeries(dailyStress(activities, hr, addDays(asOf, -warmupDays), asOf))
  return series[series.length - 1] as LoadPoint
}

export const roundLoad = (p: LoadState & { readonly tsb?: number }) => ({
  ctl: round(p.ctl),
  atl: round(p.atl),
  ...(p.tsb !== undefined ? { tsb: round(p.tsb) } : {})
})

// ---------------------------------------------------------------------------
// Weekly volume
// ---------------------------------------------------------------------------

export interface WeekSummary {
  readonly weekStart: IsoDate
  /** Run + trail run + hike, timer minutes. */
  readonly onFeetMin: number
  readonly onFeetKm: number
  readonly elevationGainM: number
  readonly kmEffort: number
  readonly longestMin: number
  readonly longestKmEffort: number
  readonly stress: number
  readonly strengthSessions: number
  readonly activityCount: number
}

export const weekSummary = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  weekStart: IsoDate
): WeekSummary => {
  const end = addDays(weekStart, 6)
  const inWeek = activities.filter((a) => a.date >= weekStart && a.date <= end)
  const feet = inWeek.filter((a) => isOnFeet(a.sport))
  return {
    weekStart,
    onFeetMin: feet.reduce((s, a) => s + a.durationMin, 0),
    onFeetKm: feet.reduce((s, a) => s + a.distanceKm, 0),
    elevationGainM: feet.reduce((s, a) => s + a.elevationGainM, 0),
    kmEffort: feet.reduce((s, a) => s + activityKmEffort(a), 0),
    longestMin: feet.reduce((m, a) => Math.max(m, a.durationMin), 0),
    longestKmEffort: feet.reduce((m, a) => Math.max(m, activityKmEffort(a)), 0),
    stress: inWeek.reduce((s, a) => s + activityStress(a, hr).stress, 0),
    strengthSessions: inWeek.filter((a) => a.sport === "strength").length,
    activityCount: inWeek.length
  }
}

/** Week summaries for every Monday from mondayOf(from) to mondayOf(to), oldest first. */
export const weeklySummaries = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  from: IsoDate,
  to: IsoDate
): ReadonlyArray<WeekSummary> => {
  const out: Array<WeekSummary> = []
  for (let w = mondayOf(from); w <= to; w = addDays(w, 7)) out.push(weekSummary(activities, hr, w))
  return out
}

export const roundWeek = (w: WeekSummary) => ({
  weekStart: w.weekStart,
  hours: round(w.onFeetMin / 60, 2),
  km: round(w.onFeetKm),
  vertM: Math.round(w.elevationGainM),
  kmEffort: round(w.kmEffort),
  longestMin: Math.round(w.longestMin),
  stress: Math.round(w.stress),
  strengthSessions: w.strengthSessions,
  activities: w.activityCount
})

// ---------------------------------------------------------------------------
// Pace and efficiency
// ---------------------------------------------------------------------------

/** Fallback easy paces in minutes per km-effort when there are too few runs to measure. */
export const DEFAULT_EASY_PACE: Readonly<Record<"road" | "trail", number>> = { road: 6.8, trail: 9 }

export interface EasyPace {
  readonly minPerKmEffort: number
  readonly samples: number
  readonly source: string
}

/**
 * Easy pace in minutes per km-effort for road runs ("run") or trail runs/hikes ("trail"), from
 * sessions of 30+ minutes below zone 3 (all such sessions when HR zones are unknown or too few
 * are easy). Used only to translate planned minutes into distance estimates.
 */
export const easyEffortPace = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  terrain: "road" | "trail"
): EasyPace => {
  const sessions = activities.filter((a) =>
    (terrain === "road" ? a.sport === "run" : a.sport === "trail_run") && a.durationMin >= 30 && activityKmEffort(a) > 0 && !a.isRace
  )
  const easy = hr ? sessions.filter((a) => a.avgHr !== undefined && a.avgHr < hr.floors[2]) : []
  const pick = easy.length >= 3
    ? { xs: easy, source: `easy ${terrain} runs (below zone 3)` }
    : { xs: sessions, source: `all ${terrain} runs` }
  const m = median(pick.xs.map((a) => a.durationMin / activityKmEffort(a)))
  return m === undefined || pick.xs.length < 3
    ? { minPerKmEffort: DEFAULT_EASY_PACE[terrain], samples: pick.xs.length, source: `default (fewer than 3 ${terrain} runs)` }
    : { minPerKmEffort: m, samples: pick.xs.length, source: pick.source }
}

/**
 * Aerobic efficiency of a steady run: km-effort per hour per beat, ×1000.
 * Higher = more ground covered per heartbeat. Hard sessions (avg HR at/above threshold),
 * races and runs under 40 min are excluded because they measure something else.
 */
export const efficiencyIndex = (a: Activity, hr: HrZones | undefined): number | undefined => {
  if (!isRunning(a.sport) || a.isRace || a.avgHr === undefined || a.durationMin < 40) return undefined
  if (hr && a.avgHr >= hr.lactateThreshold) return undefined
  const effort = activityKmEffort(a)
  if (effort <= 0) return undefined
  return (effort / (a.durationMin / 60) / a.avgHr) * 1000
}

export const medianEfficiency = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  from: IsoDate,
  to: IsoDate
): { readonly value: number | undefined; readonly samples: number } => {
  const xs = activities
    .filter((a) => a.date >= from && a.date <= to)
    .flatMap((a) => {
      const e = efficiencyIndex(a, hr)
      return e === undefined ? [] : [e]
    })
  return { value: median(xs), samples: xs.length }
}

/** Longest on-feet activity in a window. */
export const longestEffort = (
  activities: ReadonlyArray<Activity>,
  from: IsoDate,
  to: IsoDate
): Activity | undefined =>
  activities
    .filter((a) => isOnFeet(a.sport) && a.date >= from && a.date <= to)
    .reduce<Activity | undefined>((best, a) => (best === undefined || a.durationMin > best.durationMin ? a : best), undefined)

