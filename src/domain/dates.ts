/**
 * Calendar-date arithmetic on `YYYY-MM-DD` strings.
 *
 * Everything training-related is bucketed by the athlete's *local* calendar
 * date, so dates are plain strings with no time zone attached. Arithmetic
 * goes through a day number (days since 1970-01-01, computed in UTC), which
 * keeps it free of DST and host-timezone effects.
 */
import { Brand, ParseResult, Schema } from "effect"

export type IsoDate = string & Brand.Brand<"IsoDate">

const DAY_MS = 86_400_000
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/

/** Years outside this range are typos for a training tool, and break date math near year 10000. */
export const MIN_YEAR = 1990
export const MAX_YEAR = 2100

const isValidIsoDate = (s: string): boolean => {
  if (!ISO_RE.test(s)) return false
  const ms = Date.parse(`${s}T00:00:00Z`)
  const year = Number(s.slice(0, 4))
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s && year >= MIN_YEAR && year <= MAX_YEAR
}

/** Schema for a calendar date. Decodes a string into the `IsoDate` brand. */
export const IsoDate = Schema.String.pipe(
  Schema.filter(isValidIsoDate, {
    message: () => `expected a calendar date YYYY-MM-DD between ${MIN_YEAR} and ${MAX_YEAR}`,
    jsonSchema: { pattern: "^\\d{4}-\\d{2}-\\d{2}$", format: "date" }
  }),
  Schema.brand("IsoDate"),
  Schema.annotations({ description: "Calendar date, YYYY-MM-DD" })
)

/** Unsafe constructor for literals and already-validated values (tests, internal math). */
export const isoDate = (s: string): IsoDate => {
  if (!isValidIsoDate(s)) throw new Error(`Invalid IsoDate: ${s}`)
  return s as IsoDate
}

export const toDayNumber = (d: IsoDate): number => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY_MS)

export const fromDayNumber = (n: number): IsoDate => new Date(n * DAY_MS).toISOString().slice(0, 10) as IsoDate

export const addDays = (d: IsoDate, days: number): IsoDate => fromDayNumber(toDayNumber(d) + days)

/** `a - b` in days. */
export const diffDays = (a: IsoDate, b: IsoDate): number => toDayNumber(a) - toDayNumber(b)

export const minDate = (a: IsoDate, b: IsoDate): IsoDate => (a <= b ? a : b)
export const maxDate = (a: IsoDate, b: IsoDate): IsoDate => (a >= b ? a : b)

export const WEEKDAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const
export type Weekday = (typeof WEEKDAYS)[number]
export const Weekday = Schema.Literal(...WEEKDAYS)

/** 0 = Monday … 6 = Sunday. 1970-01-01 was a Thursday (index 3). */
export const weekdayIndex = (d: IsoDate): number => (((toDayNumber(d) + 3) % 7) + 7) % 7

export const weekdayOf = (d: IsoDate): Weekday => WEEKDAYS[weekdayIndex(d)] as Weekday

export const indexOfWeekday = (w: Weekday): number => WEEKDAYS.indexOf(w)

/** Monday of the ISO week containing `d`. */
export const mondayOf = (d: IsoDate): IsoDate => addDays(d, -weekdayIndex(d))

/** Next Monday strictly after `d` unless `d` is itself a Monday. */
export const upcomingMonday = (d: IsoDate): IsoDate => (weekdayIndex(d) === 0 ? d : addDays(mondayOf(d), 7))

/** Local calendar date of an instant in an IANA time zone. Falls back to UTC for unknown zones. */
export const localDate = (epochMillis: number, timeZone: string | undefined): IsoDate => {
  const fmt = (tz: string | undefined) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(
      new Date(epochMillis)
    )
  try {
    return fmt(timeZone) as IsoDate
  } catch {
    return fmt("UTC") as IsoDate
  }
}

/** Inclusive list of dates from `from` to `to`. */
export const dateRange = (from: IsoDate, to: IsoDate): ReadonlyArray<IsoDate> => {
  const out: Array<IsoDate> = []
  for (let n = toDayNumber(from); n <= toDayNumber(to); n++) out.push(fromDayNumber(n))
  return out
}

/** Split an inclusive range into consecutive chunks of at most `maxDays` days. */
export const chunkRange = (
  from: IsoDate,
  to: IsoDate,
  maxDays: number
): ReadonlyArray<{ readonly from: IsoDate; readonly to: IsoDate }> => {
  const out: Array<{ from: IsoDate; to: IsoDate }> = []
  let start = toDayNumber(from)
  const end = toDayNumber(to)
  while (start <= end) {
    const stop = Math.min(start + maxDays - 1, end)
    out.push({ from: fromDayNumber(start), to: fromDayNumber(stop) })
    start = stop + 1
  }
  return out
}

// ---------------------------------------------------------------------------
// Durations ("h:mm" / "h:mm:ss")
// ---------------------------------------------------------------------------

const DURATION_RE = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/

/** Minutes from "12:34" or "12:34:00". Returns undefined when malformed. */
export const parseDuration = (s: string): number | undefined => {
  const m = DURATION_RE.exec(s.trim())
  if (!m) return undefined
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 60 : 0)
}

/** Longest accepted race time: 400 h covers multi-day ultras. */
export const MAX_DURATION_MINUTES = 400 * 60

/** Schema for a race time like "12:34" or "12:34:00", decoded to minutes (0 < t ≤ 400 h). */
export const DurationMinutes = Schema.transformOrFail(Schema.String, Schema.Number, {
  strict: true,
  decode: (s, _, ast) => {
    const minutes = parseDuration(s)
    return minutes === undefined || minutes <= 0 || minutes > MAX_DURATION_MINUTES
      ? ParseResult.fail(new ParseResult.Type(ast, s, "expected a duration like 12:34 or 12:34:00, above 0:00 and at most 400:00"))
      : ParseResult.succeed(minutes)
  },
  encode: (n) => ParseResult.succeed(formatDuration(n))
}).annotations({ description: "Duration as h:mm or h:mm:ss" })

/** "12:34" for 754 minutes. Rounds to the nearest minute. */
export const formatDuration = (minutes: number): string => {
  const total = Math.max(0, Math.round(minutes))
  const h = Math.floor(total / 60)
  const m = total % 60
  return `${h}:${m.toString().padStart(2, "0")}`
}
