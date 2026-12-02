import { describe, expect, test } from "bun:test"
import {
  activityStress,
  dailyStress,
  easyEffortPace,
  efficiencyIndex,
  hrTss,
  loadOn,
  loadSeries,
  weekSummary
} from "../src/engines/load.ts"
import { addDays, dateRange } from "../src/domain/dates.ts"
import { act, d, ZONES } from "./helpers.ts"

describe("stress", () => {
  test("hrTSS: one hour at lactate threshold scores 100 and scales with time and intensity", () => {
    expect(hrTss(60, ZONES.lactateThreshold, ZONES)).toBeCloseTo(100, 6)
    expect(hrTss(120, ZONES.lactateThreshold, ZONES)).toBeCloseTo(200, 6)
    expect(hrTss(60, 130, ZONES)).toBeLessThan(60)
    expect(hrTss(60, 130, ZONES)).toBeGreaterThan(30)
  })

  test("strength is always estimated, runs without HR fall back to estimates", () => {
    expect(activityStress(act({ date: d("2026-11-01"), sport: "strength", durationMin: 60 }), ZONES)).toEqual({
      stress: 35,
      source: "estimate"
    })
    const noHr = activityStress(act({ date: d("2026-11-01"), durationMin: 60, avgHr: undefined }), ZONES)
    expect(noHr).toEqual({ stress: 55, source: "estimate" })
    expect(activityStress(act({ date: d("2026-11-01") }), undefined).source).toBe("estimate")
  })
})

describe("CTL / ATL / TSB", () => {
  test("constant load converges: CTL ≈ ATL ≈ daily stress, TSB ≈ 0", () => {
    const days = dateRange(d("2025-01-01"), d("2025-12-31")).map((date) => ({ date, stress: 80 }))
    const last = loadSeries(days).at(-1)!
    expect(last.ctl).toBeGreaterThan(79)
    expect(last.atl).toBeCloseTo(80, 3)
    expect(Math.abs(last.tsb)).toBeLessThan(1)
  })

  test("a rest week raises form (TSB) and lowers fatigue faster than fitness", () => {
    const train = dateRange(d("2025-01-01"), d("2025-06-30")).map((date) => ({ date, stress: 80 }))
    const rest = dateRange(d("2025-07-01"), d("2025-07-07")).map((date) => ({ date, stress: 0 }))
    const series = loadSeries([...train, ...rest])
    const before = series[train.length - 1]!
    const after = series.at(-1)!
    expect(after.tsb).toBeGreaterThan(before.tsb + 20)
    expect(before.atl - after.atl).toBeGreaterThan(before.ctl - after.ctl)
  })

  test("dailyStress fills missing days with zero and sums doubles", () => {
    const acts = [act({ date: d("2026-11-02"), sport: "strength" }), act({ date: d("2026-11-02"), sport: "strength" })]
    const days = dailyStress(acts, ZONES, d("2026-11-01"), d("2026-11-03"))
    expect(days.map((x) => x.stress)).toEqual([0, 70, 0])
  })

  test("loadOn is the last point of the warmed-up series", () => {
    const acts = [act({ date: d("2026-11-20"), durationMin: 60, avgHr: 168 })]
    const p = loadOn(acts, ZONES, d("2026-11-20"))
    expect(p.date).toBe(d("2026-11-20"))
    expect(p.atl).toBeCloseTo(100 * (1 - Math.exp(-1 / 7)), 6)
  })
})

describe("volume and pace", () => {
  test("week summary counts on-feet volume only", () => {
    const monday = d("2026-11-23")
    const acts = [
      act({ date: monday, durationMin: 60, distanceKm: 10, elevationGainM: 100 }),
      act({ date: addDays(monday, 5), sport: "trail_run", durationMin: 150, distanceKm: 15, elevationGainM: 900 }),
      act({ date: addDays(monday, 2), sport: "strength", durationMin: 45, distanceKm: 0, elevationGainM: 0 }),
      act({ date: addDays(monday, 3), sport: "bike", durationMin: 90, distanceKm: 40, elevationGainM: 300 }),
      act({ date: addDays(monday, 7), durationMin: 60 })
    ]
    const w = weekSummary(acts, ZONES, monday)
    expect(w.onFeetMin).toBe(210)
    expect(w.kmEffort).toBeCloseTo(10 + 1 + 15 + 9)
    expect(w.longestMin).toBe(150)
    expect(w.strengthSessions).toBe(1)
    expect(w.activityCount).toBe(4)
  })

  test("easy pace uses sub-zone-3 runs per terrain, with defaults when sparse", () => {
    const easyRoad = [1, 2, 3].map((i) => act({ date: d(`2026-11-0${i}`), durationMin: 60, distanceKm: 10, elevationGainM: 0, avgHr: 125 }))
    const hardRoad = act({ date: d("2026-11-05"), durationMin: 40, distanceKm: 10, elevationGainM: 0, avgHr: 160 })
    const road = easyEffortPace([...easyRoad, hardRoad], ZONES, "road")
    expect(road.minPerKmEffort).toBeCloseTo(6)
    expect(road.samples).toBe(3)
    const trail = easyEffortPace(easyRoad, ZONES, "trail")
    expect(trail.source).toContain("default")
    expect(trail.minPerKmEffort).toBe(9)
  })

  test("efficiency index ignores races, hard sessions and short runs", () => {
    const base = { date: d("2026-11-01"), durationMin: 60, distanceKm: 10, elevationGainM: 0 }
    expect(efficiencyIndex(act({ ...base, avgHr: 125 }), ZONES)).toBeCloseTo((10 / 1 / 125) * 1000)
    expect(efficiencyIndex(act({ ...base, avgHr: 170 }), ZONES)).toBeUndefined()
    expect(efficiencyIndex(act({ ...base, isRace: true }), ZONES)).toBeUndefined()
    expect(efficiencyIndex(act({ ...base, durationMin: 30 }), ZONES)).toBeUndefined()
    expect(efficiencyIndex(act({ ...base, sport: "hike" }), ZONES)).toBeUndefined()
  })
})
