import { describe, expect, test } from "bun:test"
import { addDays, indexOfWeekday, type IsoDate } from "../src/domain/dates.ts"
import type { HrvNight } from "../src/domain/wellness.ts"
import { generateMenu, layoutWeek, type MenuInput, type WeekMenu } from "../src/engines/menu.ts"
import { athlete, d, steadyHistory } from "./helpers.ts"

const today = d("2026-12-02") // Wednesday
const history = steadyHistory({ from: d("2026-07-06"), weeks: 21, longMin: 150 })
const goal = { name: "Test 50K", date: d("2027-06-05"), distanceKm: 50, elevationGainM: 2800, goalTime: 690 }

const input = (over: Partial<MenuInput> = {}): MenuInput => ({
  weekStart: d("2026-12-14"),
  today,
  athlete: athlete({ goalRace: goal }),
  activities: history,
  hrv: [],
  ...over
})

const HARD = new Set(["long_run", "back_to_back", "hill_sprints", "hill_repeats", "tempo", "vert", "sharpening"])
const QUALITY = new Set(["hill_sprints", "hill_repeats", "tempo", "vert", "sharpening"])
const dayKinds = (m: WeekMenu) => m.days.map((day) => day.sessions.map((s) => s.kind))
const daysWith = (m: WeekMenu, pred: (k: string) => boolean) =>
  m.days.flatMap((day, i) => (day.sessions.some((s) => pred(s.kind)) ? [i] : []))
const gap = (a: number, b: number) => Math.min((a - b + 7) % 7, (b - a + 7) % 7)

describe("generateMenu", () => {
  test("is deterministic", () => {
    expect(generateMenu(input())).toEqual(generateMenu(input()))
  })

  test("build week: long run on Saturday, two quality sessions spaced from each other and from the long run", () => {
    const m = generateMenu(input({ weekStart: d("2027-03-08") }))
    expect(m.phase).toBe("build")
    expect(dayKinds(m)[indexOfWeekday("SATURDAY")]).toContain("long_run")
    const q = daysWith(m, (k) => QUALITY.has(k))
    expect(q.length).toBe(2)
    expect(gap(q[0]!, q[1]!)).toBeGreaterThanOrEqual(2)
    const sat = indexOfWeekday("SATURDAY")
    for (const day of q) {
      expect(day).not.toBe(sat - 1) // never the day before the long run
      expect(day).not.toBe((sat + 1) % 7) // never the day after
    }
  })

  test("planned hours match the target within 15 minutes per session or a warning explains the gap", () => {
    const m = generateMenu(input())
    const diff = Math.abs(m.planned.hours - m.target.hours) * 60
    expect(diff <= 30 || m.warnings.length > 0).toBe(true)
  })

  test("strength never lands the day before the long run, and two sessions are 48 h apart", () => {
    const m = generateMenu(input({ weekStart: d("2027-03-08") }))
    const s = daysWith(m, (k) => k === "strength")
    expect(s.length).toBe(2)
    expect(s).not.toContain(indexOfWeekday("FRIDAY"))
    expect(gap(s[0]!, s[1]!)).toBeGreaterThanOrEqual(2)
  })

  test("unavailable days are rest days", () => {
    const m = generateMenu(input({ overrides: { days: ["TUESDAY", "THURSDAY", "SATURDAY", "SUNDAY"] } }))
    for (const wd of ["MONDAY", "WEDNESDAY", "FRIDAY"] as const) {
      expect(dayKinds(m)[indexOfWeekday(wd)]).toEqual(["rest"])
    }
    expect(m.days[indexOfWeekday("MONDAY")]!.sessions[0]!.title).toContain("not a training day")
  })

  test("down week has no quality sessions and less volume", () => {
    const normal = generateMenu(input({ overrides: { downWeek: false } }))
    const down = generateMenu(input({ overrides: { downWeek: true } }))
    expect(daysWith(down, (k) => QUALITY.has(k))).toEqual([])
    expect(down.target.hours).toBeLessThan(normal.target.hours)
  })

  test("peak week adds a back-to-back the day after the long run once volume is ≥ 6 h", () => {
    const low = generateMenu(input({ weekStart: d("2027-05-10") }))
    expect(low.phase).toBe("peak")
    expect(low.target.backToBack).toBe(false) // ~5.5 h/week history
    const bigger = steadyHistory({ from: d("2026-07-06"), weeks: 21, longMin: 150, scale: () => 1.3 })
    const m = generateMenu(input({ weekStart: d("2027-05-10"), activities: bigger }))
    expect(m.target.backToBack).toBe(true)
    expect(dayKinds(m)[indexOfWeekday("SUNDAY")]).toContain("back_to_back")
  })

  test("race week: race on race day, nothing hard after, shakeout the day before", () => {
    const m = generateMenu(input({ weekStart: d("2027-05-31") }))
    expect(m.phase).toBe("race")
    const raceDay = indexOfWeekday("SATURDAY")
    expect(dayKinds(m)[raceDay]).toEqual(["race"])
    expect(dayKinds(m)[raceDay - 1]).toEqual(["shakeout"])
    expect(dayKinds(m)[raceDay + 1]).toEqual(["rest"])
    expect(m.days[raceDay]!.sessions[0]!.durationMin).toBe(690)
  })

  test("readiness: two LOW HRV nights → caution (≤1 quality, −15%); three → recover (no quality)", () => {
    const nights = (statuses: ReadonlyArray<string>): Array<HrvNight> =>
      statuses.map((status, i) => ({
        date: addDays(today, -i) as IsoDate,
        status,
        lastNightAvg: 50,
        weeklyAvg: 55,
        baselineLow: 50,
        baselineHigh: 65
      }))
    const wk = d("2026-12-07")
    const base = generateMenu(input({ weekStart: wk, overrides: { phase: "build", downWeek: false } }))
    const caution = generateMenu(input({ weekStart: wk, hrv: nights(["LOW", "LOW", "BALANCED"]), overrides: { phase: "build", downWeek: false } }))
    const recover = generateMenu(input({ weekStart: wk, hrv: nights(["LOW", "POOR", "LOW"]), overrides: { phase: "build", downWeek: false } }))
    expect(base.basis.readiness.level).toBe("ready")
    expect(caution.basis.readiness.level).toBe("caution")
    expect(daysWith(caution, (k) => QUALITY.has(k)).length).toBeLessThanOrEqual(1)
    expect(caution.target.hours).toBeLessThan(base.target.hours)
    expect(recover.basis.readiness.level).toBe("recover")
    expect(daysWith(recover, (k) => QUALITY.has(k))).toEqual([])
  })

  test("readiness is not applied to weeks far ahead", () => {
    const m = generateMenu(input({ weekStart: d("2027-03-08") }))
    expect(m.basis.readiness.level).toBe("not_applicable")
  })

  test("HR targets come from zones; without zones there are no bpm numbers and a warning", () => {
    const withZones = generateMenu(input())
    const easy = withZones.days.flatMap((x) => x.sessions).find((s) => s.kind === "easy")!
    expect(easy.intensity).toEqual({ zones: "Z1–Z2", hrLow: 94, hrHigh: 131 })
    const noZones = generateMenu(input({ athlete: athlete({ goalRace: goal }, null) }))
    const easy2 = noZones.days.flatMap((x) => x.sessions).find((s) => s.kind === "easy")!
    expect(easy2.intensity?.hrLow).toBeUndefined()
    expect(noZones.warnings.join(" ")).toContain("No heart-rate zones")
  })

  test("forcing the race phase on a week without the race plans no 0-minute long run", () => {
    const m = generateMenu(input({ overrides: { phase: "race" } }))
    const kinds = m.days.flatMap((x) => x.sessions.map((s) => s.kind))
    expect(kinds).not.toContain("long_run")
    expect(m.days.flatMap((x) => x.sessions).every((s) => s.kind === "rest" || s.durationMin > 0)).toBe(true)
  })

  test("duplicate training days are ignored", () => {
    const m = generateMenu(input({ overrides: { days: ["SATURDAY", "SATURDAY", "TUESDAY"] } }))
    expect(m.basis.availability.days).toEqual(["TUESDAY", "SATURDAY"])
  })

  test("no goal race → maintenance with a warning", () => {
    const m = generateMenu(input({ athlete: athlete({}) }))
    expect(m.phase).toBe("maintenance")
    expect(m.warnings.join(" ")).toContain("No goal race")
  })

  test("baseline never includes a week still in progress", () => {
    const m = generateMenu(input({ weekStart: d("2026-12-07") }))
    expect(m.basis.baselineWeeks[0]!.weekStart).toBe(d("2026-11-23"))
    expect(m.basis.completedThisWeek).toBeUndefined()
    const current = generateMenu(input({ weekStart: d("2026-11-30") }))
    expect(current.basis.completedThisWeek?.weekStart).toBe(d("2026-11-30"))
  })
})

describe("layoutWeek", () => {
  test("with all 7 days available there is a full rest day after the long run", () => {
    const l = layoutWeek({ available: [0, 1, 2, 3, 4, 5, 6], longDay: 5, backToBack: false, qualityCount: 2, easyCount: 3, strengthCount: 2 })
    expect(l.rest).toBe(6)
    expect(l.quality).toEqual([1, 3])
  })

  test("Sunday long run with back-to-back uses Saturday", () => {
    const l = layoutWeek({ available: [0, 1, 2, 3, 4, 5, 6], longDay: 6, backToBack: true, qualityCount: 2, easyCount: 1, strengthCount: 1 })
    expect(l.backToBack).toBe(5)
    expect(l.rest).toBe(0)
    expect(l.quality).toEqual([1, 3])
  })

  test("few available days: drops what does not fit and says so", () => {
    const l = layoutWeek({ available: [5, 6], longDay: 5, backToBack: true, qualityCount: 2, easyCount: 1, strengthCount: 2 })
    expect(l.backToBack).toBe(6)
    expect(l.quality).toEqual([])
    expect(l.notes.join(" ")).toContain("dropped")
  })

  test("hard days never collide", () => {
    for (let longDay = 0; longDay < 7; longDay++) {
      const l = layoutWeek({ available: [0, 1, 2, 3, 4, 5, 6], longDay, backToBack: true, qualityCount: 2, easyCount: 2, strengthCount: 2 })
      const hard = [l.long, ...(l.backToBack !== undefined ? [l.backToBack] : []), ...l.quality]
      expect(new Set(hard).size).toBe(hard.length)
      expect(l.quality.every((q) => !l.easy.includes(q))).toBe(true)
    }
  })
})
