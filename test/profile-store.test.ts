import { afterEach, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProfileStore } from "../src/app/profile.ts"
import { d } from "./helpers.ts"

const dirs: Array<string> = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const withStore = async <A>(env: Record<string, string>, f: (s: ProfileStore["Type"]) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.flatMap(ProfileStore, f).pipe(
      Effect.provide(ProfileStore.layer),
      Effect.withConfigProvider(ConfigProvider.fromMap(new Map(Object.entries(env))))
    ) as Effect.Effect<A>
  )

describe("ProfileStore (file)", () => {
  test("missing file → empty profile; env JSON seeds it; a saved file wins over the seed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "autotrain-"))
    dirs.push(dir)
    const path = join(dir, "nested", "profile.json")
    const empty = await withStore({ AUTOTRAIN_PROFILE: path }, (s) => s.load)
    expect(empty.found).toBe(false)
    expect(empty.source).toBe("none")

    const seedJson = JSON.stringify({ goalRace: { name: "Seed", date: "2027-05-01", distanceKm: 42, elevationGainM: 2000 } })
    const seeded = await withStore({ AUTOTRAIN_PROFILE: path, AUTOTRAIN_PROFILE_JSON: seedJson }, (s) => s.load)
    expect(seeded.source).toBe("env")
    expect(seeded.profile.goalRace?.name).toBe("Seed")

    const saved = await withStore({ AUTOTRAIN_PROFILE: path, AUTOTRAIN_PROFILE_JSON: seedJson }, (s) =>
      s.save({
        pastRaces: [{ name: "Saved", date: d("2026-05-01"), distanceKm: 30, elevationGainM: 1500, finishTime: 330 }]
      }))
    expect(saved.source).toBe("file")
    const text = await readFile(path, "utf8")
    expect(JSON.parse(text).pastRaces[0].finishTime).toBe("5:30")
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    const reloaded = await withStore({ AUTOTRAIN_PROFILE: path, AUTOTRAIN_PROFILE_JSON: seedJson }, (s) => s.load)
    expect(reloaded.source).toBe("file")
    expect(reloaded.profile.goalRace).toBeUndefined()
    expect(reloaded.profile.pastRaces[0]?.finishTime).toBe(330)
  })

  test("invalid file content is a ProfileError naming the field", async () => {
    const dir = await mkdtemp(join(tmpdir(), "autotrain-"))
    dirs.push(dir)
    const path = join(dir, "profile.json")
    await Bun.write(path, JSON.stringify({ goalRace: { name: "x", date: "2027-13-01", distanceKm: 10, elevationGainM: 0 } }))
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(ProfileStore, (s) => s.load).pipe(
        Effect.provide(ProfileStore.layer),
        Effect.withConfigProvider(ConfigProvider.fromMap(new Map([["AUTOTRAIN_PROFILE", path]])))
      )
    )
    expect(exit._tag).toBe("Failure")
    expect(JSON.stringify(exit)).toContain("goalRace.date")
  })
})


