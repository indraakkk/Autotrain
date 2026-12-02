import { describe, expect, test } from "bun:test"
import { Exit, Layer, ManagedRuntime } from "effect"
import { demoLayer } from "../src/app/layers.ts"
import { TOOLS } from "../src/app/tools.ts"
import { d } from "./helpers.ts"

const today = d("2026-12-02")
const runtime = ManagedRuntime.make(Layer.mergeAll(demoLayer(today)))
const tool = (name: string) => TOOLS.find((t) => t.name === name)!
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const exit = await runtime.runPromiseExit(tool(name).call({ asOf: today, ...args }))
  if (Exit.isFailure(exit)) throw new Error(`${name} failed: ${JSON.stringify(exit.cause)}`)
  return exit.value as any
}
const callError = async (name: string, args: Record<string, unknown>) => {
  const exit = await runtime.runPromiseExit(tool(name).call(args))
  if (Exit.isSuccess(exit) || exit.cause._tag !== "Fail") throw new Error("expected a typed failure")
  return exit.cause.error as any
}

describe("tools (demo account)", () => {
  test("every tool has a JSON object schema and a description", () => {
    expect(TOOLS.length).toBe(10)
    for (const t of TOOLS) {
      expect(t.inputSchema["type"]).toBe("object")
      expect(t.description.length).toBeGreaterThan(40)
      expect(t.inputSchema["$schema"]).toBeUndefined()
    }
  })

  test("athlete_profile merges Garmin zones/settings with the profile", async () => {
    const p = await call("athlete_profile")
    expect(p.today).toBe(today)
    expect(p.goalRace.name).toBe("Demo Ridge 50K 2027")
    expect(p.goalRace.goalTime).toBe("11:30")
    expect(p.hrZones.source).toBe("garmin")
    expect(p.availability.longRunDay).toBe("SATURDAY")
    expect(p.pastRaces.length).toBe(2)
  })

  test("plan_week returns a summary and seven days", async () => {
    const m = await call("plan_week", { weekStart: "2026-12-14" })
    expect(m.summary).toContain("base week")
    expect(m.days.length).toBe(7)
    expect(m.basis.hrZones.max).toBe(188)
  })

  test("plan_season reaches race week with a fresh race morning", async () => {
    const s = await call("plan_season")
    expect(s.weeks.at(-1).phase).toBe("race")
    expect(s.raceMorning.tsb).toBeGreaterThan(0)
  })

  test("project_race uses both demo races and checks the goal", async () => {
    const p = await call("project_race")
    expect(p.method).toBe("race-anchors")
    expect(p.anchors.length).toBe(2)
    expect(p.estimate.likely).toMatch(/^\d+:\d\d$/)
    expect(p.goal.time).toBe("11:30")
    expect(p.load.trajectory).toContain("CTL")
  })

  test("project_race accepts an ad-hoc race", async () => {
    const p = await call("project_race", { race: { name: "Short", date: "2027-02-14", distanceKm: 21, elevationGainM: 900 } })
    expect(p.race.name).toBe("Short")
    expect(p.goal).toBeUndefined()
  })

  test("data tools: activities, wellness, load", async () => {
    const a = await call("garmin_activities", { sport: "on_feet", limit: 5 })
    expect(a.returned).toBe(5)
    expect(a.matching).toBeGreaterThan(5)
    const w = await call("garmin_wellness")
    expect(w.days.length).toBe(14)
    const l = await call("training_load", { weeks: 6 })
    expect(l.weeks.length).toBe(6)
    expect(l.today.ctl).toBeGreaterThan(0)
  })

  test("garmin_get reads raw data but refuses the token endpoint and path tricks", async () => {
    const r = await call("garmin_get", { path: "/biometric-service/heartRateZones/v2", asOf: undefined })
    expect(Array.isArray(r.response)).toBe(true)
    for (const path of ["/personalapitoken-service/personal-api/personal-api-key/token", "/a/../b", "https://evil.example/x", "//x"]) {
      expect((await callError("garmin_get", { path }))._tag).toBe("InvalidToolInput")
    }
  })

  test("bounds: absurd races, far-off weeks, duplicate days and oversized queries are rejected with the reason", async () => {
    const race = { name: "x", date: "2027-01-01", elevationGainM: 0 }
    const tiny = await callError("project_race", { race: { ...race, distanceKm: 0.000001 } })
    expect(tiny._tag).toBe("InvalidToolInput")
    expect(tiny.detail).toContain("race.distanceKm")
    expect((await callError("project_race", { race: { ...race, distanceKm: 1e12 } }))._tag).toBe("InvalidToolInput")
    const far = await callError("plan_week", { asOf: "2026-12-02", weekStart: "2099-12-28" })
    expect(far.detail).toContain("within 52 weeks")
    const dup = await callError("plan_week", { days: ["SATURDAY", "SATURDAY"] })
    expect(dup.detail).toContain("distinct")
    const query = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"]))
    expect((await callError("garmin_get", { path: "/hrv-service/hrv/2026-12-01", query }))._tag).toBe("InvalidToolInput")
  })

  test("validation messages name the field and the rule, without union noise", async () => {
    const e = await callError("plan_week", { weekStart: "2026-02-30" })
    expect(e.detail).toBe("weekStart: expected a calendar date YYYY-MM-DD between 1990 and 2100")
  })

  test("update_profile replaces top-level fields, removes with null, validates the merged result", async () => {
    const own = ManagedRuntime.make(demoLayer(today))
    const run = async (name: string, args: Record<string, unknown>) => {
      const exit = await own.runPromiseExit(tool(name).call(args))
      return exit
    }
    const goal = { name: "New Goal 70K", date: "2027-09-04", distanceKm: 70, elevationGainM: 4200, goalTime: "15:30" }
    const saved = await run("update_profile", { goalRace: goal })
    expect(Exit.isSuccess(saved)).toBe(true)
    const profile = await own.runPromise(tool("athlete_profile").call({ asOf: today })) as any
    expect(profile.goalRace.name).toBe("New Goal 70K")
    expect(profile.goalRace.goalTime).toBe("15:30")
    expect(profile.pastRaces.length).toBe(2) // untouched
    const removed = await run("update_profile", { goalRace: null })
    expect(Exit.isSuccess(removed)).toBe(true)
    const after = await own.runPromise(tool("athlete_profile").call({ asOf: today })) as any
    expect(after.goalRace).toBeUndefined()
    const bad = await run("update_profile", { pastRaces: [{ name: "x", date: "2026-01-01", distanceKm: 10, elevationGainM: 0, finishTime: "0:00" }] })
    expect(Exit.isFailure(bad) && bad.cause._tag === "Fail" && (bad.cause.error as any)._tag).toBe("InvalidToolInput")
    await own.dispose()
  })

  test("invalid arguments are typed errors", async () => {
    expect((await callError("plan_week", { weekStart: "2026-02-30" }))._tag).toBe("InvalidToolInput")
    expect((await callError("plan_week", { days: ["MONDAY"] }))._tag).toBe("InvalidToolInput")
    expect((await callError("garmin_wellness", { startDate: "2026-01-01", endDate: "2026-12-01" }))._tag).toBe("InvalidToolInput")
  })
})
