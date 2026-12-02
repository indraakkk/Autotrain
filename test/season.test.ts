import { describe, expect, test } from "bun:test"
import { planSeason } from "../src/engines/season.ts"
import { athlete, d, steadyHistory } from "./helpers.ts"

const today = d("2026-12-02")
const history = steadyHistory({ from: d("2026-07-06"), weeks: 21, longMin: 150, scale: () => 1.3 })
const goal = { name: "Test 50K", date: d("2027-06-05"), distanceKm: 50, elevationGainM: 2800, goalTime: 690 }

describe("planSeason", () => {
  const plan = planSeason({ today, athlete: athlete({ goalRace: goal, availability: { maxWeeklyHours: 10 } }), activities: history })

  test("covers every week from next Monday to race week, ending with taper and race", () => {
    expect(plan.weeks[0]!.weekStart).toBe(d("2026-12-07"))
    expect(plan.weeks.at(-1)!.weekStart).toBe(d("2027-05-31"))
    expect(plan.weeks.at(-1)!.phase).toBe("race")
    expect(plan.weeks.at(-2)!.phase).toBe("taper")
    expect(plan.weeks.filter((w) => w.downWeek).length).toBeGreaterThanOrEqual(5)
  })

  test("respects max weekly hours and builds fitness", () => {
    expect(Math.max(...plan.weeks.map((w) => w.hours))).toBeLessThanOrEqual(10)
    const peakCtl = Math.max(...plan.weeks.map((w) => w.ctl))
    expect(peakCtl).toBeGreaterThan(plan.start.ctl)
  })

  test("arrives at race morning fresh (positive TSB) after the taper", () => {
    expect(plan.raceMorning?.date).toBe(goal.date)
    expect(plan.raceMorning!.tsb).toBeGreaterThan(5)
  })

  test("without a goal race: maintenance for the horizon", () => {
    const m = planSeason({ today, athlete: athlete({}), activities: history, horizonWeeks: 8 })
    expect(m.weeks.length).toBe(8)
    expect(m.weeks.every((w) => w.phase === "maintenance")).toBe(true)
    expect(m.raceMorning).toBeUndefined()
  })
})
