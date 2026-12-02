import { describe, expect, test } from "bun:test"
import { addDays } from "../src/domain/dates.ts"
import { phaseFor, type TargetContext, weekTarget } from "../src/engines/periodization.ts"
import { d } from "./helpers.ts"

const race = d("2027-06-05") // Saturday; race week Monday 2027-05-31
const weekAt = (weeksToRace: number) => addDays(d("2027-05-31"), -7 * weeksToRace)

const ctx: TargetContext = { maxWeeklyHours: 12, startingWeeklyHours: 4, raceVertPerHour: 240, strengthOverride: undefined }
const steady = { recentHours: [8, 8, 8, 8], recentLongestMin: 150, recentWeeklyVertM: 1200 }

describe("phaseFor", () => {
  test("phases are counted back from the race week", () => {
    expect(phaseFor(weekAt(0), race).phase).toBe("race")
    expect(phaseFor(weekAt(1), race).phase).toBe("taper")
    expect(phaseFor(weekAt(2), race).phase).toBe("peak")
    expect(phaseFor(weekAt(5), race).phase).toBe("peak")
    expect(phaseFor(weekAt(6), race).phase).toBe("build")
    expect(phaseFor(weekAt(13), race).phase).toBe("build")
    expect(phaseFor(weekAt(14), race).phase).toBe("base")
    expect(phaseFor(weekAt(-1), race).phase).toBe("recovery")
    expect(phaseFor(weekAt(-3), race).phase).toBe("maintenance")
    expect(phaseFor(weekAt(10), undefined).phase).toBe("maintenance")
  })

  test("3:1 down weeks land at 5, 9, 13, 17 weeks out (last one right before the final peak block)", () => {
    const downs = Array.from({ length: 24 }, (_, w) => w).filter((w) => phaseFor(weekAt(w), race).downWeek)
    expect(downs).toEqual([5, 9, 13, 17, 21])
  })

  test("any day of the week maps to its week's phase", () => {
    expect(phaseFor(addDays(weekAt(1), 6), race)).toEqual(phaseFor(weekAt(1), race))
  })
})

describe("weekTarget", () => {
  test("normal build week grows 6% from the reference", () => {
    const t = weekTarget({ phase: "build", weeksToRace: 8, downWeek: false }, steady, ctx)
    expect(t.hours).toBe(8.5)
    expect(t.qualitySessions).toBe(2)
    expect(t.strengthSessions).toBe(2)
  })

  test("acute:chronic cap stops a second big week", () => {
    const t = weekTarget({ phase: "build", weeksToRace: 8, downWeek: false }, { ...steady, recentHours: [10, 6, 6, 6] }, ctx)
    expect(t.hours).toBeCloseTo(8.5) // 1.2 × 7 h average, rounded to 0.25
    expect(t.rationale.join(" ")).toContain("acute:chronic")
  })

  test("down week is 70% with no quality sessions", () => {
    const t = weekTarget({ phase: "build", weeksToRace: 9, downWeek: true }, steady, ctx)
    expect(t.hours).toBe(5.5)
    expect(t.qualitySessions).toBe(0)
    expect(t.strengthSessions).toBe(1)
  })

  test("after a down week, volume resumes near the pre-down level", () => {
    const t = weekTarget({ phase: "build", weeksToRace: 8, downWeek: false }, { ...steady, recentHours: [5.6, 8, 8, 8] }, ctx)
    expect(t.hours).toBeGreaterThanOrEqual(8)
  })

  test("taper and race week scale from the best recent week", () => {
    expect(weekTarget({ phase: "taper", weeksToRace: 1, downWeek: false }, steady, ctx).hours).toBe(4.75)
    const raceWeek = weekTarget({ phase: "race", weeksToRace: 0, downWeek: false }, steady, ctx)
    expect(raceWeek.hours).toBe(2.75)
    expect(raceWeek.longRunMin).toBe(0)
    expect(raceWeek.strengthSessions).toBe(0)
  })

  test("max weekly hours and long-run progression caps", () => {
    const t = weekTarget({ phase: "peak", weeksToRace: 3, downWeek: false }, { recentHours: [14, 14, 14, 14], recentLongestMin: 100, recentWeeklyVertM: 2000 }, ctx)
    expect(t.hours).toBe(12)
    expect(t.longRunMin).toBe(120) // 100 + 20 min
    expect(t.backToBack).toBe(true)
  })

  test("no history starts from the configured starting hours", () => {
    const t = weekTarget({ phase: "base", weeksToRace: 20, downWeek: false }, { recentHours: [0, 0, 0, 0], recentLongestMin: 0, recentWeeklyVertM: 0 }, ctx)
    expect(t.hours).toBe(4.25)
    expect(t.rationale[0]).toContain("No on-feet history")
  })

  test("vert follows the race demand and is capped by recent vert", () => {
    const flat = weekTarget({ phase: "peak", weeksToRace: 3, downWeek: false }, { ...steady, recentWeeklyVertM: 300 }, ctx)
    expect(flat.vertM).toBe(700) // 300 + 400 cap
    const hilly = weekTarget({ phase: "peak", weeksToRace: 3, downWeek: false }, { ...steady, recentWeeklyVertM: 2500 }, ctx)
    expect(hilly.vertM).toBe(2000) // 8.25 h × 240 m/h × 1.0
  })
})
