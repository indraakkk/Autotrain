/**
 * Season trajectory: the week-by-week targets from now to race day, and the CTL/ATL/TSB
 * they produce if followed. Uses the same `weekTarget` rules as the weekly menu, fed with
 * its own simulated history, so the outline and the weekly menus agree.
 *
 *   today's load (actual) ──▶ for each week to race: phase ──▶ target ──▶ stress ──▶ step load
 */
import { type Activity, isOnFeet } from "../domain/activity.ts"
import type { Athlete } from "../domain/athlete.ts"
import { addDays, diffDays, type IsoDate, upcomingMonday } from "../domain/dates.ts"
import { activityStress, dailyStress, loadOn, type LoadState, round, stepLoad } from "./load.ts"
import { baselineWeeks, volumeHistory } from "./menu.ts"
import { type Phase, phaseFor, raceVertPerHour, type VolumeHistory, weekTarget } from "./periodization.ts"

export interface SeasonWeek {
  readonly weekStart: IsoDate
  readonly phase: Phase
  readonly downWeek: boolean
  readonly weeksToRace: number | undefined
  readonly hours: number
  readonly longRunMin: number
  readonly vertM: number
  readonly qualitySessions: number
  readonly strengthSessions: number
  readonly backToBack: boolean
  readonly plannedStress: number
  /** Load at the end of the week (Sunday night). */
  readonly ctl: number
  readonly atl: number
  readonly tsb: number
}

export interface SeasonPlan {
  readonly today: IsoDate
  readonly start: { readonly ctl: number; readonly atl: number; readonly tsb: number }
  readonly weeks: ReadonlyArray<SeasonWeek>
  /** Load on the morning of the race (after the day before the race). */
  readonly raceMorning: { readonly date: IsoDate; readonly ctl: number; readonly atl: number; readonly tsb: number } | undefined
  readonly stressPerHour: number
  readonly assumptions: ReadonlyArray<string>
}

/** Stress assumed for each planned strength session. */
export const STRENGTH_SESSION_STRESS = 25
const DEFAULT_STRESS_PER_HOUR = 55
const MAX_WEEKS = 60

export const planSeason = (input: {
  readonly today: IsoDate
  readonly athlete: Athlete
  readonly activities: ReadonlyArray<Activity>
  /** Weeks to simulate when there is no goal race. */
  readonly horizonWeeks?: number
}): SeasonPlan => {
  const { athlete, today } = input
  const hr = athlete.hr
  const race = athlete.goalRace
  const assumptions: Array<string> = []

  // Starting state: actual load through today.
  const startLoad = loadOn(input.activities, hr, today)
  let state: LoadState = { ctl: startLoad.ctl, atl: startLoad.atl }

  // Stress per on-feet hour from the recent baseline (keeps simulated stress in the athlete's own units).
  const firstMonday = upcomingMonday(addDays(today, 1))
  const baseline = baselineWeeks(input.activities, hr, firstMonday, today)
  const feetMin = baseline.reduce((s, w) => s + w.onFeetMin, 0)
  const baselineDates = new Set(baseline.flatMap((w) => [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(w.weekStart, i))))
  const feetStress = input.activities
    .filter((a) => isOnFeet(a.sport) && baselineDates.has(a.date))
    .reduce((s, a) => s + activityStress(a, hr).stress, 0)
  const stressPerHour = feetMin >= 120 ? feetStress / (feetMin / 60) : DEFAULT_STRESS_PER_HOUR
  assumptions.push(
    feetMin >= 120
      ? `Planned hours convert to stress at your recent ${stressPerHour.toFixed(0)} per on-feet hour.`
      : `Too little recent volume to measure stress per hour; using ${DEFAULT_STRESS_PER_HOUR}.`
  )
  assumptions.push(`Each strength session adds ${STRENGTH_SESSION_STRESS} stress.`)

  // Days between today and the first planned Monday continue at the recent daily average.
  const recentDaily = dailyStress(input.activities, hr, addDays(today, -27), today)
  const recentAvg = recentDaily.reduce((s, d) => s + d.stress, 0) / recentDaily.length
  for (let d = addDays(today, 1); d < firstMonday; d = addDays(d, 1)) state = stepLoad(state, recentAvg)
  if (diffDays(firstMonday, today) > 1) assumptions.push("The rest of this week continues at your last-4-week daily average.")

  let history: VolumeHistory = volumeHistory(baseline)
  let longestWindow = baseline.map((w) => w.longestMin)
  let vertWindow = baseline.map((w) => w.elevationGainM)
  const lastWeek = race !== undefined ? race.date : addDays(firstMonday, 7 * ((input.horizonWeeks ?? 12) - 1))
  const vertPerHour = raceVertPerHour(race, race?.goalTime)
  const weeks: Array<SeasonWeek> = []
  let raceMorning: SeasonPlan["raceMorning"]

  for (let w = firstMonday, n = 0; w <= lastWeek && n < MAX_WEEKS; w = addDays(w, 7), n++) {
    const info = phaseFor(w, race?.date)
    const t = weekTarget(info, history, {
      maxWeeklyHours: athlete.availability.maxWeeklyHours,
      startingWeeklyHours: athlete.startingWeeklyHours,
      raceVertPerHour: vertPerHour,
      strengthOverride: athlete.strengthSessionsOverride
    })
    const plannedStress = t.hours * stressPerHour + t.strengthSessions * STRENGTH_SESSION_STRESS
    for (let i = 0; i < 7; i++) {
      const day = addDays(w, i)
      if (race !== undefined && day === race.date) {
        raceMorning = { date: day, ctl: round(state.ctl), atl: round(state.atl), tsb: round(state.ctl - state.atl) }
        break
      }
      state = stepLoad(state, plannedStress / 7)
    }
    weeks.push({
      weekStart: w,
      phase: info.phase,
      downWeek: info.downWeek,
      weeksToRace: info.weeksToRace,
      hours: t.hours,
      longRunMin: t.longRunMin,
      vertM: t.vertM,
      qualitySessions: t.qualitySessions,
      strengthSessions: t.strengthSessions,
      backToBack: t.backToBack,
      plannedStress: Math.round(plannedStress),
      ctl: round(state.ctl),
      atl: round(state.atl),
      tsb: round(state.ctl - state.atl)
    })
    longestWindow = [t.longRunMin, ...longestWindow].slice(0, 4)
    vertWindow = [t.vertM, ...vertWindow].slice(0, 4)
    history = {
      recentHours: [t.hours, ...history.recentHours].slice(0, 4),
      recentLongestMin: Math.max(0, ...longestWindow),
      recentWeeklyVertM: vertWindow.reduce((a, b) => a + b, 0) / vertWindow.length
    }
  }
  if (race !== undefined && raceMorning === undefined && race.date > today) {
    assumptions.push(`Race is more than ${MAX_WEEKS} weeks away; trajectory stops at ${MAX_WEEKS} weeks.`)
  }

  return {
    today,
    start: { ctl: round(startLoad.ctl), atl: round(startLoad.atl), tsb: round(startLoad.ctl - startLoad.atl) },
    weeks,
    raceMorning,
    stressPerHour: round(stressPerHour),
    assumptions
  }
}
