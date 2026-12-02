import { describe, expect, test } from "bun:test"
import { Either } from "effect"
import { addDays } from "../src/domain/dates.ts"
import type { Vo2MaxPoint } from "../src/domain/wellness.ts"
import { DEFAULT_RIEGEL, fitRiegel, MAX_FITNESS_SHIFT, type Projection, projectRace, riegel } from "../src/engines/projection.ts"
import { act, d, steadyHistory, ZONES } from "./helpers.ts"

const today = d("2026-12-02")
const race = { name: "Mountain 50K", date: d("2027-06-05"), distanceKm: 50, elevationGainM: 2800, goalTime: 650 }
const anchor = { name: "Same race 2025", date: d("2025-11-22"), distanceKm: 50, elevationGainM: 2800, finishTime: 772 }

const right = (e: Either.Either<Projection, unknown>): Projection => {
  if (Either.isLeft(e)) throw new Error(`expected a projection, got ${String(e.left)}`)
  return e.right
}

const vo2 = (date: string, v: number): Vo2MaxPoint => ({ date: d(date), vo2max: v })

describe("riegel", () => {
  test("scales time by effort distance", () => {
    expect(riegel(300, 45, 78, 1.08)).toBeCloseTo(300 * (78 / 45) ** 1.08)
    expect(riegel(772, 78, 78, 1.2)).toBe(772)
  })

  test("fitRiegel: default with one race, fitted and shrunk with two, clamped when extreme", () => {
    expect(fitRiegel([{ effortKm: 78, timeMin: 772 }]).exponent).toBe(DEFAULT_RIEGEL)
    const k = fitRiegel([{ effortKm: 45, timeMin: 330 }, { effortKm: 78, timeMin: 330 * (78 / 45) ** 1.12 }]).exponent
    expect(k).toBeCloseTo((1.12 * 2 + DEFAULT_RIEGEL * 2) / 4, 2)
    const extreme = fitRiegel([{ effortKm: 45, timeMin: 300 }, { effortKm: 78, timeMin: 1000 }])
    expect(extreme.exponent).toBeLessThanOrEqual((1.25 * 2 + DEFAULT_RIEGEL * 2) / 4 + 1e-9)
    expect(fitRiegel([{ effortKm: 74, timeMin: 720 }, { effortKm: 78, timeMin: 772 }]).source).toContain("too similar")
  })
})

describe("projectRace", () => {
  const base = { today, race, anchors: [anchor], activities: [], vo2max: [], hr: ZONES, season: undefined }

  test("same course, no fitness data: likely = previous finish, wider range, goal flagged as stretch", () => {
    const p = right(projectRace(base))
    expect(p.method).toBe("race-anchors")
    expect(p.estimate.likely).toBe("12:52")
    expect(p.anchors[0]!.sameCourse).toBe(true)
    expect(p.anchors[0]!.fitness.factor).toBe(1)
    expect(p.estimate.uncertaintyFrom.join(" ")).toContain("single race anchor")
    expect(p.estimate.likelyMin).toBeGreaterThan(650)
    expect(p.goal?.verdict).toContain("stretch")
    expect(p.goal?.fasterNeededPct).toBeCloseTo(((772 - 650) / 772) * 100, 1)
  })

  test("optimistic < likely < conservative", () => {
    const p = right(projectRace(base))
    const [o, l, c] = [p.estimate.optimistic, p.estimate.likely, p.estimate.conservative].map((x) => {
      const [h, m] = x.split(":").map(Number)
      return h! * 60 + m!
    })
    expect(o!).toBeLessThan(l!)
    expect(l!).toBeLessThan(c!)
  })

  test("VO2 max up 5% → ~5% faster", () => {
    const p = right(projectRace({ ...base, vo2max: [vo2("2025-11-15", 50), vo2("2026-11-30", 52.5)] }))
    expect(p.anchors[0]!.fitness.factor).toBeCloseTo(50 / 52.5, 3)
    expect(p.estimate.likelyMin).toBeCloseTo(772 * (50 / 52.5), 0)
  })

  test("aerobic efficiency signal from steady runs before the race vs now", () => {
    const before = steadyHistory({ from: addDays(anchor.date, -63), weeks: 8 })
    // Same sessions, 6% more ground per hour at the same HR now.
    const now = steadyHistory({ from: addDays(today, -49), weeks: 7 }).map((a) => ({ ...a, distanceKm: a.distanceKm * 1.06, elevationGainM: a.elevationGainM * 1.06 }))
    const p = right(projectRace({ ...base, activities: [...before, ...now] }))
    const ef = p.anchors[0]!.fitness.efficiency
    expect(ef).toBeDefined()
    expect(ef!.timeFactor).toBeCloseTo(1 / 1.06, 2)
    expect(p.estimate.likelyMin).toBeCloseTo(772 / 1.06, -1)
  })

  test("fitness shift is clamped to ±15%", () => {
    const p = right(projectRace({ ...base, vo2max: [vo2("2025-11-15", 40), vo2("2026-11-30", 60)] }))
    expect(p.anchors[0]!.fitness.factor).toBeCloseTo(1 - MAX_FITNESS_SHIFT, 6)
    expect(p.anchors[0]!.fitness.note).toContain("clamped")
  })

  test("a shorter race is scaled up by effort distance", () => {
    const short = { name: "30K", date: d("2026-05-10"), distanceKm: 30, elevationGainM: 1500, finishTime: 350 }
    const p = right(projectRace({ ...base, anchors: [short] }))
    expect(p.anchors[0]!.sameCourse).toBe(false)
    expect(p.estimate.likelyMin).toBeCloseTo(350 * (78 / 45) ** DEFAULT_RIEGEL, 0)
  })

  test("recent same-course anchors outweigh old or dissimilar ones", () => {
    const old = { ...anchor, name: "Old", date: d("2022-11-20"), finishTime: 1100 }
    const short = { name: "10K", date: d("2026-10-01"), distanceKm: 10, elevationGainM: 300, finishTime: 70 }
    const p = right(projectRace({ ...base, anchors: [old, anchor, short] }))
    const w = Object.fromEntries(p.anchors.map((a) => [a.name, a.weight]))
    expect(w[anchor.name]!).toBeGreaterThan(w["Old"]!)
    expect(w[anchor.name]!).toBeGreaterThan(w["10K"]!)
  })

  test("an old, dissimilar single race still gives a finite estimate (weights never underflow)", () => {
    const ancient = { name: "Old 10K", date: d("1995-05-01"), distanceKm: 10, elevationGainM: 100, finishTime: 55 }
    const p = right(projectRace({ ...base, anchors: [ancient] }))
    expect(Number.isFinite(p.estimate.likelyMin)).toBe(true)
    expect(p.anchors[0]!.weight).toBe(1)
  })

  test("no race results: falls back to recent long runs with low confidence", () => {
    const longs = [0, 7, 14].map((i) =>
      act({ date: addDays(today, -i - 3), sport: "trail_run", durationMin: 240, distanceKm: 22, elevationGainM: 1500 })
    )
    const p = right(projectRace({ ...base, anchors: [], activities: longs }))
    expect(p.method).toBe("training-only")
    expect(p.estimate.uncertaintyPct).toBeGreaterThan(15)
    expect(p.warnings.join(" ")).toContain("Low confidence")
  })

  test("no race results and no long runs: InsufficientData", () => {
    const e = projectRace({ ...base, anchors: [] })
    expect(Either.isLeft(e)).toBe(true)
    if (Either.isLeft(e)) expect(e.left._tag).toBe("InsufficientData")
  })

  test("past races dated today or later are ignored", () => {
    const p = right(projectRace({ ...base, anchors: [anchor, { ...anchor, name: "future", date: d("2026-12-20") }] }))
    expect(p.anchors.length).toBe(1)
    expect(p.warnings.join(" ")).toContain("Ignored")
  })
})
