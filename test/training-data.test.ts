import { HttpClient } from "@effect/platform"
import { describe, expect, test } from "bun:test"
import { Duration, Effect, Layer, Option, Redacted } from "effect"
import { addDays } from "../src/domain/dates.ts"
import { DEFAULT_BASE_URL, GarminClient, GarminConfig } from "../src/garmin/client.ts"
import { DEMO_API_KEY, type DemoDataset, fakeGarminHttp, makeDemoDataset } from "../src/garmin/demo.ts"
import { ACTIVITY_PAGE_SIZE, TrainingData } from "../src/garmin/training-data.ts"
import { d } from "./helpers.ts"

const today = d("2026-12-02")

const runWith = <A, E>(dataset: DemoDataset, effect: Effect.Effect<A, E, TrainingData>, onRequest?: (m: string, p: string) => void) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        TrainingData.layer.pipe(
          Layer.provide(GarminClient.layer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeGarminHttp(dataset, onRequest ? { onRequest } : {}))),
          Layer.provide(
            Layer.succeed(GarminConfig, {
              apiKey: Option.some(Redacted.make(DEMO_API_KEY)),
              baseUrl: DEFAULT_BASE_URL,
              minRequestIntervalMs: 0,
              retryBaseDelayMs: 1,
              requestTimeout: Duration.seconds(20),
      cacheTtl: Duration.minutes(5)
            })
          )
        )
      )
    )
  )

describe("TrainingData pagination guard", () => {
  test("stops at the page cap and flags truncation if Garmin keeps returning full pages", async () => {
    const { HttpClientResponse } = await import("@effect/platform")
    const { fakeJwt } = await import("../src/garmin/demo.ts")
    let gets = 0
    const page = Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, i) => ({
      activityId: i + 1,
      startTimeLocal: `${today} 06:00:00`,
      activityType: { typeKey: "running" },
      distance: 5000,
      duration: 1800
    }))
    const http = HttpClient.make((request, url) =>
      Effect.sync(() => {
        if (url.pathname.includes("token")) {
          return HttpClientResponse.fromWeb(request, new Response(fakeJwt(Math.floor(Date.now() / 1000) + 3600), { status: 200 }))
        }
        gets++
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(page), { status: 200 }))
      })
    )
    const w = await Effect.runPromise(
      Effect.flatMap(TrainingData, (t) => t.activities(addDays(today, -6), today)).pipe(
        Effect.provide(
          TrainingData.layer.pipe(
            Layer.provide(GarminClient.layer),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
            Layer.provide(
              Layer.succeed(GarminConfig, {
                apiKey: Option.some(Redacted.make("k-for-test")),
                baseUrl: DEFAULT_BASE_URL,
                minRequestIntervalMs: 0,
                retryBaseDelayMs: 1,
                requestTimeout: Duration.seconds(5),
                cacheTtl: Duration.minutes(5)
              })
            )
          )
        )
      )
    )
    expect(w.truncated).toBe(true)
    expect(gets).toBe(30)
    expect(w.activities.length).toBe(ACTIVITY_PAGE_SIZE)
  })
})

describe("TrainingData over the fake Personal API", () => {
  const dataset = makeDemoDataset(today)

  test("paginates the activity search and returns every activity in range, oldest first, once", async () => {
    const from = addDays(today, -200)
    const paths: Array<string> = []
    const w = await runWith(dataset, Effect.flatMap(TrainingData, (t) => t.activities(from, today)), (_, p) => paths.push(p))
    const expected = dataset.activities.filter((a) => {
      const date = String(a["startTimeLocal"]).slice(0, 10)
      return date >= from && date <= today
    }).length
    expect(expected).toBeGreaterThan(ACTIVITY_PAGE_SIZE)
    expect(w.activities.length).toBe(expected)
    expect(new Set(w.activities.map((a) => a.id)).size).toBe(expected)
    expect(w.activities.every((a, i, xs) => i === 0 || xs[i - 1]!.startLocal <= a.startLocal)).toBe(true)
    expect(paths.filter((p) => p.includes("activitylist")).length).toBe(Math.ceil((expected + 1) / ACTIVITY_PAGE_SIZE))
    expect(w.skipped).toBe(0)
  })

  test("a malformed activity is skipped and counted, not fatal", async () => {
    const broken = { ...dataset, activities: [...dataset.activities, { activityName: "no id", startTimeLocal: `${today} 05:00:00` }] }
    const w = await runWith(broken, Effect.flatMap(TrainingData, (t) => t.activities(addDays(today, -6), today)))
    expect(w.skipped).toBe(1)
    expect(w.activities.length).toBeGreaterThan(0)
  })

  test("normalizes units and sports", async () => {
    const w = await runWith(dataset, Effect.flatMap(TrainingData, (t) => t.activities(addDays(today, -13), today)))
    const long = w.activities.find((a) => a.name === "Long trail run")!
    expect(long.sport).toBe("trail_run")
    expect(long.distanceKm).toBeGreaterThan(5)
    expect(long.durationMin).toBeGreaterThan(60)
    const strength = w.activities.find((a) => a.sport === "strength")!
    expect(strength.distanceKm).toBe(0)
  })

  test("HRV with no data in range (204) → empty list", async () => {
    const hrv = await runWith(dataset, Effect.flatMap(TrainingData, (t) => t.hrv(d("2020-01-01"), d("2020-01-10"))))
    expect(hrv).toEqual([])
  })

  test("wellness, zones and settings decode from the spec shapes", async () => {
    const [hrv, sleep, rhr, vo2, zones, prefs] = await runWith(
      dataset,
      Effect.flatMap(TrainingData, (t) =>
        Effect.all([
          t.hrv(addDays(today, -40), today),
          t.sleep(addDays(today, -40), today),
          t.restingHr(addDays(today, -40), today),
          t.vo2max(addDays(today, -60), today),
          t.hrZones,
          t.trainingPrefs
        ]))
    )
    expect(hrv.length).toBe(41) // chunked over two requests
    expect(hrv[0]!.status).toBeDefined()
    expect(sleep.length).toBe(41)
    expect(sleep[0]!.score).toBeGreaterThan(0)
    expect(rhr.length).toBe(41)
    expect(vo2.length).toBeGreaterThan(5)
    expect(zones[0]!.max).toBe(188)
    expect(prefs.availableDays).not.toContain("FRIDAY")
    expect(prefs.preferredLongDays).toEqual(["SATURDAY"])
    expect(prefs.timeZone).toBe("Asia/Jakarta")
  })
})
