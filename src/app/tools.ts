/**
 * MCP tools. Each tool is: Effect Schema input (decoded at the boundary) ──▶ Effect program.
 * The same schema produces the JSON Schema that MCP clients see, so validation and
 * documentation cannot drift apart.
 *
 * Tools only read. Nothing here writes to Garmin or to disk.
 */
import { Effect, Either, JSONSchema, Schema } from "effect"
import { type Activity, activityKmEffort, isOnFeet, isRunning } from "../domain/activity.ts"
import { ProfileFile, ProfilePatch, RaceSpec, TrainingDays } from "../domain/athlete.ts"
import {
  addDays,
  diffDays,
  formatDuration,
  IsoDate,
  mondayOf,
  upcomingMonday,
  Weekday
} from "../domain/dates.ts"
import { type AppError, formatParseError, type GarminError, InsufficientData, InvalidToolInput } from "../domain/errors.ts"
import { activityStress, loadSeries, dailyStress, round, roundLoad, roundWeek, weeklySummaries } from "../engines/load.ts"
import { generateMenu, type WeekMenu } from "../engines/menu.ts"
import { PHASES } from "../engines/periodization.ts"
import { projectRace, type Projection } from "../engines/projection.ts"
import { planSeason, type SeasonPlan } from "../engines/season.ts"
import { GarminClient } from "../garmin/client.ts"
import { TrainingData } from "../garmin/training-data.ts"
import { AthleteContext } from "./athlete-context.ts"
import { encodeProfile, ProfileStore } from "./profile.ts"

export type ToolDeps = TrainingData | AthleteContext | GarminClient | ProfileStore

/** MCP tool annotations (hints for the client). */
export interface ToolAnnotations {
  readonly readOnly: boolean
  readonly destructive: boolean
  readonly idempotent: boolean
  /** True when the tool calls Garmin. */
  readonly openWorld: boolean
}

const READ_GARMIN: ToolAnnotations = { readOnly: true, destructive: false, idempotent: true, openWorld: true }

export interface Tool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly annotations: ToolAnnotations
  readonly call: (args: unknown) => Effect.Effect<unknown, AppError, ToolDeps>
}

/** MCP wants a plain object schema: drop the draft marker, keep everything else. */
export const toolJsonSchema = <A, I>(schema: Schema.Schema<A, I>): Record<string, unknown> => {
  const { $schema: _ignored, ...rest } = JSONSchema.make(schema) as unknown as Record<string, unknown>
  return rest
}

const defineTool = <A, I>(spec: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: Schema.Schema<A, I>
  readonly annotations?: ToolAnnotations
  readonly run: (input: A) => Effect.Effect<unknown, AppError, ToolDeps>
}): Tool => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: toolJsonSchema(spec.input),
  annotations: spec.annotations ?? READ_GARMIN,
  call: (args) =>
    Schema.decodeUnknown(spec.input)(args ?? {}).pipe(
      Effect.mapError((e) => new InvalidToolInput({ tool: spec.name, detail: formatParseError(e) })),
      Effect.flatMap(spec.run)
    )
})

// --- shared input fields -----------------------------------------------------

const asOf = Schema.optional(IsoDate).annotations({
  description: "Treat this date as today (YYYY-MM-DD). Default: today in the athlete's time zone."
})

const checkRange = (tool: string, from: IsoDate, to: IsoDate, maxDays: number) =>
  to < from
    ? Effect.fail(new InvalidToolInput({ tool, detail: `endDate ${to} is before startDate ${from}` }))
    : diffDays(to, from) + 1 > maxDays
    ? Effect.fail(new InvalidToolInput({ tool, detail: `range is ${diffDays(to, from) + 1} days; max ${maxDays}` }))
    : Effect.void

/** Optional Garmin reads: client errors become warnings, everything else still fails. */
const soft = <A>(effect: Effect.Effect<A, GarminError>, fallback: A, label: string, warnings: Array<string>) =>
  effect.pipe(
    Effect.catchIf(
      (e) => e._tag === "GarminRequestError" || e._tag === "GarminDecodeError",
      (e) => {
        warnings.push(`${label} unavailable (${e._tag}).`)
        return Effect.succeed(fallback)
      }
    )
  )

const activityRow = (a: Activity, stress: { stress: number; source: string }) => ({
  id: a.id,
  date: a.date,
  start: a.startLocal,
  name: a.name,
  sport: a.sport,
  typeKey: a.typeKey,
  race: a.isRace,
  km: round(a.distanceKm, 2),
  duration: formatDuration(a.durationMin),
  movingMin: Math.round(a.movingMin),
  vertM: Math.round(a.elevationGainM),
  kmEffort: isOnFeet(a.sport) ? round(activityKmEffort(a)) : undefined,
  avgHr: a.avgHr !== undefined ? Math.round(a.avgHr) : undefined,
  maxHr: a.maxHr !== undefined ? Math.round(a.maxHr) : undefined,
  stress: Math.round(stress.stress),
  stressSource: stress.source,
  garminLoad: a.garminLoad !== undefined ? Math.round(a.garminLoad) : undefined,
  aerobicTE: a.aerobicTrainingEffect
})

/** Activities over several windows, merged and de-duplicated. */
const activitiesOver = (data: TrainingData["Type"], windows: ReadonlyArray<{ from: IsoDate; to: IsoDate }>) =>
  Effect.forEach(windows, (w) => data.activities(w.from, w.to)).pipe(
    Effect.map((ws) => {
      const all = new Map<number, Activity>()
      for (const w of ws) for (const a of w.activities) all.set(a.id, a)
      return {
        activities: [...all.values()].sort((a, b) => (a.startLocal < b.startLocal ? -1 : 1)),
        skipped: ws.reduce((s, w) => s + w.skipped, 0),
        truncated: ws.some((w) => w.truncated)
      }
    })
  )

// --- tools -----------------------------------------------------------------

const athleteProfile = defineTool({
  name: "athlete_profile",
  title: "Athlete profile",
  description:
    "Who the engines think the athlete is: HR zones (from Garmin), training days, goal race, past races used for projections, " +
    "and where each value came from. Call this first when results look off.",
  input: Schema.Struct({ asOf }),
  run: (input) =>
    Effect.gen(function*() {
      const ctx = yield* AthleteContext
      const s = yield* ctx.get(input.asOf)
      const a = s.athlete
      return {
        today: s.today,
        profile: { path: s.profilePath, found: s.profileFound, source: s.profileSource },
        goalRace: a.goalRace && {
          ...a.goalRace,
          effortKm: round(a.goalRace.distanceKm + a.goalRace.elevationGainM / 100),
          goalTime: a.goalRace.goalTime !== undefined ? formatDuration(a.goalRace.goalTime) : undefined,
          weeksToRace: Math.round(diffDays(a.goalRace.date, s.today) / 7)
        },
        pastRaces: a.pastRaces.map((r) => ({
          ...r,
          finishTime: formatDuration(r.finishTime),
          effortKm: round(r.distanceKm + r.elevationGainM / 100)
        })),
        hrZones: a.hr,
        availability: a.availability,
        strength: { equipment: a.equipment, sessionsPerWeekOverride: a.strengthSessionsOverride },
        timeZone: a.timeZone,
        warnings: s.warnings
      }
    })
})

const garminActivities = defineTool({
  name: "garmin_activities",
  title: "Garmin activities",
  description:
    "List activities from Garmin Connect in a date range (default: last 28 days), normalized: sport, km, duration, vert, " +
    "km-effort (km + D+/100), HR, and training stress (hrTSS from HR, or estimated).",
  input: Schema.Struct({
    startDate: Schema.optional(IsoDate),
    endDate: Schema.optional(IsoDate),
    sport: Schema.optional(Schema.Literal("all", "on_feet", "running", "strength")).annotations({
      description: "Filter: all (default), on_feet (run/trail/hike), running, strength"
    }),
    limit: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(1, 300))).annotations({
      description: "Most recent N activities (default 100)"
    }),
    asOf
  }),
  run: (input) =>
    Effect.gen(function*() {
      const s = yield* (yield* AthleteContext).get(input.asOf)
      const to = input.endDate ?? s.today
      const from = input.startDate ?? addDays(to, -27)
      yield* checkRange("garmin_activities", from, to, 366)
      const window = yield* (yield* TrainingData).activities(from, to)
      const sport = input.sport ?? "all"
      const matching = window.activities.filter((a) =>
        sport === "all" || (sport === "on_feet" && isOnFeet(a.sport)) || (sport === "running" && isRunning(a.sport)) ||
        (sport === "strength" && a.sport === "strength")
      )
      const rows = matching.slice(-(input.limit ?? 100)).map((a) => activityRow(a, activityStress(a, s.athlete.hr)))
      const feet = matching.filter((a) => isOnFeet(a.sport))
      return {
        range: { from, to },
        matching: matching.length,
        returned: rows.length,
        skippedUndecodable: window.skipped,
        truncated: window.truncated,
        totalsForRange: {
          onFeetHours: round(feet.reduce((x, a) => x + a.durationMin, 0) / 60, 2),
          onFeetKm: round(feet.reduce((x, a) => x + a.distanceKm, 0)),
          vertM: Math.round(feet.reduce((x, a) => x + a.elevationGainM, 0)),
          kmEffort: round(feet.reduce((x, a) => x + activityKmEffort(a), 0)),
          stress: Math.round(matching.reduce((x, a) => x + activityStress(a, s.athlete.hr).stress, 0))
        },
        activities: rows
      }
    })
})

const garminActivity = defineTool({
  name: "garmin_activity",
  title: "Garmin activity detail",
  description: "One activity with Garmin's summary and split summaries (by activity id from garmin_activities).",
  input: Schema.Struct({
    activityId: Schema.Number.pipe(Schema.int(), Schema.positive(), Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
  }),
  run: (input) =>
    Effect.gen(function*() {
      const d = yield* (yield* TrainingData).activity(input.activityId)
      const s = d.summaryDTO
      return {
        id: d.activityId,
        name: d.activityName,
        type: d.activityTypeDTO?.typeKey,
        summary: s && {
          start: s.startTimeLocal,
          km: s.distance !== undefined ? round(s.distance / 1000, 2) : undefined,
          duration: s.duration !== undefined ? formatDuration(s.duration / 60) : undefined,
          moving: s.movingDuration !== undefined ? formatDuration(s.movingDuration / 60) : undefined,
          vertM: s.elevationGain,
          vertLossM: s.elevationLoss,
          avgHr: s.averageHR,
          maxHr: s.maxHR,
          gradeAdjustedPaceMinPerKm: s.avgGradeAdjustedSpeed ? round(1000 / 60 / s.avgGradeAdjustedSpeed, 2) : undefined,
          garminTrainingLoad: s.activityTrainingLoad,
          aerobicTE: s.trainingEffect,
          anaerobicTE: s.anaerobicTrainingEffect
        },
        splits: d.splitSummaries.map((x) => ({
          type: x.splitType,
          count: x.noOfSplits,
          km: x.distance !== undefined ? round(x.distance / 1000, 2) : undefined,
          duration: x.duration !== undefined ? formatDuration(x.duration / 60) : undefined,
          vertM: x.elevationGain,
          vertLossM: x.elevationLoss,
          avgHr: x.averageHR
        }))
      }
    })
})

const garminWellness = defineTool({
  name: "garmin_wellness",
  title: "Garmin recovery data",
  description:
    "Daily overnight HRV (with Garmin's status vs baseline), sleep (hours, score) and resting HR for a date range " +
    "(default: last 14 days, max 92).",
  input: Schema.Struct({ startDate: Schema.optional(IsoDate), endDate: Schema.optional(IsoDate), asOf }),
  run: (input) =>
    Effect.gen(function*() {
      const s = yield* (yield* AthleteContext).get(input.asOf)
      const data = yield* TrainingData
      const to = input.endDate ?? s.today
      const from = input.startDate ?? addDays(to, -13)
      yield* checkRange("garmin_wellness", from, to, 92)
      const warnings: Array<string> = []
      const [hrv, sleep, rhr] = yield* Effect.all([
        soft(data.hrv(from, to), [], "HRV", warnings),
        soft(data.sleep(from, to), [], "Sleep", warnings),
        soft(data.restingHr(from, to), [], "Resting HR", warnings)
      ])
      const dates = [...new Set([...hrv, ...sleep, ...rhr].map((x) => x.date))].sort()
      const days = dates.map((date) => {
        const h = hrv.find((x) => x.date === date)
        const sl = sleep.find((x) => x.date === date)
        const r = rhr.find((x) => x.date === date)
        return {
          date,
          hrv: h && { lastNight: h.lastNightAvg, weeklyAvg: h.weeklyAvg, status: h.status, baseline: [h.baselineLow, h.baselineHigh] },
          sleep: sl && { hours: sl.sleepHours, score: sl.score, quality: sl.quality, deepHours: sl.deepHours, remHours: sl.remHours },
          restingHr: r?.restingHr
        }
      })
      const avg = (xs: ReadonlyArray<number | undefined>) => {
        const v = xs.filter((x): x is number => x !== undefined)
        return v.length === 0 ? undefined : round(v.reduce((a, b) => a + b, 0) / v.length)
      }
      return {
        range: { from, to },
        averages: {
          hrvLastNight: avg(hrv.map((x) => x.lastNightAvg)),
          sleepHours: avg(sleep.map((x) => x.sleepHours)),
          sleepScore: avg(sleep.map((x) => x.score)),
          restingHr: avg(rhr.map((x) => x.restingHr))
        },
        latestHrvStatus: hrv[hrv.length - 1]?.status,
        days,
        warnings
      }
    })
})

const trainingLoad = defineTool({
  name: "training_load",
  title: "Training load and weekly volume",
  description:
    "Weekly on-feet volume (hours, km, vert, km-effort, longest session) and fitness/fatigue/form (CTL/ATL/TSB) " +
    "computed from Garmin activities with hrTSS. Default: last 8 weeks.",
  input: Schema.Struct({
    weeks: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(1, 52))),
    asOf
  }),
  run: (input) =>
    Effect.gen(function*() {
      const s = yield* (yield* AthleteContext).get(input.asOf)
      const weeks = input.weeks ?? 8
      const firstMonday = addDays(mondayOf(s.today), -7 * (weeks - 1))
      const window = yield* (yield* TrainingData).activities(addDays(firstMonday, -120), s.today)
      const hr = s.athlete.hr
      const series = loadSeries(dailyStress(window.activities, hr, addDays(firstMonday, -120), s.today))
      const at = (d: IsoDate) => series.find((p) => p.date === d)
      const summaries = weeklySummaries(window.activities, hr, firstMonday, s.today)
      const todayPoint = series[series.length - 1]
      return {
        asOf: s.today,
        today: todayPoint && roundLoad(todayPoint),
        weeks: summaries.map((w) => {
          const end = at(addDays(w.weekStart, 6) <= s.today ? addDays(w.weekStart, 6) : s.today)
          return { ...roundWeek(w), endOfWeek: end && roundLoad(end) }
        }),
        model:
          "Stress = hrTSS (Banister TRIMP scaled so 1 h at lactate-threshold HR = 100), or a per-sport estimate without HR. " +
          "CTL = 42-day and ATL = 7-day exponentially weighted stress; TSB = yesterday's CTL − ATL.",
        warnings: [
          ...s.warnings,
          ...(hr === undefined ? ["No HR zones: stress estimated from duration."] : []),
          ...(window.skipped > 0 ? [`${window.skipped} Garmin activities could not be decoded and were skipped.`] : [])
        ]
      }
    })
})

const weekSummaryLine = (m: WeekMenu): string => {
  const quality = m.days.flatMap((d) =>
    d.sessions
      .filter((x) => ["hill_sprints", "hill_repeats", "tempo", "vert", "sharpening"].includes(x.kind))
      .map((x) => `${x.title} ${d.weekday.slice(0, 3)}`)
  )
  const long = m.days.flatMap((d) => d.sessions.filter((x) => x.kind === "long_run").map((x) => ({ d, x })))[0]
  return [
    `${m.phase}${m.downWeek ? " (down week)" : ""} week of ${m.weekStart}` +
    (m.goalRace && m.weeksToRace !== undefined ? `, ${m.weeksToRace} weeks to ${m.goalRace.name}` : "") + ":",
    `${m.planned.hours} h on feet (~${m.planned.estKmEffort} km-effort, ${m.planned.vertM} m D+)`,
    long ? `long run ${formatDuration(long.x.durationMin)} on ${long.d.weekday.slice(0, 3)}` : "no long run",
    quality.length > 0 ? `quality: ${quality.join(", ")}` : "no quality sessions",
    `${m.planned.strengthSessions} strength`,
    `readiness ${m.basis.readiness.level}`
  ].join(" · ")
}

const planWeek = defineTool({
  name: "plan_week",
  title: "Plan a training week",
  description:
    "Generate a deterministic weekly training menu: running sessions (long, back-to-back, uphill intervals, tempo, vert, easy) " +
    "and functional strength (climb / descend / light), sized from the last 4 weeks of Garmin data, periodized toward the goal race, " +
    "adjusted for HRV and form. Returns every rule that fired. Present the numbers as returned; do not change them.",
  input: Schema.Struct({
    weekStart: Schema.optional(IsoDate).annotations({
      description: "Any date in the week to plan (snapped to Monday). Default: the next Monday, or today if Monday."
    }),
    phase: Schema.optional(Schema.Literal(...PHASES)).annotations({ description: "Override the phase from the goal race." }),
    downWeek: Schema.optional(Schema.Boolean).annotations({ description: "Force (true) or prevent (false) a down week." }),
    days: Schema.optional(TrainingDays).annotations({
      description: "Training days this week, e.g. [\"TUESDAY\",\"THURSDAY\",\"SATURDAY\",\"SUNDAY\"]."
    }),
    longRunDay: Schema.optional(Weekday),
    maxWeeklyHours: Schema.optional(Schema.Number.pipe(Schema.between(1, 30))),
    asOf
  }),
  run: (input) =>
    Effect.gen(function*() {
      const s = yield* (yield* AthleteContext).get(input.asOf)
      const data = yield* TrainingData
      const weekStart = mondayOf(input.weekStart ?? upcomingMonday(s.today))
      if (Math.abs(diffDays(weekStart, s.today)) > MAX_PLAN_OFFSET_DAYS) {
        return yield* new InvalidToolInput({
          tool: "plan_week",
          detail: `weekStart must be within 52 weeks of today (${s.today}); got ${input.weekStart}`
        })
      }
      const from = addDays(weekStart < s.today ? weekStart : s.today, -140)
      const window = yield* data.activities(from, s.today)
      const warnings: Array<string> = [...s.warnings]
      const hrv = yield* soft(data.hrv(addDays(s.today, -6), s.today), [], "HRV", warnings)
      const menu = generateMenu({
        weekStart,
        today: s.today,
        athlete: s.athlete,
        activities: window.activities,
        hrv,
        overrides: {
          phase: input.phase,
          downWeek: input.downWeek,
          days: input.days,
          longRunDay: input.longRunDay,
          maxWeeklyHours: input.maxWeeklyHours
        }
      })
      if (window.skipped > 0) warnings.push(`${window.skipped} Garmin activities could not be decoded and were skipped.`)
      return { summary: weekSummaryLine(menu), ...menu, warnings: [...menu.warnings, ...warnings] }
    })
})

const seasonSummaryLine = (p: SeasonPlan, raceName: string | undefined): string => {
  const peak = p.weeks.reduce((m, w) => Math.max(m, w.hours), 0)
  const longest = p.weeks.reduce((m, w) => Math.max(m, w.longRunMin), 0)
  return [
    `${p.weeks.length} weeks${raceName ? ` to ${raceName}` : ""}`,
    `peak ${peak} h/week, longest run ${formatDuration(longest)}`,
    `CTL ${p.start.ctl} today` + (p.raceMorning ? ` → ${p.raceMorning.ctl} on race morning (TSB ${p.raceMorning.tsb})` : "")
  ].join(" · ")
}

const planSeasonTool = defineTool({
  name: "plan_season",
  title: "Season outline to race day",
  description:
    "Week-by-week outline from now to the goal race: phase, down weeks, target hours, long run, vert, quality and strength " +
    "sessions, and the CTL/ATL/TSB trajectory if followed (same rules as plan_week).",
  input: Schema.Struct({
    horizonWeeks: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(4, 52))).annotations({
      description: "Weeks to outline when there is no goal race (default 12)."
    }),
    asOf
  }),
  run: (input) =>
    Effect.gen(function*() {
      const s = yield* (yield* AthleteContext).get(input.asOf)
      const window = yield* (yield* TrainingData).activities(addDays(s.today, -140), s.today)
      const plan = planSeason({
        today: s.today,
        athlete: s.athlete,
        activities: window.activities,
        ...(input.horizonWeeks !== undefined ? { horizonWeeks: input.horizonWeeks } : {})
      })
      return {
        summary: seasonSummaryLine(plan, s.athlete.goalRace?.name),
        goalRace: s.athlete.goalRace && { name: s.athlete.goalRace.name, date: s.athlete.goalRace.date },
        ...plan,
        warnings: s.warnings
      }
    })
})

const projectionSummaryLine = (p: Projection): string =>
  [
    `${p.race.name} (${p.race.distanceKm} km, ${p.race.elevationGainM} m D+, ${p.race.effortKm} km-effort)`,
    `likely ${p.estimate.likely} (optimistic ${p.estimate.optimistic}, conservative ${p.estimate.conservative}) at current fitness`,
    `method ${p.method}`,
    ...(p.goal ? [`goal ${p.goal.time}: ${p.goal.verdict}`] : [])
  ].join(" · ")

const projectRaceTool = defineTool({
  name: "project_race",
  title: "Project a race finish time",
  description:
    "Deterministic finish-time projection for a trail/ultra race: scales the athlete's past race results by effort distance " +
    "(Riegel on km-effort), adjusts for fitness change (Garmin VO2 max and aerobic efficiency then vs now), and returns an " +
    "optimistic/likely/conservative range with every input, plus the goal-time check and the race-morning load the plan leads to. " +
    "Default race: goalRace from the profile.",
  input: Schema.Struct({
    race: Schema.optional(RaceSpec).annotations({ description: "Race to project instead of the profile's goalRace." }),
    asOf
  }),
  run: (input) =>
    Effect.gen(function*() {
      const s = yield* (yield* AthleteContext).get(input.asOf)
      const data = yield* TrainingData
      const race = input.race ?? s.athlete.goalRace
      if (race === undefined) {
        return yield* new InsufficientData({
          detail: "no race to project: pass `race` or set goalRace in profile.json"
        })
      }
      const warnings: Array<string> = [...s.warnings]
      const pastRaces = s.athlete.pastRaces.filter((r) => r.date < s.today)
      const anchors = pastRaces.slice(-MAX_ANCHORS)
      if (pastRaces.length > anchors.length) {
        warnings.push(`Using the ${MAX_ANCHORS} most recent of ${pastRaces.length} past races.`)
      }
      const windows = [
        { from: addDays(s.today, -140), to: s.today },
        ...anchors.map((a) => ({ from: addDays(a.date, -130), to: a.date }))
      ]
      const { activities, skipped, truncated } = yield* activitiesOver(data, windows)
      if (truncated) warnings.push("Some activity windows hit the page limit; the oldest activities were not fetched.")
      const vo2Windows = [
        { from: addDays(s.today, -42), to: s.today },
        ...anchors.map((a) => ({ from: addDays(a.date, -42), to: a.date }))
      ]
      const vo2 = (yield* Effect.forEach(vo2Windows, (w) => soft(data.vo2max(w.from, w.to), [], "VO2 max", warnings))).flat()
      const athleteForRace = { ...s.athlete, goalRace: race }
      const season = race.date > s.today
        ? planSeason({ today: s.today, athlete: athleteForRace, activities })
        : undefined
      const projection = yield* Either.match(
        projectRace({ today: s.today, race, anchors, activities, vo2max: vo2, hr: s.athlete.hr, season }),
        { onLeft: Effect.fail, onRight: Effect.succeed }
      )
      if (skipped > 0) warnings.push(`${skipped} Garmin activities could not be decoded and were skipped.`)
      return {
        summary: projectionSummaryLine(projection),
        ...projection,
        warnings: [...projection.warnings, ...warnings]
      }
    })
})

const RAW_PATH = Schema.String.pipe(
  Schema.maxLength(300),
  Schema.pattern(/^\/[A-Za-z0-9._~\-/]+$/),
  Schema.filter((p) => !p.includes("..") && !p.includes("//") && !p.startsWith("/personalapitoken-service"), {
    message: () => "path must be a Personal API data path like /hrv-service/hrv/2026-11-30"
  })
).annotations({ description: "Personal API path, e.g. /usersummary-service/usersummary/daily" })

const MAX_RAW_CHARS = 60_000
/** plan_week horizon: a year either side of today. */
const MAX_PLAN_OFFSET_DAYS = 364
/** project_race fetches data around each past race; the most recent ones are enough. */
const MAX_ANCHORS = 12

const garminGet = defineTool({
  name: "garmin_get",
  title: "Raw Garmin Personal API read",
  description:
    "Read-only GET of any Garmin Personal API data endpoint, returning the raw JSON. For data the other tools do not cover " +
    "(e.g. /usersummary-service/stats/stress/daily/{start}/{end}, /wellness-service/wellness/bodyBattery/reports/daily, " +
    "/fitnessage-service/fitnessage/v2/{date}). Dates are YYYY-MM-DD. Large responses are truncated.",
  input: Schema.Struct({
    path: RAW_PATH,
    query: Schema.optional(
      Schema.Record({
        key: Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_]{1,40}$/)),
        value: Schema.Union(Schema.String.pipe(Schema.maxLength(200)), Schema.Number, Schema.Boolean)
      }).pipe(Schema.filter((q) => Object.keys(q).length <= 20, { message: () => "at most 20 query parameters" }))
    )
  }),
  run: (input) =>
    Effect.gen(function*() {
      const garmin = yield* GarminClient
      const response = yield* garmin.get(input.path, Schema.Unknown, {
        ...(input.query !== undefined ? { query: input.query } : {}),
        onEmpty: () => null
      })
      const text = JSON.stringify(response)
      return text.length <= MAX_RAW_CHARS
        ? { path: input.path, query: input.query, response }
        : { path: input.path, query: input.query, truncated: true, totalChars: text.length, preview: text.slice(0, MAX_RAW_CHARS) }
    })
})

const updateProfile = defineTool({
  name: "update_profile",
  title: "Update athlete profile",
  description:
    "Save the athlete's goal race, past race results, training days, HR overrides, strength equipment or time zone " +
    "(Garmin cannot know races or goals). Each top-level field given replaces the stored one; null removes it. " +
    "pastRaces is replaced as a whole list, so include the races to keep (call athlete_profile first). " +
    "Dates are YYYY-MM-DD, times h:mm. Writes only to the athlete's own profile, never to Garmin.",
  input: ProfilePatch,
  annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
  run: (patch) =>
    Effect.gen(function*() {
      const store = yield* ProfileStore
      const current = yield* store.load
      const encodedPatch = Schema.encodeSync(ProfilePatch)(patch) as Record<string, unknown>
      const merged: Record<string, unknown> = { ...encodeProfile(current.profile) }
      for (const [key, value] of Object.entries(encodedPatch)) {
        if (value === null) delete merged[key]
        else if (value !== undefined) merged[key] = value
      }
      const profile = yield* Schema.decodeUnknown(ProfileFile)(merged).pipe(
        Effect.mapError((e) => new InvalidToolInput({ tool: "update_profile", detail: formatParseError(e) }))
      )
      const saved = yield* store.save(profile)
      return {
        saved: true,
        path: saved.path,
        changed: Object.keys(encodedPatch),
        profile: encodeProfile(saved.profile)
      }
    })
})

export const TOOLS: ReadonlyArray<Tool> = [
  athleteProfile,
  updateProfile,
  planWeek,
  planSeasonTool,
  projectRaceTool,
  trainingLoad,
  garminActivities,
  garminActivity,
  garminWellness,
  garminGet
]
