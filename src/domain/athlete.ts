/**
 * The athlete: what the engines need to know beyond raw activities.
 *
 * Two sources merge into `Athlete`:
 *   - Garmin (HR zones, training-day preferences, time zone), read live.
 *   - The local profile file (races, goal, overrides), which Garmin cannot know.
 * Profile values win where both exist.
 */
import { Schema } from "effect"
import { DurationMinutes, IsoDate, Weekday, WEEKDAYS } from "./dates.ts"

const Bpm = Schema.Number.pipe(Schema.int(), Schema.between(30, 240))
const RaceName = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120))
const DistanceKm = Schema.Number.pipe(Schema.between(1, 1000)).annotations({ description: "Race distance in km (1–1000)" })
const ElevationGainM = Schema.Number.pipe(Schema.between(0, 50_000)).annotations({ description: "Total climb in m (0–50000)" })
const WeeklyHours = Schema.Number.pipe(Schema.greaterThan(0), Schema.lessThanOrEqualTo(40))

/** Training days: 2–7 distinct weekdays. */
export const TrainingDays = Schema.Array(Weekday).pipe(
  Schema.minItems(2),
  Schema.maxItems(7),
  Schema.filter((days) => new Set(days).size === days.length, { message: () => "training days must be distinct" })
)

export const RaceSpec = Schema.Struct({
  name: RaceName,
  date: IsoDate,
  distanceKm: DistanceKm,
  elevationGainM: ElevationGainM,
  goalTime: Schema.optional(DurationMinutes)
})
export type RaceSpec = typeof RaceSpec.Type

export const PastRace = Schema.Struct({
  name: RaceName,
  date: IsoDate,
  distanceKm: DistanceKm,
  elevationGainM: ElevationGainM,
  finishTime: DurationMinutes,
  /** Garmin activity id of the race recording, if any. Informational. */
  activityId: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.positive())),
  notes: Schema.optional(Schema.String.pipe(Schema.maxLength(500)))
})
export type PastRace = typeof PastRace.Type

export const Equipment = Schema.Literal("bodyweight", "dumbbells", "gym")
export type Equipment = typeof Equipment.Type

export const PastRaces = Schema.Array(PastRace).pipe(Schema.maxItems(50))

export const AvailabilitySettings = Schema.Struct({
  days: Schema.optional(TrainingDays),
  longRunDay: Schema.optional(Weekday),
  maxWeeklyHours: Schema.optional(WeeklyHours)
})

export const HeartRateSettings = Schema.Struct({
  max: Schema.optional(Bpm),
  rest: Schema.optional(Bpm),
  lactateThreshold: Schema.optional(Bpm)
}).pipe(
  Schema.filter((h) => {
    const ordered = (lo: number | undefined, hi: number | undefined) => lo === undefined || hi === undefined || lo < hi
    return ordered(h.rest, h.max) && ordered(h.rest, h.lactateThreshold) && ordered(h.lactateThreshold, h.max)
  }, { message: () => "heart rates must satisfy rest < lactateThreshold < max" })
)

export const StrengthSettings = Schema.Struct({
  equipment: Schema.optional(Equipment),
  sessionsPerWeek: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(0, 3)))
})

export const TimeZoneName = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64))

/** Shape of ~/.autotrain/profile.json. Every field is optional. */
export const ProfileFile = Schema.Struct({
  goalRace: Schema.optional(RaceSpec),
  pastRaces: Schema.optionalWith(PastRaces, { default: () => [] }),
  availability: Schema.optional(AvailabilitySettings),
  heartRate: Schema.optional(HeartRateSettings),
  strength: Schema.optional(StrengthSettings),
  timeZone: Schema.optional(TimeZoneName),
  /** Weekly hours to start from when Garmin has no recent history. */
  startingWeeklyHours: Schema.optional(WeeklyHours)
})

/**
 * Partial update of the profile: each top-level field present replaces the stored one,
 * `null` removes it. Lists (pastRaces) are replaced whole.
 */
export const ProfilePatch = Schema.Struct({
  goalRace: Schema.optional(Schema.NullOr(RaceSpec)),
  pastRaces: Schema.optional(PastRaces),
  availability: Schema.optional(Schema.NullOr(AvailabilitySettings)),
  heartRate: Schema.optional(Schema.NullOr(HeartRateSettings)),
  strength: Schema.optional(Schema.NullOr(StrengthSettings)),
  timeZone: Schema.optional(Schema.NullOr(TimeZoneName)),
  startingWeeklyHours: Schema.optional(Schema.NullOr(WeeklyHours))
})
export type ProfileFile = typeof ProfileFile.Type

export const emptyProfile: ProfileFile = { pastRaces: [] }

export interface HrZones {
  readonly max: number
  readonly rest: number
  readonly lactateThreshold: number
  /** Lower bounds (bpm) of zones 1..5. */
  readonly floors: readonly [number, number, number, number, number]
  readonly source: "garmin" | "profile" | "estimated"
}

export interface Availability {
  readonly days: ReadonlyArray<Weekday>
  readonly longRunDay: Weekday
  readonly maxWeeklyHours: number
  readonly source: string
}

export interface Athlete {
  readonly hr: HrZones | undefined
  readonly availability: Availability
  readonly goalRace: RaceSpec | undefined
  readonly pastRaces: ReadonlyArray<PastRace>
  readonly equipment: Equipment
  readonly strengthSessionsOverride: number | undefined
  readonly timeZone: string | undefined
  readonly startingWeeklyHours: number
}

export const DEFAULT_MAX_WEEKLY_HOURS = 12
export const DEFAULT_STARTING_WEEKLY_HOURS = 4
export const DEFAULT_LONG_RUN_DAY: Weekday = "SATURDAY"

/** Garmin's zone configuration, already decoded to plain numbers. */
export interface GarminZoneConfig {
  readonly sport: string | undefined
  readonly max: number | undefined
  readonly rest: number | undefined
  readonly lactateThreshold: number | undefined
  readonly floors: readonly [number | undefined, number | undefined, number | undefined, number | undefined, number | undefined]
}

/** Garmin's training-day preferences (Connect: Settings → Training days). */
export interface GarminTrainingPrefs {
  readonly availableDays: ReadonlyArray<Weekday>
  readonly preferredLongDays: ReadonlyArray<Weekday>
  readonly timeZone: string | undefined
}

/** Garmin's default %HRmax zones: 50/60/70/80/90 %. */
const pctFloors = (max: number): readonly [number, number, number, number, number] => [
  Math.round(0.5 * max),
  Math.round(0.6 * max),
  Math.round(0.7 * max),
  Math.round(0.8 * max),
  Math.round(0.9 * max)
]

const allDefined = <T>(xs: ReadonlyArray<T | undefined>): xs is ReadonlyArray<T> => xs.every((x) => x !== undefined)

/**
 * Resolve HR zones. Precedence: profile overrides > Garmin running zones > Garmin default zones > none.
 * Without any max HR there are no zones; engines then fall back to duration-based load.
 */
export const resolveHrZones = (
  profile: ProfileFile,
  garmin: ReadonlyArray<GarminZoneConfig>
): HrZones | undefined => {
  const zones = garmin.find((z) => z.sport === "RUNNING" && z.max !== undefined) ??
    garmin.find((z) => z.max !== undefined)
  const p = profile.heartRate
  const max = p?.max ?? zones?.max
  if (max === undefined) return undefined
  const rest = p?.rest ?? (zones?.rest !== undefined && zones.rest > 0 ? zones.rest : 55)
  const lthr = p?.lactateThreshold ??
    (zones?.lactateThreshold !== undefined && zones.lactateThreshold > 0 ? zones.lactateThreshold : Math.round(0.89 * max))
  const garminFloors = zones?.floors
  const floors = garminFloors && allDefined(garminFloors) && p?.max === undefined
    ? (garminFloors as readonly [number, number, number, number, number])
    : pctFloors(max)
  const source = p?.max !== undefined ? "profile" : zones !== undefined ? "garmin" : "estimated"
  return { max, rest, lactateThreshold: lthr, floors, source }
}

/** Resolve training availability. Precedence: profile > Garmin settings > every day. */
export const resolveAvailability = (profile: ProfileFile, garmin: GarminTrainingPrefs | undefined): Availability => {
  const p = profile.availability
  const garminDays = garmin && garmin.availableDays.length >= 2 ? garmin.availableDays : undefined
  const days = p?.days ?? garminDays ?? WEEKDAYS
  const sortedDays = WEEKDAYS.filter((d) => days.includes(d))
  const longCandidate = p?.longRunDay ?? garmin?.preferredLongDays.find((d) => sortedDays.includes(d))
  const longRunDay = longCandidate && sortedDays.includes(longCandidate)
    ? longCandidate
    : sortedDays.includes(DEFAULT_LONG_RUN_DAY)
    ? DEFAULT_LONG_RUN_DAY
    : (sortedDays[sortedDays.length - 1] ?? DEFAULT_LONG_RUN_DAY)
  const source = p?.days ? "profile" : garminDays ? "garmin" : "default (all days)"
  return {
    days: sortedDays,
    longRunDay,
    maxWeeklyHours: p?.maxWeeklyHours ?? DEFAULT_MAX_WEEKLY_HOURS,
    source
  }
}

export const resolveAthlete = (
  profile: ProfileFile,
  garminZones: ReadonlyArray<GarminZoneConfig>,
  garminPrefs: GarminTrainingPrefs | undefined
): Athlete => ({
  hr: resolveHrZones(profile, garminZones),
  availability: resolveAvailability(profile, garminPrefs),
  goalRace: profile.goalRace,
  pastRaces: [...profile.pastRaces].sort((a, b) => (a.date < b.date ? -1 : 1)),
  equipment: profile.strength?.equipment ?? "bodyweight",
  strengthSessionsOverride: profile.strength?.sessionsPerWeek,
  timeZone: profile.timeZone ?? garminPrefs?.timeZone,
  startingWeeklyHours: profile.startingWeeklyHours ?? DEFAULT_STARTING_WEEKLY_HOURS
})
