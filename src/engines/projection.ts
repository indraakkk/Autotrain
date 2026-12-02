/**
 * Race-time projection for a trail/ultra race. Pure and explainable: every number in the
 * output is traceable to an input or a stated assumption.
 *
 *   past races (anchors) ──▶ Riegel scaling on km-effort (k fitted when the data allow)
 *                        ──▶ × fitness factor (VO2 max and aerobic efficiency, then vs now)
 *                        ──▶ weighted by recency, similarity, same course
 *                        ──▶ likely time ± uncertainty  ──▶ goal check
 *   no anchors ──▶ fallback from recent long efforts (low confidence)
 *
 * The estimate is for *current* fitness. The season trajectory (season.ts) supplies the
 * race-morning load the plan leads to; it is reported alongside, not folded into the time,
 * because no published model maps CTL to minutes on a mountain course reliably.
 */
import { Either } from "effect"
import { type Activity, activityKmEffort, kmEffort } from "../domain/activity.ts"
import type { HrZones, PastRace, RaceSpec } from "../domain/athlete.ts"
import { addDays, diffDays, formatDuration, type IsoDate } from "../domain/dates.ts"
import { InsufficientData } from "../domain/errors.ts"
import type { Vo2MaxPoint } from "../domain/wellness.ts"
import { loadOn, longestEffort, median, medianEfficiency, round, roundLoad } from "./load.ts"
import type { SeasonPlan } from "./season.ts"

/** Riegel exponent for ultra-trail on km-effort when it cannot be fitted (road Riegel: 1.06). */
export const DEFAULT_RIEGEL = 1.08
/** Clamp for the combined fitness factor: fitness rarely moves race time more than ±15 % in one cycle. */
export const MAX_FITNESS_SHIFT = 0.15
/** Training long runs are run easier than races; a race at equal effort is ~8 % faster. */
export const RACE_EFFORT_FACTOR = 0.92
const MIN_EF_SAMPLES = 4

export interface ProjectionInput {
  readonly today: IsoDate
  readonly race: RaceSpec
  readonly anchors: ReadonlyArray<PastRace>
  /** Must cover ~120 days before each anchor and before today. */
  readonly activities: ReadonlyArray<Activity>
  readonly vo2max: ReadonlyArray<Vo2MaxPoint>
  readonly hr: HrZones | undefined
  readonly season: SeasonPlan | undefined
}

export interface FitnessSignal {
  readonly then: number
  readonly now: number
  /** Multiplier on race time: >1 = slower than at the anchor. */
  readonly timeFactor: number
  readonly detail: string
}

export interface AnchorResult {
  readonly name: string
  readonly date: IsoDate
  readonly distanceKm: number
  readonly elevationGainM: number
  readonly effortKm: number
  readonly finish: string
  readonly scaledToRace: string
  readonly fitness: {
    readonly vo2max: FitnessSignal | undefined
    readonly efficiency: FitnessSignal | undefined
    readonly factor: number
    readonly note: string
  }
  readonly adjusted: string
  readonly adjustedMin: number
  /** Share of this race in the weighted estimate (all anchors sum to 1). */
  readonly weight: number
  readonly sameCourse: boolean
  readonly loadRaceMorning: ReturnType<typeof roundLoad> | undefined
  readonly longestInBlock: LongEffort | undefined
}

export interface LongEffort {
  readonly date: IsoDate
  readonly name: string
  readonly hours: number
  readonly effortKm: number
  readonly pctOfRaceEffort: number
}

export interface Projection {
  readonly race: {
    readonly name: string
    readonly date: IsoDate
    readonly distanceKm: number
    readonly elevationGainM: number
    readonly effortKm: number
    readonly goalTime: string | undefined
  }
  readonly asOf: IsoDate
  readonly weeksToRace: number
  readonly method: "race-anchors" | "training-only"
  readonly riegel: { readonly exponent: number; readonly source: string }
  readonly anchors: ReadonlyArray<AnchorResult>
  readonly estimate: {
    readonly basis: string
    readonly optimistic: string
    readonly likely: string
    readonly conservative: string
    readonly likelyMin: number
    readonly uncertaintyPct: number
    readonly uncertaintyFrom: ReadonlyArray<string>
  }
  readonly goal: { readonly time: string; readonly fasterNeededPct: number; readonly verdict: string } | undefined
  readonly load: {
    readonly today: ReturnType<typeof roundLoad>
    readonly raceMorning: SeasonPlan["raceMorning"]
    readonly trajectory: string | undefined
  }
  readonly durability: { readonly longestLast8Weeks: LongEffort | undefined }
  readonly assumptions: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

export const riegel = (timeMin: number, fromEffort: number, toEffort: number, k: number): number =>
  timeMin * (toEffort / fromEffort) ** k

/**
 * Least-squares slope of ln(time) on ln(effort), shrunk toward the default with a prior weight of 2 races.
 * Times should already be adjusted to a common fitness, so the slope measures distance scaling only.
 */
export const fitRiegel = (
  races: ReadonlyArray<{ readonly effortKm: number; readonly timeMin: number }>
): { readonly exponent: number; readonly source: string } => {
  const pts = races.map((r) => ({ x: Math.log(r.effortKm), y: Math.log(r.timeMin) }))
  if (pts.length < 2) return { exponent: DEFAULT_RIEGEL, source: `default ${DEFAULT_RIEGEL} (needs 2+ races of different length to fit)` }
  const xs = pts.map((p) => p.x)
  if (Math.exp(Math.max(...xs) - Math.min(...xs)) < 1.3) {
    return { exponent: DEFAULT_RIEGEL, source: `default ${DEFAULT_RIEGEL} (races too similar in effort to fit)` }
  }
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length
  const my = pts.reduce((a, p) => a + p.y, 0) / pts.length
  const slope = pts.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / pts.reduce((a, p) => a + (p.x - mx) ** 2, 0)
  const fitted = clamp(slope, 1.0, 1.25)
  const n = pts.length
  const exponent = (fitted * n + DEFAULT_RIEGEL * 2) / (n + 2)
  return {
    exponent: round(exponent, 3),
    source: `fitted ${slope.toFixed(3)} from ${n} fitness-adjusted races${fitted !== slope ? ` (clamped to ${fitted})` : ""}, ` +
      `shrunk toward ${DEFAULT_RIEGEL}`
  }
}

const latestIn = (points: ReadonlyArray<Vo2MaxPoint>, from: IsoDate, to: IsoDate): Vo2MaxPoint | undefined =>
  points.filter((p) => p.date >= from && p.date <= to).sort((a, b) => (a.date < b.date ? -1 : 1)).pop()

const toLongEffort = (a: Activity | undefined, raceEffort: number): LongEffort | undefined =>
  a === undefined ? undefined : {
    date: a.date,
    name: a.name,
    hours: round(a.durationMin / 60, 2),
    effortKm: round(activityKmEffort(a)),
    pctOfRaceEffort: Math.round((activityKmEffort(a) / raceEffort) * 100)
  }

const fitnessFor = (anchor: PastRace, input: ProjectionInput): AnchorResult["fitness"] => {
  const { today, hr, activities, vo2max } = input
  const vThen = latestIn(vo2max, addDays(anchor.date, -42), anchor.date)
  const vNow = latestIn(vo2max, addDays(today, -42), today)
  const vo2: FitnessSignal | undefined = vThen && vNow
    ? {
      then: vThen.vo2max,
      now: vNow.vo2max,
      timeFactor: vThen.vo2max / vNow.vo2max,
      detail: `Garmin VO2 max ${vThen.vo2max.toFixed(1)} (${vThen.date}) → ${vNow.vo2max.toFixed(1)} (${vNow.date})`
    }
    : undefined
  const eThen = medianEfficiency(activities, hr, addDays(anchor.date, -56), addDays(anchor.date, -8))
  const eNow = medianEfficiency(activities, hr, addDays(today, -42), today)
  const ef: FitnessSignal | undefined =
    eThen.value !== undefined && eNow.value !== undefined && eThen.samples >= MIN_EF_SAMPLES && eNow.samples >= MIN_EF_SAMPLES
      ? {
        then: round(eThen.value, 2),
        now: round(eNow.value, 2),
        timeFactor: eThen.value / eNow.value,
        detail: `aerobic efficiency (steady runs) ${eThen.value.toFixed(2)} [${eThen.samples} runs, 8–1 weeks before] → ` +
          `${eNow.value.toFixed(2)} [${eNow.samples} runs, last 6 weeks]`
      }
      : undefined
  const factors = [vo2, ef].flatMap((s) => (s ? [s.timeFactor] : []))
  if (factors.length === 0) {
    return { vo2max: vo2, efficiency: ef, factor: 1, note: "No fitness comparison possible (no VO2 max or too few steady runs in both periods); assumed unchanged." }
  }
  const raw = Math.exp(factors.reduce((s, f) => s + Math.log(f), 0) / factors.length)
  const factor = clamp(raw, 1 - MAX_FITNESS_SHIFT, 1 + MAX_FITNESS_SHIFT)
  const pct = (1 - factor) * 100
  return {
    vo2max: vo2,
    efficiency: ef,
    factor: round(factor, 4),
    note: `${pct >= 0 ? "Fitter" : "Less fit"} than before this race by ~${Math.abs(pct).toFixed(1)}% ` +
      `(${factors.length === 2 ? "geometric mean of VO2 max and efficiency" : vo2 ? "VO2 max only" : "efficiency only"})` +
      (factor !== raw ? `, clamped from ${((1 - raw) * 100).toFixed(1)}%` : "")
  }
}

export const projectRace = (input: ProjectionInput): Either.Either<Projection, InsufficientData> => {
  const { race, today, hr, activities } = input
  const warnings: Array<string> = []
  const raceEffort = kmEffort(race.distanceKm, race.elevationGainM)
  const weeksToRace = Math.max(0, Math.round(diffDays(race.date, today) / 7))
  if (race.date < today) warnings.push("The race date is in the past.")

  const anchors = input.anchors.filter((a) => a.date < today)
  if (anchors.length < input.anchors.length) warnings.push("Ignored past races dated today or later.")
  const fitnessByAnchor = anchors.map((a) => fitnessFor(a, input))
  const riegelK = fitRiegel(
    anchors.map((a, i) => ({
      effortKm: kmEffort(a.distanceKm, a.elevationGainM),
      timeMin: a.finishTime * (fitnessByAnchor[i] as AnchorResult["fitness"]).factor
    }))
  )
  const k = riegelK.exponent

  const loadToday = roundLoad(loadOn(activities, hr, today))
  const longestRecent = toLongEffort(longestEffort(activities, addDays(today, -56), today), raceEffort)

  const uncertaintyFrom: Array<string> = ["race-day variability of mountain ultras: 5%"]
  let u = 0.05
  let likelyMin: number
  let method: Projection["method"]
  const anchorResults: Array<AnchorResult> = []

  if (anchors.length > 0) {
    method = "race-anchors"
    const rawWeights: Array<number> = []
    for (const [i, a] of anchors.entries()) {
      const effort = kmEffort(a.distanceKm, a.elevationGainM)
      const scaled = riegel(a.finishTime, effort, raceEffort, k)
      const fitness = fitnessByAnchor[i] as AnchorResult["fitness"]
      const adjusted = scaled * fitness.factor
      const sameCourse = Math.abs(a.distanceKm - race.distanceKm) / race.distanceKm <= 0.1 &&
        Math.abs(a.elevationGainM - race.elevationGainM) / Math.max(race.elevationGainM, 1) <= 0.15
      const recency = 0.5 ** (diffDays(today, a.date) / 365)
      const similarity = Math.exp(-Math.abs(Math.log(raceEffort / effort)) / 0.4)
      const weight = recency * similarity * (sameCourse ? 1.5 : 1)
      rawWeights.push(weight)
      const anchorWindow = activities.filter((x) => x.date >= addDays(a.date, -120) && x.date < a.date)
      anchorResults.push({
        name: a.name,
        date: a.date,
        distanceKm: a.distanceKm,
        elevationGainM: a.elevationGainM,
        effortKm: round(effort),
        finish: formatDuration(a.finishTime),
        scaledToRace: formatDuration(scaled),
        fitness,
        adjusted: formatDuration(adjusted),
        adjustedMin: adjusted,
        weight,
        sameCourse,
        loadRaceMorning: anchorWindow.length >= 5 ? roundLoad(loadOn(activities, hr, addDays(a.date, -1))) : undefined,
        longestInBlock: toLongEffort(longestEffort(activities, addDays(a.date, -84), addDays(a.date, -8)), raceEffort)
      })
    }
    // Weights are relative; normalize in log space so tiny weights (old, dissimilar races) never underflow to 0/0.
    const maxLog = Math.max(...rawWeights.map((w) => Math.log(w)))
    const rel = rawWeights.map((w) => Math.exp(Math.log(w) - maxLog))
    const totalW = rel.reduce((s, w) => s + w, 0)
    likelyMin = Math.exp(anchorResults.reduce((s, r, i) => s + (rel[i] as number) * Math.log(r.adjustedMin), 0) / totalW)
    const weightedEffort = Math.exp(
      anchorResults.reduce((s, r, i) => s + (rel[i] as number) * Math.log(kmEffort(r.distanceKm, r.elevationGainM)), 0) / totalW
    )
    anchorResults.forEach((r, i) => {
      anchorResults[i] = { ...r, weight: round((rel[i] as number) / totalW, 3), adjustedMin: round(r.adjustedMin, 1) }
    })
    if (anchors.length === 1) {
      u += 0.03
      uncertaintyFrom.push("single race anchor: +3%")
    }
    const main = [...anchorResults].sort((x, y) => y.weight - x.weight)[0] as AnchorResult
    if (main.fitness.vo2max === undefined && main.fitness.efficiency === undefined) {
      u += 0.03
      uncertaintyFrom.push("no fitness comparison for the main anchor: +3%")
    }
    const extrapolation = Math.abs(Math.log(raceEffort / weightedEffort))
    if (extrapolation > 0.05) {
      const add = 0.02 * Math.min(1, extrapolation / 0.5)
      u += add
      uncertaintyFrom.push(`extrapolating from races of different effort: +${(add * 100).toFixed(1)}%`)
    }
  } else {
    method = "training-only"
    const longs = activities
      .filter((a) => a.date >= addDays(today, -56) && a.date <= today && (a.sport === "run" || a.sport === "trail_run" || a.sport === "hike"))
      .filter((a) => a.durationMin >= 120 && activityKmEffort(a) > 0)
      .sort((a, b) => b.durationMin - a.durationMin)
      .slice(0, 3)
    const est = median(longs.map((a) => riegel(a.durationMin, activityKmEffort(a), raceEffort, k) * RACE_EFFORT_FACTOR))
    if (est === undefined) {
      return Either.left(
        new InsufficientData({
          detail: "no past races in the profile and no on-feet efforts of 2 h+ in the last 8 weeks. " +
            "Add pastRaces to profile.json (name, date, distanceKm, elevationGainM, finishTime)."
        })
      )
    }
    likelyMin = est
    u += 0.1
    uncertaintyFrom.push("no race anchors, projected from training long runs: +10%")
    warnings.push("Low confidence: add past race results to profile.json to calibrate.")
  }

  const horizon = 0.02 * Math.min(1, weeksToRace / 26)
  if (horizon > 0.001) {
    u += horizon
    uncertaintyFrom.push(`${weeksToRace} weeks until the race: +${(horizon * 100).toFixed(1)}%`)
  }

  if (!Number.isFinite(likelyMin) || likelyMin <= 0) {
    return Either.left(new InsufficientData({ detail: "the projection is not numerically meaningful for these inputs" }))
  }
  const optimistic = likelyMin * (1 - u)
  const conservative = likelyMin * (1 + 1.5 * u)

  let goal: Projection["goal"]
  if (race.goalTime !== undefined) {
    const g = race.goalTime
    const fasterNeededPct = round(((likelyMin - g) / likelyMin) * 100, 1)
    const verdict = g >= conservative
      ? "comfortable: the goal is slower than the conservative estimate"
      : g >= likelyMin
      ? "on track: the goal sits between the likely and conservative estimates"
      : g >= optimistic
      ? "within reach on a good day: the goal sits between the optimistic and likely estimates"
      : `stretch: needs ~${fasterNeededPct.toFixed(1)}% more speed than current fitness projects`
    goal = { time: formatDuration(g), fasterNeededPct, verdict }
  }

  const mainAnchor = [...anchorResults].sort((x, y) => y.weight - x.weight)[0]
  const raceMorning = input.season?.raceMorning
  const trajectory = raceMorning && mainAnchor?.loadRaceMorning
    ? `The plan leads to CTL ${raceMorning.ctl} on race morning, vs ${mainAnchor.loadRaceMorning.ctl} before ${mainAnchor.name}` +
      ` (${raceMorning.ctl >= mainAnchor.loadRaceMorning.ctl ? "+" : ""}${round(raceMorning.ctl - mainAnchor.loadRaceMorning.ctl)}). ` +
      "More chronic load usually means more durability late in the race; it is not converted into minutes."
    : raceMorning
    ? `The plan leads to CTL ${raceMorning.ctl} on race morning (TSB ${raceMorning.tsb}).`
    : undefined

  if (!hr) warnings.push("No HR zones: load and efficiency use duration-based estimates.")
  if (input.vo2max.length === 0) warnings.push("No VO2 max history from Garmin.")

  return Either.right({
    race: {
      name: race.name,
      date: race.date,
      distanceKm: race.distanceKm,
      elevationGainM: race.elevationGainM,
      effortKm: round(raceEffort),
      goalTime: race.goalTime !== undefined ? formatDuration(race.goalTime) : undefined
    },
    asOf: today,
    weeksToRace,
    method,
    riegel: riegelK,
    anchors: anchorResults,
    estimate: {
      basis: "current fitness (as if the race were run with today's fitness)",
      optimistic: formatDuration(optimistic),
      likely: formatDuration(likelyMin),
      conservative: formatDuration(conservative),
      likelyMin: round(likelyMin, 1),
      uncertaintyPct: round(u * 100, 1),
      uncertaintyFrom
    },
    goal,
    load: { today: loadToday, raceMorning, trajectory },
    durability: { longestLast8Weeks: longestRecent },
    assumptions: [
      "Effort distance (km-effort) = km + D+ m / 100 (ITRA convention).",
      `Race time scales with effort distance as T ∝ E^k (Riegel), k = ${k} (${riegelK.source}).`,
      "Fitness factor = change in Garmin VO2 max and in aerobic efficiency (km-effort per hour per heartbeat on steady runs) " +
        `from the weeks before each past race to the last 6 weeks, clamped to ±${MAX_FITNESS_SHIFT * 100}%.`,
      "Past races are weighted by recency (half-life 1 year), similarity in effort, and same course (×1.5).",
      "Range: optimistic = likely × (1 − u), conservative = likely × (1 + 1.5u); ultra outcomes skew slow (heat, night, stomach).",
      "Not modeled: weather, course changes, aid-station time, nutrition, cut-offs."
    ],
    warnings
  })
}
