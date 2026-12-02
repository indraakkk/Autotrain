/**
 * Every failure the server can surface, as tagged data.
 *
 * Layering (see docs/architecture.md):
 *   HttpClientError / ParseError   → GarminError        (garmin/client.ts)
 *   GarminError / file IO          → AppError            (app/*)
 *   AppError                       → MCP `isError` text  (mcp/server.ts, via `describeError`)
 *
 * Errors carry context, never secrets: no API keys, tokens or raw headers.
 */
import { Data, ParseResult } from "effect"

/** `GARMIN_PERSONAL_API_KEY` is not configured. */
export class MissingApiKey extends Data.TaggedError("MissingApiKey")<{}> {}

/** The key was rejected (expired, revoked, or mistyped), or a token stopped being accepted. */
export class GarminAuthError extends Data.TaggedError("GarminAuthError")<{
  readonly status: number
  readonly stage: "token" | "request"
}> {}

/** HTTP 429 that persisted through retries. */
export class GarminRateLimited extends Data.TaggedError("GarminRateLimited")<{
  readonly path: string
  readonly retryAfterSeconds: number | undefined
}> {}

/** Non-retryable 4xx (bad date range, unknown activity, endpoint not in the Personal API). */
export class GarminRequestError extends Data.TaggedError("GarminRequestError")<{
  readonly path: string
  readonly status: number
  readonly detail: string
}> {}

/** Network failure or 5xx that persisted through retries. */
export class GarminUnavailable extends Data.TaggedError("GarminUnavailable")<{
  readonly path: string
  readonly detail: string
}> {}

/** Garmin answered, but not in the shape the Personal API spec promises. */
export class GarminDecodeError extends Data.TaggedError("GarminDecodeError")<{
  readonly path: string
  readonly detail: string
}> {}

export type GarminError =
  | MissingApiKey
  | GarminAuthError
  | GarminRateLimited
  | GarminRequestError
  | GarminUnavailable
  | GarminDecodeError

/** The athlete profile file exists but cannot be read or does not match the schema. */
export class ProfileError extends Data.TaggedError("ProfileError")<{
  readonly path: string
  readonly detail: string
}> {}

/** An engine was asked for something the available data cannot support. */
export class InsufficientData extends Data.TaggedError("InsufficientData")<{
  readonly detail: string
}> {}

/** Tool arguments failed validation. */
export class InvalidToolInput extends Data.TaggedError("InvalidToolInput")<{
  readonly tool: string
  readonly detail: string
}> {}

export type AppError = GarminError | ProfileError | InsufficientData | InvalidToolInput

const KEY_HELP =
  "Create a Personal API key in Garmin Connect (Settings → Personal API, https://connect.garmin.com/app/settings/personalApiToken) " +
  "and set it as GARMIN_PERSONAL_API_KEY in the MCP server's env."

/** Human-readable, actionable message for an error. Used at the MCP boundary only. */
export const describeError = (e: AppError): string => {
  switch (e._tag) {
    case "MissingApiKey":
      return `Garmin is not connected: GARMIN_PERSONAL_API_KEY is not set. ${KEY_HELP} ` +
        "To try the tools without Garmin, start the server with AUTOTRAIN_DEMO=1."
    case "GarminAuthError":
      return e.stage === "token"
        ? `Garmin rejected the Personal API key (HTTP ${e.status}). It may be expired, revoked or mistyped. ${KEY_HELP}`
        : e.status === 403
        ? "Garmin refused access (HTTP 403) even with a fresh token: this endpoint may not be part of the Personal API, " +
          `or the key was revoked. ${KEY_HELP}`
        : `Garmin rejected the access token (HTTP ${e.status}) even after refreshing it. The key may have been revoked. ${KEY_HELP}`
    case "GarminRateLimited":
      return `Garmin is rate-limiting requests (${e.path}).` +
        (e.retryAfterSeconds !== undefined ? ` Retry after ~${e.retryAfterSeconds}s.` : " Wait a minute and retry.")
    case "GarminRequestError":
      return `Garmin refused the request ${e.path} (HTTP ${e.status}): ${e.detail}`
    case "GarminUnavailable":
      return `Garmin could not be reached for ${e.path}: ${e.detail}`
    case "GarminDecodeError":
      return `Garmin returned data in an unexpected shape for ${e.path}: ${e.detail}. ` +
        "The Personal API may have changed; the garmin_get tool shows the raw response."
    case "ProfileError":
      return `Athlete profile ${e.path} is invalid: ${e.detail}`
    case "InsufficientData":
      return `Not enough data: ${e.detail}`
    case "InvalidToolInput":
      return `Invalid arguments for ${e.tool}: ${e.detail}`
  }
}

/**
 * One line per violated constraint, "path: reason". Drops the "Expected undefined" branch Effect reports for
 * every optional field, which only restates that the field was present.
 */
export const formatParseError = (e: ParseResult.ParseError): string => {
  const issues = ParseResult.ArrayFormatter.formatErrorSync(e)
  const relevant = issues.filter((i) => !i.message.startsWith("Expected undefined"))
  const lines = (relevant.length > 0 ? relevant : issues).map(
    (i) => `${i.path.length > 0 ? i.path.join(".") : "(arguments)"}: ${i.message}`
  )
  return [...new Set(lines)].join("; ")
}
