/**
 * Weekly training menu (running + functional strength). Pure and deterministic:
 * the same inputs always give the same week.
 *
 *   history ──▶ baseline (last 4 complete weeks)
 *   goal race ──▶ phase (base / build / peak / taper / race / recovery / maintenance)
 *   baseline + phase ──▶ week target (hours, long run, vert, quality, strength)   periodization.ts
 *   HRV + TSB ──▶ readiness ──▶ adjusted target
 *   adjusted target + availability ──▶ day layout ──▶ sessions with HR ranges
 */
import type { Activity } from "../domain/activity.ts"
import type { Athlete, HrZones } from "../domain/athlete.ts"
import {
  addDays,
  diffDays,
  formatDuration,
  indexOfWeekday,
  type IsoDate,
  minDate,
  mondayOf,
  WEEKDAYS,
  type Weekday,
  weekdayIndex
} from "../domain/dates.ts"
import type { HrvNight } from "../domain/wellness.ts"
import { type EasyPace, easyEffortPace, loadOn, round, roundLoad, roundWeek, type WeekSummary, weekSummary } from "./load.ts"
import {
  type Phase,
  phaseFor,
  type PhaseInfo,
  raceVertPerHour,
  type VolumeHistory,
  weekTarget,
  type WeekTarget
} from "./periodization.ts"
import { type StrengthSession, strengthSession } from "./strength.ts"

export type SessionKind =
  | "long_run"
  | "back_to_back"
  | "easy"
  | "recovery"
  | "hill_sprints"
  | "hill_repeats"
  | "tempo"
  | "vert"
  | "sharpening"
  | "shakeout"
  | "race"
  | "strength"
  | "rest"

export interface Intensity {
  readonly zones: string
  readonly hrLow: number | undefined
  readonly hrHigh: number | undefined
}

export interface PlannedSession {
  readonly kind: SessionKind
  readonly title: string
  readonly durationMin: number
  readonly estKmEffort: number | undefined
  readonly estDistanceKm: number | undefined
  readonly vertM: number | undefined
  readonly intensity: Intensity | undefined
  readonly structure: ReadonlyArray<string>
  readonly strength: StrengthSession | undefined
}

export interface PlannedDay {
  readonly date: IsoDate
  readonly weekday: Weekday
  readonly sessions: ReadonlyArray<PlannedSession>
}

export type ReadinessLevel = "ready" | "caution" | "recover" | "unknown" | "not_applicable"

export interface Readiness {
  readonly level: ReadinessLevel
  readonly reasons: ReadonlyArray<string>
}

export interface MenuOverrides {
  readonly phase?: Phase | undefined
  readonly downWeek?: boolean | undefined
  readonly days?: ReadonlyArray<Weekday> | undefined
  readonly longRunDay?: Weekday | undefined
  readonly maxWeeklyHours?: number | undefined
}

export interface MenuInput {
  /** Monday of the week to plan. */
  readonly weekStart: IsoDate
  readonly today: IsoDate
  readonly athlete: Athlete
  /** At least the 5 weeks before `weekStart` (and up to `today`); 120 days gives accurate load. */
  readonly activities: ReadonlyArray<Activity>
  /** Recent nights; used only when planning the current or next week. */
  readonly hrv: ReadonlyArray<HrvNight>
  readonly overrides?: MenuOverrides | undefined
}

export interface WeekMenu {
  readonly weekStart: IsoDate
  readonly phase: Phase
  readonly downWeek: boolean
  readonly weeksToRace: number | undefined
  readonly goalRace: { readonly name: string; readonly date: IsoDate } | undefined
  readonly target: Omit<WeekTarget, "rationale">
  readonly planned: {
    readonly hours: number
    readonly estKmEffort: number
    readonly vertM: number
    readonly runSessions: number
    readonly strengthSessions: number
  }
  readonly days: ReadonlyArray<PlannedDay>
  readonly basis: {
    readonly baselineWeeks: ReadonlyArray<ReturnType<typeof roundWeek>>
    readonly easyPace: { readonly road: EasyPace; readonly trail: EasyPace }
    readonly loadToday: ReturnType<typeof roundLoad>
    readonly readiness: Readiness
    readonly hrZones: HrZones | undefined
    readonly availability: { readonly days: ReadonlyArray<Weekday>; readonly longRunDay: Weekday; readonly source: string }
    readonly completedThisWeek: ReturnType<typeof roundWeek> | undefined
  }
  readonly rationale: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

export const assessReadiness = (hrv: ReadonlyArray<HrvNight>, tsb: number, today: IsoDate): Readiness => {
  const nights = hrv.filter((h) => h.date > addDays(today, -5) && h.date <= today)
  const statuses = nights.map((h) => (h.status ?? "NONE").toUpperCase())
  const low = statuses.filter((s) => s === "LOW" || s === "POOR").length
  const unbalanced = statuses.filter((s) => s === "UNBALANCED").length
  const reasons: Array<string> = []
  if (nights.length > 0) {
    reasons.push(`HRV last ${nights.length} nights: ${statuses.join(", ")}.`)
  } else {
    reasons.push("No HRV readings in the last 5 nights.")
  }
  reasons.push(`Form (TSB) today ${tsb.toFixed(1)}.`)
  if (low >= 3 || tsb < -35) return { level: "recover", reasons }
  if (low >= 2 || unbalanced >= 3 || tsb < -25) return { level: "caution", reasons }
  return { level: "ready", reasons }
}

const applyReadiness = (t: WeekTarget, r: Readiness): { target: WeekTarget; notes: ReadonlyArray<string> } => {
  switch (r.level) {
    case "recover":
      return {
        target: {
          ...t,
          hours: Math.max(1.5, Math.round(t.hours * 0.7 * 4) / 4),
          longRunMin: Math.round((t.longRunMin * 0.75) / 5) * 5,
          qualitySessions: 0,
          backToBack: false
        },
        notes: ["Readiness RECOVER: −30% volume, no quality sessions, long run −25%."]
      }
    case "caution":
      return {
        target: {
          ...t,
          hours: Math.max(1.5, Math.round(t.hours * 0.85 * 4) / 4),
          qualitySessions: Math.min(t.qualitySessions, 1),
          backToBack: false
        },
        notes: ["Readiness CAUTION: −15% volume, at most one quality session, no back-to-back."]
      }
    default:
      return { target: t, notes: [] }
  }
}

// ---------------------------------------------------------------------------
// Day layout
// ---------------------------------------------------------------------------

interface Layout {
  readonly long: number
  readonly backToBack: number | undefined
  readonly rest: number | undefined
  readonly quality: ReadonlyArray<number>
  readonly easy: ReadonlyArray<number>
  readonly strength: ReadonlyArray<number>
  readonly notes: ReadonlyArray<string>
}

const mod7 = (n: number) => ((n % 7) + 7) % 7
const circularGap = (a: number, b: number) => Math.min(mod7(a - b), mod7(b - a))

/**
 * Places sessions on weekdays (0 = Monday). Constraints, in priority order:
 *   long run on the long-run day; back-to-back on an adjacent day of the same week;
 *   a full rest day right after the long-run block when all 7 days are available;
 *   quality sessions never the day before or after the long-run block, never adjacent to each other;
 *   strength stacked on quality days first ("hard days hard"), never the day before the long run,
 *   two strength sessions at least 2 days apart when possible.
 */
export const layoutWeek = (p: {
  readonly available: ReadonlyArray<number>
  readonly longDay: number
  readonly backToBack: boolean
  readonly qualityCount: number
  readonly easyCount: number
  readonly strengthCount: number
}): Layout => {
  const notes: Array<string> = []
  const avail = new Set(p.available)
  const used = new Set<number>([p.longDay])
  let b2b: number | undefined
  if (p.backToBack) {
    if (p.longDay + 1 <= 6 && avail.has(p.longDay + 1)) b2b = p.longDay + 1
    else if (p.longDay - 1 >= 0 && avail.has(p.longDay - 1)) b2b = p.longDay - 1
    else notes.push("Back-to-back skipped: no available day next to the long run.")
    if (b2b !== undefined) used.add(b2b)
  }
  const blockStart = b2b !== undefined && b2b < p.longDay ? b2b : p.longDay
  const blockEnd = b2b !== undefined && b2b > p.longDay ? b2b : p.longDay
  const rest = avail.size === 7 ? mod7(blockEnd + 1) : undefined
  if (rest !== undefined) used.add(rest)

  const dayBeforeBlock = mod7(blockStart - 1)
  const dayAfterBlock = mod7(blockEnd + 1)
  const free = (d: number) => avail.has(d) && !used.has(d)

  // Quality: 3 and 5 days after the long run starts (Tue/Thu for a Saturday long run), then alternatives.
  const qualityPrefs = [3, 5, 4, 2, 6, 1].map((o) => mod7(blockStart + o))
  const quality: Array<number> = []
  for (let i = 0; i < p.qualityCount; i++) {
    const strict = qualityPrefs.find((d) =>
      free(d) && d !== dayBeforeBlock && d !== dayAfterBlock && quality.every((q) => circularGap(q, d) >= 2)
    )
    const relaxed = strict ?? qualityPrefs.find((d) => free(d) && d !== dayBeforeBlock && quality.every((q) => q !== d))
    if (relaxed === undefined) {
      notes.push("Not enough available days for every quality session; dropped one.")
      break
    }
    if (strict === undefined) notes.push(`Quality session on ${WEEKDAYS[relaxed]} sits next to another hard day (few available days).`)
    quality.push(relaxed)
    used.add(relaxed)
  }

  // Easy: recovery run the day after the long-run block, then mid-week, then the day before the long run.
  const easyPrefs = [1, 4, 6, 2, 3, 5].map((o) => mod7(blockEnd + o))
  const easy: Array<number> = []
  for (const d of easyPrefs) {
    if (easy.length >= p.easyCount) break
    if (free(d)) {
      easy.push(d)
      used.add(d)
    }
  }

  // Strength: quality days, then easy days, then free non-running days.
  const runDays = new Set([p.longDay, ...(b2b !== undefined ? [b2b] : []), ...quality, ...easy])
  const strengthCandidates = [
    ...qualityPrefs.filter((d) => quality.includes(d)),
    ...easyPrefs.filter((d) => easy.includes(d)),
    ...easyPrefs.filter((d) => free(d) && !runDays.has(d))
  ].filter((d) => d !== dayBeforeBlock && d !== p.longDay && d !== b2b && d !== rest)
  const strength: Array<number> = []
  for (let i = 0; i < p.strengthCount; i++) {
    const open = strengthCandidates.filter((d) => !strength.includes(d))
    const spaced = (d: number) => strength.every((s) => circularGap(s, d) >= 2)
    // Best: 48 h from the other strength session and not on legs tired from the long run.
    const any = open.find((d) => spaced(d) && d !== dayAfterBlock) ?? open.find(spaced) ?? open[0]
    if (any === undefined) {
      notes.push("No suitable day left for a strength session; dropped one.")
      break
    }
    strength.push(any)
  }

  return { long: p.longDay, backToBack: b2b, rest, quality, easy, strength, notes }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const hrRange = (hr: HrZones | undefined, fromZone: number, toZone: number, label: string): Intensity => {
  if (hr === undefined) return { zones: label, hrLow: undefined, hrHigh: undefined }
  const low = hr.floors[fromZone - 1]
  const high = toZone >= 5 ? hr.max : (hr.floors[toZone] as number) - 1
  return { zones: label, hrLow: low, hrHigh: high }
}

const QUALITY_KINDS: Readonly<Record<Phase, ReadonlyArray<SessionKind>>> = {
  base: ["hill_sprints"],
  build: ["hill_repeats", "tempo"],
  peak: ["vert", "tempo"],
  maintenance: ["tempo"],
  taper: ["sharpening"],
  race: [],
  recovery: []
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
const r5 = (x: number) => Math.round(x / 5) * 5
const r10 = (x: number) => Math.round(x / 10) * 10

const qualityMinutes = (kind: SessionKind, weekMinutes: number): number => {
  switch (kind) {
    case "hill_sprints":
      return 50
    case "hill_repeats":
      return r5(clamp(weekMinutes * 0.12, 55, 75))
    case "tempo":
      return r5(clamp(weekMinutes * 0.11, 50, 75))
    case "vert":
      return r5(clamp(weekMinutes * 0.18, 75, 150))
    case "sharpening":
      return 45
    default:
      return 45
  }
}

/** Share of the week's vert each session type carries. */
const VERT_WEIGHT: Partial<Record<SessionKind, number>> = {
  long_run: 0.5,
  back_to_back: 0.2,
  vert: 0.3,
  hill_repeats: 0.2,
  hill_sprints: 0.03,
  easy: 0.1,
  recovery: 0.05,
  tempo: 0.05,
  sharpening: 0.05,
  shakeout: 0.02
}

/** Sessions assumed to be on trail terrain (distance estimated with the trail pace). */
const TRAIL_SESSIONS: ReadonlySet<SessionKind> = new Set(["long_run", "back_to_back", "vert", "hill_repeats", "hill_sprints"])

const runDaysFor = (hours: number) => (hours < 3 ? 3 : hours < 5 ? 4 : hours < 8 ? 5 : 6)

interface Draft {
  readonly day: number
  readonly kind: SessionKind
  readonly durationMin: number
}

const describe = (
  kind: SessionKind,
  d: { durationMin: number; vertM: number; phase: Phase; downWeek: boolean; strides: boolean; raceName?: string; goal?: number }
): { title: string; structure: ReadonlyArray<string> } => {
  const dur = formatDuration(d.durationMin)
  const vert = d.vertM > 0 ? ` with ~${d.vertM} m D+` : ""
  switch (kind) {
    case "long_run":
      return {
        title: "Long trail run",
        structure: [
          `${dur} on trails${vert}, mostly conversational; power-hike the steep climbs`,
          "Fuel like race day: 60–90 g carbs/hour from the first 30 min, drink to thirst, electrolytes in heat",
          ...(d.phase === "peak" ? ["Wear race kit (pack, shoes, poles if you race with them); include a night/early start once in this phase"] : []),
          ...(d.phase === "build" ? ["Last 30–45 min at steady Z2–Z3 on a climb if you feel good"] : [])
        ]
      }
    case "back_to_back":
      return {
        title: "Back-to-back run (tired legs)",
        structure: [`${dur} easy on race-like terrain${vert}`, "Teaches running economy and fueling on pre-fatigued legs"]
      }
    case "easy":
      return {
        title: "Easy run",
        structure: [`${dur} easy${vert}`, ...(d.strides ? ["Finish with 6 × 20 s strides (relaxed fast, full recovery)"] : [])]
      }
    case "recovery":
      return { title: "Recovery run", structure: [`${dur} very easy, flat if possible`] }
    case "hill_sprints":
      return {
        title: "Hill sprints",
        structure: ["15 min easy warm-up", "8–10 × 10–15 s steep hill sprints at max controlled effort, walk down (2 min)", "Easy to finish"]
      }
    case "hill_repeats":
      return {
        title: "Uphill intervals",
        structure: ["15 min easy warm-up", "6–8 × 3 min uphill at Z4 (run or power-hike), easy jog/walk down", "10 min easy cool-down"]
      }
    case "tempo":
      return d.phase === "build"
        ? { title: "Tempo", structure: ["15 min easy", "3 × 10 min at Z3–Z4, 3 min easy between", "10 min easy"] }
        : { title: "Tempo on rolling trail", structure: ["15 min easy", "2 × 20 min at Z3 on rolling terrain, 4 min easy between", "10 min easy"] }
    case "vert":
      return {
        title: "Vert session",
        structure: [
          `${dur} total${vert}`,
          "2–3 sustained climbs of 20–30 min at Z2–Z3; power-hike where you would in the race (with poles if you use them)",
          "Descend at controlled effort: quick cadence, practice foot placement"
        ]
      }
    case "sharpening":
      return { title: "Sharpening", structure: ["15 min easy", "4 × 3 min at Z4 (uphill if possible), 2 min easy", "10 min easy"] }
    case "shakeout":
      return { title: "Shakeout", structure: [`${dur} very easy`, "3–4 × 20 s strides"] }
    case "race":
      return {
        title: d.raceName ?? "Race",
        structure: [
          ...(d.goal !== undefined ? [`Goal ${formatDuration(d.goal)}`] : []),
          "Start conservatively; eat from the first 30 min; walk the climbs you planned to walk"
        ]
      }
    default:
      return { title: kind, structure: [] }
  }
}

const INTENSITY: Partial<Record<SessionKind, readonly [number, number, string]>> = {
  long_run: [1, 2, "Z1–Z2"],
  back_to_back: [1, 2, "Z1–Z2"],
  easy: [1, 2, "Z1–Z2"],
  recovery: [1, 1, "Z1"],
  shakeout: [1, 1, "Z1"],
  hill_repeats: [4, 4, "Z4 on the climbs"],
  tempo: [3, 4, "Z3–Z4 in the work blocks"],
  vert: [2, 3, "Z2–Z3 on the climbs"],
  sharpening: [4, 4, "Z4 in the work blocks"]
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

export const lastCompleteSunday = (today: IsoDate): IsoDate =>
  weekdayIndex(today) === 6 ? today : addDays(mondayOf(today), -1)

/** On-feet history of the 4 complete weeks before `weekStart` (never including weeks still in progress). */
export const baselineWeeks = (
  activities: ReadonlyArray<Activity>,
  hr: HrZones | undefined,
  weekStart: IsoDate,
  today: IsoDate
): ReadonlyArray<WeekSummary> => {
  const end = minDate(addDays(weekStart, -1), lastCompleteSunday(today))
  return [0, 1, 2, 3].map((i) => weekSummary(activities, hr, addDays(mondayOf(end), -7 * i)))
}

export const volumeHistory = (weeks: ReadonlyArray<WeekSummary>): VolumeHistory => ({
  recentHours: weeks.map((w) => w.onFeetMin / 60),
  recentLongestMin: Math.max(0, ...weeks.map((w) => w.longestMin)),
  recentWeeklyVertM: weeks.length === 0 ? 0 : weeks.reduce((s, w) => s + w.elevationGainM, 0) / weeks.length
})

export const generateMenu = (input: MenuInput): WeekMenu => {
  const { athlete, today } = input
  const weekStart = mondayOf(input.weekStart)
  const o = input.overrides ?? {}
  const hr = athlete.hr
  const rationale: Array<string> = []
  const warnings: Array<string> = []

  // Phase
  const race = athlete.goalRace
  const auto = phaseFor(weekStart, race?.date)
  const info: PhaseInfo = o.phase !== undefined
    ? { phase: o.phase, weeksToRace: auto.weeksToRace, downWeek: o.downWeek ?? false }
    : { ...auto, downWeek: o.downWeek ?? auto.downWeek }
  if (race === undefined && o.phase === undefined) {
    warnings.push("No goal race in the profile: planning a maintenance week. Add goalRace to profile.json for a periodized plan.")
  }

  // Baseline
  const weeks = baselineWeeks(input.activities, hr, weekStart, today)
  const history = volumeHistory(weeks)
  const gapWeeks = Math.round(diffDays(weekStart, addDays(weeks[0]?.weekStart ?? weekStart, 7)) / 7)
  if (gapWeeks > 0) {
    rationale.push(`Planning ${gapWeeks} week(s) beyond the last complete week; the weeks in between are not accounted for.`)
  }
  const recent = input.activities.filter((a) => a.date >= addDays(today, -56))
  const pace = { road: easyEffortPace(recent, hr, "road"), trail: easyEffortPace(recent, hr, "trail") }
  for (const p of [pace.road, pace.trail]) {
    if (p.source.startsWith("default")) warnings.push(`Distance estimates use a default pace: ${p.source}.`)
  }
  if (hr === undefined) warnings.push("No heart-rate zones (Garmin or profile): sessions have zone names but no bpm, and load is estimated from duration.")

  // Target
  const availability = athlete.availability
  const maxWeeklyHours = o.maxWeeklyHours ?? availability.maxWeeklyHours
  const expectedRaceMin = race?.goalTime
  const base = weekTarget(info, history, {
    maxWeeklyHours,
    startingWeeklyHours: athlete.startingWeeklyHours,
    raceVertPerHour: raceVertPerHour(race, expectedRaceMin),
    strengthOverride: athlete.strengthSessionsOverride
  })
  rationale.push(...base.rationale)

  // Readiness: only meaningful for the current or the next week.
  const load = loadOn(input.activities, hr, today)
  const daysAhead = diffDays(weekStart, today)
  const readiness: Readiness = daysAhead >= -6 && daysAhead <= 7
    ? assessReadiness(input.hrv, load.tsb, today)
    : { level: "not_applicable", reasons: ["Week is not current or next; readiness not applied."] }
  const adjusted = applyReadiness(base, readiness)
  const target = adjusted.target
  rationale.push(...adjusted.notes)

  // Availability
  const days = [...new Set((o.days ?? availability.days).map(indexOfWeekday))].sort((a, b) => a - b)
  const longPref = indexOfWeekday(o.longRunDay ?? availability.longRunDay)
  const longDay = days.includes(longPref) ? longPref : (days[days.length - 1] as number)
  if (longDay !== longPref) warnings.push(`Long-run day ${WEEKDAYS[longPref]} is not available; using ${WEEKDAYS[longDay]}.`)

  const drafts: Array<Draft> = []
  const weekMinutes = target.hours * 60
  let layoutNotes: ReadonlyArray<string> = []
  let strengthDays: ReadonlyArray<number> = []

  if (info.phase === "race" && race !== undefined && race.date >= weekStart && race.date <= addDays(weekStart, 6)) {
    // Race week: two short easy runs, one sharpening session, a shakeout the day before, rest after.
    const raceDay = weekdayIndex(race.date)
    drafts.push({ day: raceDay, kind: "race", durationMin: race.goalTime ?? 0 })
    const easyMin = r5(clamp((weekMinutes - 60) / 2, 25, 40))
    const raceWeekPlan: ReadonlyArray<readonly [number, SessionKind, number]> = [
      [-5, "easy", easyMin],
      [-4, "sharpening", 40],
      [-3, "easy", easyMin],
      [-1, "shakeout", 20]
    ]
    for (const [offset, kind, durationMin] of raceWeekPlan) {
      const day = raceDay + offset
      if (day >= 0 && days.includes(day)) drafts.push({ day, kind, durationMin })
    }
    rationale.push(`Race week: race on ${WEEKDAYS[raceDay]}; easy runs and one sharpening session before, shakeout the day before, rest after.`)
  } else {
    const fixedQuality = QUALITY_KINDS[info.phase].slice(0, target.qualitySessions)
    const restDaysForced = days.length === 7 ? 1 : 0
    const runDays = Math.min(runDaysFor(target.hours), days.length - restDaysForced)
    const easyCountWanted = Math.max(0, runDays - 1 - (target.backToBack ? 1 : 0) - fixedQuality.length)
    const layout = layoutWeek({
      available: days,
      longDay,
      backToBack: target.backToBack,
      qualityCount: fixedQuality.length,
      easyCount: easyCountWanted,
      strengthCount: target.strengthSessions
    })
    layoutNotes = layout.notes

    // A phase without a long run (e.g. "race" forced on a week without the race) plans none.
    let longMin = target.longRunMin
    const hasLong = longMin > 0
    const b2bMin = hasLong && layout.backToBack !== undefined ? r5(longMin * 0.55) : 0
    const qualityDrafts = layout.quality.map((day, i) => {
      const kind = fixedQuality[i] as SessionKind
      return { day, kind, durationMin: qualityMinutes(kind, weekMinutes) }
    })
    let remaining = weekMinutes - longMin - b2bMin - qualityDrafts.reduce((s, q) => s + q.durationMin, 0)
    if (remaining < 0 && hasLong) {
      longMin = Math.max(45, r5(longMin + remaining))
      remaining = 0
    }
    remaining = Math.max(0, remaining)
    let easyDays = [...layout.easy]
    while (easyDays.length > 0 && remaining / easyDays.length < 30) easyDays = easyDays.slice(0, -1)
    const easyEach = easyDays.length > 0 ? r5(clamp(remaining / easyDays.length, 30, 90)) : 0
    const shortfall = remaining - easyEach * easyDays.length
    if (easyDays.length > 0 && shortfall > 15) {
      warnings.push(
        `${Math.round(shortfall)} min of the target do not fit at ≤90 min per easy run; add a training day or accept fewer hours.`
      )
    }
    if (easyDays.length === 0 && remaining >= 30) {
      warnings.push(`${Math.round(remaining)} min of the target do not fit in the available days.`)
    }

    if (hasLong) drafts.push({ day: layout.long, kind: "long_run", durationMin: longMin })
    if (b2bMin > 0 && layout.backToBack !== undefined) {
      drafts.push({ day: layout.backToBack, kind: "back_to_back", durationMin: b2bMin })
    }
    drafts.push(...qualityDrafts)
    const easyKind: SessionKind = info.phase === "recovery" ? "recovery" : "easy"
    for (const d of easyDays) drafts.push({ day: d, kind: easyKind, durationMin: easyEach })
    strengthDays = layout.strength
  }
  rationale.push(...layoutNotes)

  // Vert distribution across run sessions.
  const runDrafts = drafts.filter((d) => d.kind !== "race")
  const weightOf = (d: Draft) => VERT_WEIGHT[d.kind] ?? 0
  const totalWeight = runDrafts.reduce((s, d) => s + weightOf(d), 0)
  const vertFor = (d: Draft) => (totalWeight > 0 ? r10((target.vertM * weightOf(d)) / totalWeight) : 0)

  // Strides: one easy run in base, down and maintenance weeks.
  const firstEasy = drafts.filter((d) => d.kind === "easy").map((d) => d.day).sort((a, b) => a - b)[0]
  const stridesWanted = info.phase === "base" || info.phase === "maintenance" || info.downWeek

  const strengthFocus = (day: number): "A" | "B" => (strengthDays.indexOf(day) % 2 === 0 ? "A" : "B")

  const planDays: Array<PlannedDay> = [0, 1, 2, 3, 4, 5, 6].map((day) => {
    const date = addDays(weekStart, day)
    const sessions: Array<PlannedSession> = []
    for (const d of drafts.filter((x) => x.day === day)) {
      const vertM = d.kind === "race" ? race?.elevationGainM ?? 0 : vertFor(d)
      const { title, structure } = describe(d.kind, {
        durationMin: d.durationMin,
        vertM,
        phase: info.phase,
        downWeek: info.downWeek,
        strides: stridesWanted && d.day === firstEasy,
        ...(race !== undefined ? { raceName: race.name } : {}),
        ...(race?.goalTime !== undefined ? { goal: race.goalTime } : {})
      })
      const range = INTENSITY[d.kind]
      const estKmEffort = d.kind === "race"
        ? (race ? round(race.distanceKm + race.elevationGainM / 100) : undefined)
        : round(d.durationMin / (TRAIL_SESSIONS.has(d.kind) ? pace.trail : pace.road).minPerKmEffort)
      sessions.push({
        kind: d.kind,
        title,
        durationMin: d.durationMin,
        estKmEffort,
        estDistanceKm: d.kind === "race"
          ? race?.distanceKm
          : estKmEffort === undefined ? undefined : round(Math.max(0, estKmEffort - vertM / 100)),
        vertM,
        intensity: range ? hrRange(hr, range[0], range[1], range[2]) : undefined,
        structure,
        strength: undefined
      })
    }
    if (strengthDays.includes(day)) {
      const s = strengthSession(strengthFocus(day), info.phase, info.downWeek, athlete.equipment)
      const stacked = sessions.length > 0
      sessions.push({
        kind: "strength",
        title: stacked ? `${s.title} (after the run, or PM)` : s.title,
        durationMin: s.durationMin,
        estKmEffort: undefined,
        estDistanceKm: undefined,
        vertM: undefined,
        intensity: { zones: s.intensity, hrLow: undefined, hrHigh: undefined },
        structure: s.exercises.map((e) => `${e.name}: ${e.prescription}`),
        strength: s
      })
    }
    if (sessions.length === 0) {
      sessions.push({
        kind: "rest",
        title: days.includes(day) ? "Rest" : "Rest (not a training day)",
        durationMin: 0,
        estKmEffort: undefined,
        estDistanceKm: undefined,
        vertM: undefined,
        intensity: undefined,
        structure: ["Optional: 10–15 min mobility or an easy walk"],
        strength: undefined
      })
    }
    return { date, weekday: WEEKDAYS[day] as Weekday, sessions }
  })

  const runSessions = planDays.flatMap((d) => d.sessions).filter((s) => s.kind !== "strength" && s.kind !== "rest" && s.kind !== "race")
  const plannedMinutes = runSessions.reduce((s, x) => s + x.durationMin, 0)
  const completed = diffDays(today, weekStart) >= 0 ? roundWeek(weekSummary(input.activities, hr, weekStart)) : undefined

  return {
    weekStart,
    phase: info.phase,
    downWeek: info.downWeek,
    weeksToRace: info.weeksToRace,
    goalRace: race ? { name: race.name, date: race.date } : undefined,
    target: {
      hours: target.hours,
      longRunMin: target.longRunMin,
      vertM: target.vertM,
      qualitySessions: target.qualitySessions,
      strengthSessions: target.strengthSessions,
      backToBack: target.backToBack
    },
    planned: {
      hours: round(plannedMinutes / 60, 2),
      estKmEffort: round(runSessions.reduce((s, x) => s + (x.estKmEffort ?? 0), 0)),
      vertM: runSessions.reduce((s, x) => s + (x.vertM ?? 0), 0),
      runSessions: runSessions.length,
      strengthSessions: planDays.flatMap((d) => d.sessions).filter((s) => s.kind === "strength").length
    },
    days: planDays,
    basis: {
      baselineWeeks: weeks.map(roundWeek),
      easyPace: {
        road: { ...pace.road, minPerKmEffort: round(pace.road.minPerKmEffort, 2) },
        trail: { ...pace.trail, minPerKmEffort: round(pace.trail.minPerKmEffort, 2) }
      },
      loadToday: roundLoad(load),
      readiness,
      hrZones: hr,
      availability: { days: days.map((d) => WEEKDAYS[d] as Weekday), longRunDay: WEEKDAYS[longDay] as Weekday, source: availability.source },
      completedThisWeek: completed
    },
    rationale,
    warnings
  }
}
