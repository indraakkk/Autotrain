/**
 * ProfileStore: the athlete profile (races, goal, overrides).
 *
 *   load ──▶ file at AUTOTRAIN_PROFILE ─(missing)─▶ AUTOTRAIN_PROFILE_JSON ─(unset)─▶ empty
 *        ──▶ JSON.parse ──▶ decode(ProfileFile)
 *   save ──▶ encode(ProfileFile) ──▶ write temp file (0600) ──▶ rename (atomic)
 *
 * The file is read on every call, so edits (by hand or via update_profile) apply immediately.
 * AUTOTRAIN_PROFILE_JSON seeds a deployed server until the first save writes the file.
 */
import { Config, Context, Effect, Layer, Option, Ref, Schema } from "effect"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { emptyProfile, ProfileFile } from "../domain/athlete.ts"
import { formatParseError, ProfileError } from "../domain/errors.ts"

export interface LoadedProfile {
  readonly profile: ProfileFile
  readonly path: string
  readonly found: boolean
  readonly source: "file" | "env" | "kv" | "none" | "built-in"
}

/** Computed on use, not at import: runtimes without a home directory (Workers) never call it. */
export const defaultProfilePath = () => join(homedir(), ".autotrain", "profile.json")

/** The subset of a Cloudflare KV namespace this store uses. */
export interface KvLike {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

const decodeProfile = (path: string, raw: unknown) =>
  Schema.decodeUnknown(ProfileFile)(raw).pipe(
    Effect.mapError((e) => new ProfileError({ path, detail: formatParseError(e) }))
  )

const parseJson = (path: string, text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (e) => new ProfileError({ path, detail: `not valid JSON: ${(e as Error).message}` })
  })

/** The profile in its JSON (file) form: dates as strings, durations as "h:mm". */
export const encodeProfile = (profile: ProfileFile) => Schema.encodeSync(ProfileFile)(profile)

export class ProfileStore extends Context.Tag("autotrain/ProfileStore")<
  ProfileStore,
  {
    readonly load: Effect.Effect<LoadedProfile, ProfileError>
    readonly save: (profile: ProfileFile) => Effect.Effect<LoadedProfile, ProfileError>
  }
>() {
  /** File at AUTOTRAIN_PROFILE (default ~/.autotrain/profile.json), seeded by AUTOTRAIN_PROFILE_JSON. */
  static readonly layer = Layer.effect(
    ProfileStore,
    Effect.gen(function*() {
      const path = yield* Config.option(Config.string("AUTOTRAIN_PROFILE")).pipe(
        Effect.map(Option.getOrElse(defaultProfilePath))
      )
      const seed = yield* Config.option(Config.string("AUTOTRAIN_PROFILE_JSON"))

      const load = Effect.gen(function*() {
        const text = yield* Effect.tryPromise({
          try: () => readFile(path, "utf8"),
          catch: (e) => e as NodeJS.ErrnoException
        }).pipe(
          Effect.map((t): string | undefined => t),
          Effect.catchIf((e) => e.code === "ENOENT", () => Effect.succeed(undefined)),
          Effect.mapError((e) => new ProfileError({ path, detail: `cannot read file: ${e.message}` }))
        )
        if (text !== undefined) {
          const profile = yield* decodeProfile(path, yield* parseJson(path, text))
          return { profile, path, found: true, source: "file" } satisfies LoadedProfile
        }
        if (Option.isSome(seed) && seed.value.trim().length > 0) {
          const where = "AUTOTRAIN_PROFILE_JSON"
          const profile = yield* decodeProfile(where, yield* parseJson(where, seed.value))
          return { profile, path, found: true, source: "env" } satisfies LoadedProfile
        }
        return { profile: emptyProfile, path, found: false, source: "none" } satisfies LoadedProfile
      })

      const save = (profile: ProfileFile) =>
        Effect.tryPromise({
          try: async () => {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 })
            const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
            await writeFile(tmp, `${JSON.stringify(encodeProfile(profile), null, 2)}\n`, { mode: 0o600 })
            await rename(tmp, path)
          },
          catch: (e) => new ProfileError({ path, detail: `cannot write file: ${(e as Error).message}` })
        }).pipe(Effect.as({ profile, path, found: true, source: "file" } satisfies LoadedProfile))

      return { load, save }
    })
  )

  /**
   * Cloudflare KV under one key. Until the first save, `seed` (JSON form, e.g. AUTOTRAIN_PROFILE_JSON or the
   * demo profile) is used. Without a namespace bound, reads fall back to the seed and saves fail with a fix.
   */
  static readonly kv = (kv: KvLike | undefined, seed: unknown = undefined, key = "profile") => {
    const where = `KV:${key}`
    const seeded = (): Effect.Effect<LoadedProfile, ProfileError> =>
      seed === undefined
        ? Effect.succeed({ profile: emptyProfile, path: where, found: false, source: "none" })
        : Effect.map(decodeProfile("profile seed", seed), (profile) => ({ profile, path: where, found: true, source: "env" }))
    return Layer.succeed(ProfileStore, {
      load: kv === undefined
        ? seeded()
        : Effect.tryPromise({
          try: () => kv.get(key),
          catch: (e) => new ProfileError({ path: where, detail: `cannot read KV: ${(e as Error).message}` })
        }).pipe(
          Effect.flatMap((text) =>
            text === null
              ? seeded()
              : Effect.flatMap(parseJson(where, text), (raw) =>
                Effect.map(decodeProfile(where, raw), (profile): LoadedProfile => ({ profile, path: where, found: true, source: "kv" })))
          )
        ),
      save: (profile: ProfileFile) =>
        kv === undefined
          ? Effect.fail(
            new ProfileError({ path: where, detail: "no KV namespace bound: add the AUTOTRAIN_KV binding in wrangler.jsonc" })
          )
          : Effect.tryPromise({
            try: () => kv.put(key, JSON.stringify(encodeProfile(profile))),
            catch: (e) => new ProfileError({ path: where, detail: `cannot write KV: ${(e as Error).message}` })
          }).pipe(Effect.as({ profile, path: where, found: true, source: "kv" } satisfies LoadedProfile))
    })
  }

  /** An in-memory profile (demo mode, tests). `raw` is in the JSON form of profile.json. */
  static readonly fixed = (raw: unknown, path = "(built-in demo profile)") =>
    Layer.effect(
      ProfileStore,
      Effect.gen(function*() {
        const ref = yield* Ref.make(yield* decodeProfile(path, raw))
        const loaded = (profile: ProfileFile): LoadedProfile => ({ profile, path, found: true, source: "built-in" })
        return {
          load: Effect.map(Ref.get(ref), loaded),
          save: (profile: ProfileFile) => Effect.as(Ref.set(ref, profile), loaded(profile))
        }
      })
    )
}
