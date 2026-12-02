/**
 * Synthetic Garmin account + fake Personal API server, for demo mode (AUTOTRAIN_DEMO=1) and tests.
 *
 * The fake sits at the HttpClient boundary: the real GarminClient (token exchange, Bearer auth,
 * status triage, retries, decoding) runs unchanged on top of it. Responses use the field names
 * and units of Garmin's published Personal API spec.
 *
 * The data is generated deterministically from a seed and dated relative to `today`, so the
 * demo always looks current. It describes a fictional runner, not anyone's real account.
 */
import { HttpClient, HttpClientResponse } from "@effect/platform"
import { Effect } from "effect"
import { addDays, diffDays, type IsoDate, mondayOf } from "../domain/dates.ts"
import { TOKEN_PATH } from "./client.ts"

export const DEMO_API_KEY = "demo-personal-api-key"

type Json = Record<string, unknown>

export interface DemoDataset {
  readonly today: IsoDate
  readonly activities: ReadonlyArray<Json>
  readonly hrv: ReadonlyArray<Json>
  readonly sleep: ReadonlyArray<Json>
  readonly dailySummaries: ReadonlyArray<Json>
  readonly vo2: ReadonlyArray<Json>
  readonly zones: ReadonlyArray<Json>
  readonly settings: Json
  /** Profile in its JSON (encoded) form, as it would be written in profile.json. */
  readonly profile: unknown
}

/** mulberry32: small deterministic PRNG. */
const prng = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const HR = { max: 188, rest: 52, lthr: 168 }

const TYPES = {
  running: { typeId: 1, typeKey: "running", parentTypeId: 17 },
  trail_running: { typeId: 6, typeKey: "trail_running", parentTypeId: 1 },
  hiking: { typeId: 3, typeKey: "hiking", parentTypeId: 17 },
  strength_training: { typeId: 13, typeKey: "strength_training", parentTypeId: 29 }
} as const

interface RaceDef {
  readonly name: string
  readonly date: IsoDate
  readonly distanceKm: number
  readonly vertM: number
  readonly finishMin: number
}

const datasets = new Map<string, DemoDataset>()

/** Memoized per date: generating ~2 years of activities is the expensive part of demo mode. */
export const makeDemoDataset = (today: IsoDate, seed = 2027): DemoDataset => {
  const key = `${today}:${seed}`
  const cached = datasets.get(key)
  if (cached) return cached
  const dataset = generateDemoDataset(today, seed)
  datasets.clear()
  datasets.set(key, dataset)
  return dataset
}

const generateDemoDataset = (today: IsoDate, seed: number): DemoDataset => {
  const rand = prng(seed)
  const noise = (scale: number) => (rand() - 0.5) * 2 * scale
  const thisMonday = mondayOf(today)

  const bigRace: RaceDef = {
    name: "Demo Ridge 50K",
    date: addDays(thisMonday, -54 * 7 + 5),
    distanceKm: 50,
    vertM: 2800,
    finishMin: 12 * 60 + 52
  }
  const smallRace: RaceDef = {
    name: "Demo Hills 25K",
    date: addDays(thisMonday, -30 * 7 + 6),
    distanceKm: 25,
    vertM: 1200,
    finishMin: 4 * 60 + 35
  }
  const goalRaceDate = addDays(thisMonday, 26 * 7 + 5)

  const weekIndexOf = (d: IsoDate) => Math.round(diffDays(mondayOf(d), thisMonday) / 7)
  const bigW = weekIndexOf(bigRace.date)
  const smallW = weekIndexOf(smallRace.date)

  /** Weekly on-feet hours as a function of weeks from this week (negative = past). */
  const weeklyHours = (w: number): number => {
    const rel = w - bigW
    let h: number
    if (rel <= -40) h = 4.5
    else if (rel < -2) h = 4.5 + ((rel + 40) / 38) * 4.5 // build to ~9 h
    else if (rel === -2) h = 6
    else if (rel === -1) h = 5
    else if (rel === 0) h = 3
    else if (rel <= 2) h = 2.5
    else h = Math.min(5 + (rel - 3) * 0.04, 7) // slow climb back
    if (w === smallW) h = 4
    if (w === smallW - 1) h *= 0.75
    const down = ((w % 4) + 4) % 4 === 0 && rel !== 0 && w !== smallW
    return Math.max(2, (down ? h * 0.72 : h) * (1 + noise(0.06)))
  }

  /** Speed multiplier: fitness peaks before the big race, dips, then improves to above it. */
  const fitness = (date: IsoDate): number => {
    const d = diffDays(date, bigRace.date)
    if (d < -300) return 0.97
    if (d <= 0) return 0.97 + ((d + 300) / 300) * 0.03
    if (d <= 60) return 1.0 - (d / 60) * 0.03
    return Math.min(0.97 + ((d - 60) / 300) * 0.08, 1.05)
  }

  const activities: Array<Json> = []
  let id = 18_000_000_000
  const push = (o: {
    date: IsoDate
    hour: number
    name: string
    type: keyof typeof TYPES
    minutes: number
    km: number
    vert: number
    avgHr: number | null
    race?: boolean
  }) => {
    const seconds = Math.round(o.minutes * 60)
    const start = `${o.date} ${String(o.hour).padStart(2, "0")}:${String(Math.floor(rand() * 50)).padStart(2, "0")}:00`
    const strength = o.type === "strength_training"
    const trimpLike = o.avgHr === null ? 30 : (o.minutes * (o.avgHr - HR.rest)) / (HR.max - HR.rest) * 1.3
    activities.push({
      activityId: id++,
      activityName: o.name,
      startTimeLocal: start,
      startTimeGMT: start,
      activityType: TYPES[o.type],
      eventType: { typeId: o.race ? 1 : 9, typeKey: o.race ? "race" : "uncategorized" },
      distance: strength ? null : Math.round(o.km * 1000),
      duration: seconds,
      elapsedDuration: Math.round(seconds * (o.race ? 1.06 : 1.02)),
      movingDuration: Math.round(seconds * (o.race ? 0.9 : 0.97)),
      elevationGain: strength ? null : Math.round(o.vert),
      elevationLoss: strength ? null : Math.round(o.vert * 0.98),
      averageSpeed: strength ? null : (o.km * 1000) / seconds,
      avgGradeAdjustedSpeed: strength ? null : ((o.km + o.vert / 100) * 1000) / seconds,
      averageHR: o.avgHr,
      maxHR: o.avgHr === null ? null : Math.min(HR.max, Math.round(o.avgHr + 15 + rand() * 10)),
      activityTrainingLoad: Math.round(trimpLike),
      aerobicTrainingEffect: strength ? 1.2 : Math.round((2 + o.minutes / 90) * 10) / 10,
      anaerobicTrainingEffect: 0.3,
      vO2MaxValue: strength ? null : 49
    })
  }

  const firstMonday = addDays(thisMonday, -100 * 7)
  for (let w = firstMonday; w < thisMonday || w <= addDays(today, -1); w = addDays(w, 7)) {
    const hours = weeklyHours(weekIndexOf(w))
    const minutes = hours * 60
    const long = minutes * 0.33
    const quality = minutes * 0.13
    const easyEach = (minutes - long - quality) / 3
    const plan: Array<{ day: number; kind: "quality" | "easy" | "long" | "trail" | "strength" }> = [
      { day: 0, kind: "strength" },
      { day: 1, kind: "quality" },
      { day: 2, kind: "easy" },
      { day: 2, kind: "strength" },
      { day: 3, kind: "easy" },
      { day: 5, kind: "long" },
      { day: 6, kind: "trail" }
    ]
    for (const p of plan) {
      const date = addDays(w, p.day)
      if (date >= today) continue
      if (date === bigRace.date || date === smallRace.date) continue
      if (date > addDays(bigRace.date, -7) && date < addDays(bigRace.date, 14) && p.kind !== "easy") continue
      const f = fitness(date)
      switch (p.kind) {
        case "strength":
          push({ date, hour: 18, name: "Strength", type: "strength_training", minutes: 40 + noise(5), km: 0, vert: 0, avgHr: 104 })
          break
        case "quality": {
          const km = (quality / 5.4) * f
          push({ date, hour: 6, name: "Hill repeats", type: "running", minutes: quality, km, vert: km * 25, avgHr: Math.round(156 + noise(3)) })
          break
        }
        case "easy": {
          const km = (easyEach / 6.6) * f
          push({ date, hour: 6, name: "Easy run", type: "running", minutes: easyEach, km, vert: km * 8, avgHr: Math.round(126 + noise(3)) })
          break
        }
        case "long": {
          const effortKm = (long / 9.2) * f
          const km = effortKm / 1.45
          push({ date, hour: 5, name: "Long trail run", type: "trail_running", minutes: long, km, vert: km * 45, avgHr: Math.round(129 + noise(3)) })
          break
        }
        case "trail": {
          const effortKm = (easyEach / 9) * f
          const km = effortKm / 1.3
          push({ date, hour: 6, name: "Trail run", type: "trail_running", minutes: easyEach, km, vert: km * 30, avgHr: Math.round(125 + noise(3)) })
          break
        }
      }
    }
  }
  for (const r of [bigRace, smallRace]) {
    if (r.date < today) {
      push({ date: r.date, hour: 4, name: r.name, type: "trail_running", minutes: r.finishMin, km: r.distanceKm, vert: r.vertM, avgHr: 142, race: true })
    }
  }

  // Wellness, last 180 days.
  const hrv: Array<Json> = []
  const sleep: Array<Json> = []
  const dailySummaries: Array<Json> = []
  for (let d = addDays(today, -180); d <= today; d = addDays(d, 1)) {
    const night = 58 + noise(6)
    const status = d > addDays(today, -3) ? "BALANCED" : rand() < 0.12 ? "UNBALANCED" : "BALANCED"
    hrv.push({
      calendarDate: d,
      weeklyAvg: 57,
      lastNightAvg: Math.round(night),
      lastNight5MinHigh: Math.round(night + 18),
      status,
      feedbackPhrase: "HRV_BALANCED_1",
      baseline: { lowUpper: 47, balancedLow: 51, balancedUpper: 66, markerValue: 0.45 },
      createTimeStamp: `${d}T07:00:00.0`
    })
    const sleepSec = Math.round((6.9 + noise(0.6)) * 3600)
    sleep.push({
      id: Number(d.replaceAll("-", "")),
      calendarDate: d,
      sleepTimeSeconds: sleepSec,
      deepSleepSeconds: Math.round(sleepSec * 0.18),
      lightSleepSeconds: Math.round(sleepSec * 0.55),
      remSleepSeconds: Math.round(sleepSec * 0.22),
      awakeSleepSeconds: 1200,
      avgSleepStress: 18,
      avgHeartRate: 50,
      sleepScores: {
        overall: { value: Math.round(76 + noise(8)), qualifierKey: "GOOD" },
        totalDuration: { value: 80, qualifierKey: "GOOD" },
        rem: null
      }
    })
    dailySummaries.push({
      calendarDate: d,
      source: "garmin",
      heartRate: { restingValue: Math.round(HR.rest + noise(2)), minValue: 47, maxValue: 160 }
    })
  }

  // VO2 max: weekly points over 2 years.
  const vo2: Array<Json> = []
  for (let d = addDays(today, -700); d <= today; d = addDays(d, 7)) {
    const v = 48.2 * fitness(d) + noise(0.2)
    vo2.push({ generic: { calendarDate: d, vo2MaxPreciseValue: Math.round(v * 10) / 10, vo2MaxValue: Math.round(v) }, cycling: null })
  }

  const zones: Array<Json> = [
    {
      sport: "DEFAULT",
      trainingMethod: "HR_MAX",
      restingHeartRateUsed: HR.rest,
      lactateThresholdHeartRateUsed: HR.lthr,
      maxHeartRateUsed: HR.max,
      zone1Floor: 94,
      zone2Floor: 113,
      zone3Floor: 132,
      zone4Floor: 150,
      zone5Floor: 169,
      restingHrAutoUpdateUsed: true
    }
  ]

  const settings: Json = {
    displayName: "demo-runner",
    timeZone: "Asia/Jakarta",
    measurementSystem: "metric",
    availableTrainingDays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "SATURDAY", "SUNDAY"],
    preferredLongTrainingDays: ["SATURDAY"]
  }

  const profile: unknown = {
    goalRace: { name: "Demo Ridge 50K 2027", date: goalRaceDate, distanceKm: 50, elevationGainM: 2800, goalTime: "11:30" },
    pastRaces: [bigRace, smallRace]
      .filter((r) => r.date < today)
      .map((r) => ({
        name: r.name,
        date: r.date,
        distanceKm: r.distanceKm,
        elevationGainM: r.vertM,
        finishTime: `${Math.floor(r.finishMin / 60)}:${String(r.finishMin % 60).padStart(2, "0")}`
      })),
    availability: { maxWeeklyHours: 11 },
    strength: { equipment: "dumbbells" }
  }

  return { today, activities, hrv, sleep, dailySummaries, vo2, zones, settings, profile }
}

// ---------------------------------------------------------------------------
// Fake Personal API over HttpClient
// ---------------------------------------------------------------------------

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url")

/** A JWT-shaped (unsigned) token, so the client's expiry parsing is exercised. */
export const fakeJwt = (expSeconds: number) =>
  `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify({ exp: expSeconds, scope: ["CONNECT_READ"] }))}.sig`

const inRange = (date: unknown, from: string | null, to: string | null) =>
  typeof date === "string" && (from === null || date >= from) && (to === null || date <= to)

export interface FakeGarminOptions {
  readonly apiKey?: string
  /** Hook to observe requests (tests). */
  readonly onRequest?: (method: string, path: string) => void
}

/** HttpClient that behaves like the Garmin Personal API for `dataset`. */
export const fakeGarminHttp = (dataset: DemoDataset, options: FakeGarminOptions = {}): HttpClient.HttpClient => {
  const apiKey = options.apiKey ?? DEMO_API_KEY
  const issued = new Set<string>()
  return HttpClient.make((request, url) =>
    Effect.sync(() => {
      options.onRequest?.(request.method, url.pathname)
      const json = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(body === undefined ? null : JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" }
          })
        )
      const auth = request.headers["authorization"] ?? ""
      if (url.pathname === TOKEN_PATH) {
        if (request.method !== "POST") return json(405, { message: "method not allowed" })
        if (auth !== `ApiKey ${apiKey}`) return json(401, { message: "invalid key" })
        const token = fakeJwt(Math.floor(Date.now() / 1000) + 86_400)
        issued.add(token)
        return HttpClientResponse.fromWeb(request, new Response(token, { status: 200, headers: { "content-type": "text/plain" } }))
      }
      if (!auth.startsWith("Bearer ") || !issued.has(auth.slice(7))) return json(401, { message: "unauthorized" })

      const q = url.searchParams
      const p = url.pathname
      const seg = p.split("/")
      if (p === "/activitylist-service/activities/search/activities") {
        const start = Number(q.get("start") ?? 0)
        const limit = Number(q.get("limit") ?? 99)
        const matching = dataset.activities
          .filter((a) => inRange(String(a["startTimeLocal"]).slice(0, 10), q.get("startDate"), q.get("endDate")))
          .sort((a, b) => (String(a["startTimeLocal"]) < String(b["startTimeLocal"]) ? 1 : -1))
        return json(200, matching.slice(start, start + limit))
      }
      if (p.startsWith("/activity-service/activity/") && seg.length === 4) {
        const a = dataset.activities.find((x) => String(x["activityId"]) === seg[3])
        if (!a) return json(404, { message: "activity not found" })
        return json(200, {
          activityId: a["activityId"],
          activityName: a["activityName"],
          activityTypeDTO: a["activityType"],
          summaryDTO: { ...a, trainingEffect: a["aerobicTrainingEffect"] },
          splitSummaries: [
            { splitType: "RWD_RUN", noOfSplits: 1, distance: a["distance"], duration: a["duration"], elevationGain: a["elevationGain"], averageHR: a["averageHR"] }
          ]
        })
      }
      if (p.startsWith("/hrv-service/hrv/daily/")) {
        const items = dataset.hrv.filter((h) => inRange(h["calendarDate"], seg[4] ?? null, seg[5] ?? null))
        return items.length === 0 ? json(204, undefined) : json(200, { hrvSummaries: items, userProfilePk: 1 })
      }
      if (p === "/sleep-service/sleep/dailySleepSummariesByDate") {
        return json(200, dataset.sleep.filter((s) => inRange(s["calendarDate"], q.get("startDate"), q.get("endDate"))))
      }
      if (p === "/usersummary-service/v2/dailysummaries") {
        return json(200, { data: dataset.dailySummaries.filter((s) => inRange(s["calendarDate"], q.get("startDate"), q.get("endDate"))) })
      }
      if (p.startsWith("/metrics-service/metrics/maxmet/daily/")) {
        return json(
          200,
          dataset.vo2.filter((v) => inRange((v["generic"] as Json)["calendarDate"], seg[5] ?? null, seg[6] ?? null))
        )
      }
      if (p === "/biometric-service/heartRateZones/v2") return json(200, dataset.zones)
      if (p === "/userprofile-service/userprofile/settings") return json(200, dataset.settings)
      return json(404, { message: `no such endpoint in the fake: ${p}` })
    })
  )
}
