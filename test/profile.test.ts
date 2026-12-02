import { describe, expect, test } from "bun:test"
import { Either, Schema } from "effect"
import { ProfileFile } from "../src/domain/athlete.ts"
import { formatParseError } from "../src/domain/errors.ts"

const decode = Schema.decodeUnknownEither(ProfileFile)

describe("profile.json contract", () => {
  test("the shipped example is valid", async () => {
    const example = await Bun.file(new URL("../profile.example.json", import.meta.url)).json()
    expect(Either.isRight(decode(example))).toBe(true)
  })

  test("rejects out-of-order heart rates with the rule in the message", () => {
    const r = decode({ heartRate: { rest: 170, max: 160 } })
    expect(Either.isLeft(r)).toBe(true)
    if (Either.isLeft(r)) expect(formatParseError(r.left)).toContain("rest < lactateThreshold < max")
  })

  test("rejects impossible race data", () => {
    const race = { name: "R", date: "2026-05-01", distanceKm: 50, elevationGainM: 2000, finishTime: "12:00" }
    expect(Either.isRight(decode({ pastRaces: [race] }))).toBe(true)
    expect(Either.isLeft(decode({ pastRaces: [{ ...race, finishTime: "0:00" }] }))).toBe(true)
    expect(Either.isLeft(decode({ pastRaces: [{ ...race, finishTime: "999:59" }] }))).toBe(true)
    expect(Either.isLeft(decode({ pastRaces: [{ ...race, date: "2026-02-30" }] }))).toBe(true)
    expect(Either.isLeft(decode({ pastRaces: [{ ...race, name: "" }] }))).toBe(true)
    expect(Either.isLeft(decode({ availability: { days: ["MONDAY", "MONDAY"] } }))).toBe(true)
    expect(Either.isLeft(decode({ availability: { maxWeeklyHours: 0 } }))).toBe(true)
  })

  test("unknown fields are ignored, so notes can live in the file", () => {
    expect(Either.isRight(decode({ _comment: "my notes", pastRaces: [] }))).toBe(true)
  })
})
