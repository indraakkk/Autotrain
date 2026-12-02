import { describe, expect, test } from "bun:test"
import { Either, Schema } from "effect"
import {
  addDays,
  chunkRange,
  diffDays,
  formatDuration,
  IsoDate,
  localDate,
  mondayOf,
  parseDuration,
  upcomingMonday,
  weekdayIndex,
  weekdayOf
} from "../src/domain/dates.ts"
import { d } from "./helpers.ts"

describe("dates", () => {
  test("weekday arithmetic", () => {
    expect(weekdayOf(d("2026-12-02"))).toBe("WEDNESDAY")
    expect(weekdayIndex(d("2026-12-06"))).toBe(6)
    expect(mondayOf(d("2026-12-06"))).toBe(d("2026-11-30"))
    expect(upcomingMonday(d("2026-12-02"))).toBe(d("2026-12-07"))
    expect(upcomingMonday(d("2026-12-07"))).toBe(d("2026-12-07"))
  })

  test("add/diff across month, year and leap day", () => {
    expect(addDays(d("2027-02-28"), 1)).toBe(d("2027-03-01"))
    expect(addDays(d("2028-02-28"), 1)).toBe(d("2028-02-29"))
    expect(addDays(d("2026-12-31"), 1)).toBe(d("2027-01-01"))
    expect(diffDays(d("2027-06-05"), d("2026-12-02"))).toBe(185)
  })

  test("IsoDate schema rejects impossible dates", () => {
    const decode = Schema.decodeUnknownEither(IsoDate)
    expect(Either.isRight(decode("2026-02-28"))).toBe(true)
    expect(Either.isLeft(decode("2026-02-30"))).toBe(true)
    expect(Either.isLeft(decode("2026-2-3"))).toBe(true)
  })

  test("durations round-trip", () => {
    expect(parseDuration("12:34")).toBe(754)
    expect(parseDuration("12:34:30")).toBeCloseTo(754.5)
    expect(parseDuration("16h39")).toBeUndefined()
    expect(formatDuration(754)).toBe("12:34")
    expect(formatDuration(59.6)).toBe("1:00")
  })

  test("chunkRange covers the range without overlap", () => {
    const chunks = chunkRange(d("2026-01-01"), d("2026-03-01"), 28)
    expect(chunks[0]).toEqual({ from: d("2026-01-01"), to: d("2026-01-28") })
    expect(chunks[chunks.length - 1]?.to).toBe(d("2026-03-01"))
    for (let i = 1; i < chunks.length; i++) expect(addDays(chunks[i - 1]!.to, 1)).toBe(chunks[i]!.from)
  })

  test("localDate uses the athlete's time zone", () => {
    const instant = Date.parse("2026-12-02T20:00:00Z") // 03:00 next day in Jakarta
    expect(localDate(instant, "Asia/Jakarta")).toBe(d("2026-12-03"))
    expect(localDate(instant, "America/Los_Angeles")).toBe(d("2026-12-02"))
    expect(localDate(instant, "Not/AZone")).toBe(d("2026-12-02"))
  })
})
