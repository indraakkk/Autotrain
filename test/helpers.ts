import type { Activity, Sport } from "../src/domain/activity.ts"
import { type Athlete, type HrZones, resolveAthlete, type ProfileFile } from "../src/domain/athlete.ts"
import { addDays, type IsoDate, isoDate } from "../src/domain/dates.ts"

export const ZONES: HrZones = {
  max: 188,
  rest: 52,
  lactateThreshold: 168,
  floors: [94, 113, 132, 150, 169],
  source: "garmin"
}

let nextId = 1

export const act = (p: Partial<Activity> & { readonly date: IsoDate }): Activity => {
  const sport: Sport = p.sport ?? "run"
  return {
    id: p.id ?? nextId++,
    name: p.name ?? sport,
    date: p.date,
    startLocal: p.startLocal ?? `${p.date} 06:00:00`,
    typeKey: p.typeKey ?? (sport === "trail_run" ? "trail_running" : sport === "strength" ? "strength_training" : "running"),
    sport,
    isRace: p.isRace ?? false,
    distanceKm: p.distanceKm ?? 10,
    durationMin: p.durationMin ?? 60,
    elapsedMin: p.elapsedMin ?? p.durationMin ?? 60,
    movingMin: p.movingMin ?? p.durationMin ?? 60,
    elevationGainM: p.elevationGainM ?? 100,
    elevationLossM: p.elevationLossM ?? 100,
    avgHr: "avgHr" in p ? p.avgHr : 125,
    maxHr: p.maxHr ?? 150,
    garminLoad: p.garminLoad,
    aerobicTrainingEffect: p.aerobicTrainingEffect,
    gradeAdjustedSpeedMps: p.gradeAdjustedSpeedMps
  }
}

/**
 * A steady training history: every week Tue easy 60', Thu easy 60', Sat long trail `longMin`,
 * Sun easy 60', Wed strength. `weeklyScale` can vary per week (index 0 = oldest).
 */
export const steadyHistory = (opts: {
  readonly from: IsoDate
  readonly weeks: number
  readonly longMin?: number
  readonly avgHr?: number
  readonly scale?: (weekIndex: number) => number
}): Array<Activity> => {
  const out: Array<Activity> = []
  for (let w = 0; w < opts.weeks; w++) {
    const monday = addDays(opts.from, 7 * w)
    const k = opts.scale?.(w) ?? 1
    const hr = opts.avgHr ?? 125
    out.push(act({ date: addDays(monday, 1), durationMin: 60 * k, distanceKm: 10 * k, elevationGainM: 80 * k, avgHr: hr }))
    out.push(act({ date: addDays(monday, 2), sport: "strength", durationMin: 40, distanceKm: 0, elevationGainM: 0, avgHr: 100 }))
    out.push(act({ date: addDays(monday, 3), durationMin: 60 * k, distanceKm: 10 * k, elevationGainM: 80 * k, avgHr: hr }))
    out.push(
      act({
        date: addDays(monday, 5),
        sport: "trail_run",
        durationMin: (opts.longMin ?? 120) * k,
        distanceKm: 14 * k,
        elevationGainM: 700 * k,
        avgHr: hr + 3
      })
    )
    out.push(act({ date: addDays(monday, 6), durationMin: 50 * k, distanceKm: 8 * k, elevationGainM: 60 * k, avgHr: hr }))
  }
  return out
}

/** `zones: null` builds an athlete without HR zones. */
export const athlete = (profile: Partial<ProfileFile> = {}, zones: HrZones | null = ZONES): Athlete => {
  const base = resolveAthlete({ pastRaces: [], ...profile }, [], undefined)
  return { ...base, hr: zones ?? undefined }
}

export const d = isoDate
