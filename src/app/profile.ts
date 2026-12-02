/**
 * ProfileStore: the local athlete profile (races, goal, overrides).
 *
 *   load ──▶ read file (missing → empty profile) ──▶ JSON.parse ──▶ decode(ProfileFile)
 *
 * Read on every call so edits apply without restarting the server.
 */
import { Config, Context, Effect, Layer, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { emptyProfile, ProfileFile } from "../domain/athlete.ts"
import { formatParseError, ProfileError } from "../domain/errors.ts"

export interface LoadedProfile {
  readonly profile: ProfileFile
  readonly path: string
  readonly found: boolean
}

export const DEFAULT_PROFILE_PATH = join(homedir(), ".autotrain", "profile.json")

const decodeProfile = (path: string, raw: unknown) =>
  Schema.decodeUnknown(ProfileFile)(raw).pipe(
    Effect.mapError((e) => new ProfileError({ path, detail: formatParseError(e) }))
  )

export class ProfileStore extends Context.Tag("autotrain/ProfileStore")<
  ProfileStore,
  { readonly load: Effect.Effect<LoadedProfile, ProfileError> }
>() {
  /** Reads the file at AUTOTRAIN_PROFILE (default ~/.autotrain/profile.json). */
  static readonly layer = Layer.effect(
    ProfileStore,
    Effect.gen(function*() {
      const path = yield* Config.string("AUTOTRAIN_PROFILE").pipe(Config.withDefault(DEFAULT_PROFILE_PATH))
      const load = Effect.gen(function*() {
        const text = yield* Effect.tryPromise({
          try: () => readFile(path, "utf8"),
          catch: (e) => e as NodeJS.ErrnoException
        }).pipe(
          Effect.map((t): string | undefined => t),
          Effect.catchIf((e) => e.code === "ENOENT", () => Effect.succeed(undefined)),
          Effect.mapError((e) => new ProfileError({ path, detail: `cannot read file: ${e.message}` }))
        )
        if (text === undefined) return { profile: emptyProfile, path, found: false }
        const raw = yield* Effect.try({
          try: () => JSON.parse(text) as unknown,
          catch: (e) => new ProfileError({ path, detail: `not valid JSON: ${(e as Error).message}` })
        })
        const profile = yield* decodeProfile(path, raw)
        return { profile, path, found: true }
      })
      return { load }
    })
  )

  /** A fixed profile (demo mode, tests). `raw` is in the JSON form of profile.json. */
  static readonly fixed = (raw: unknown, path = "(built-in demo profile)") =>
    Layer.effect(
      ProfileStore,
      Effect.map(decodeProfile(path, raw), (profile) => ({
        load: Effect.succeed({ profile, path, found: true })
      }))
    )
}
