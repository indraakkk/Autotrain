# Architecture

## Call graph

```
Claude ──MCP stdio──▶ mcp/server.ts
                        tools/list ─▶ name, description, JSON Schema (generated from Effect Schema), readOnlyHint
                        tools/call ─▶ tool.call(args)
                                        │
             decode args (Effect Schema) ─┤  ParseError → InvalidToolInput
                                        ▼
                          AthleteContext.get ──▶ ProfileStore.load        (local profile.json)
                                        │    └─▶ TrainingData.hrZones / trainingPrefs
                                        ▼
                          TrainingData.activities / hrv / vo2max ...
                                        │
                                        ▼
                          GarminClient.get(path, schema)
                            cache ─▶ token ─▶ spaced GET ─▶ triage status ─▶ decode
                                        │
                                        ▼
                          engines (pure): load · periodization · menu · season · projection · strength
                                        │
                                        ▼
                          JSON result  |  isError + describeError(e)
```

## A / E / R per node

| Node | A (succeeds with) | E (fails with → strategy) | R (needs) |
|---|---|---|---|
| `GarminConfig.layer` | key (Redacted), base URL, spacing | `ConfigError` → **die at startup** (misconfiguration) | env |
| `GarminClient.get` | decoded `A` | `MissingApiKey`, `GarminAuthError` → escape to user (actionable)<br>401/403 on data → **escape hatch**: drop token, re-exchange once<br>`GarminRateLimited`, `GarminUnavailable` → **retry** 3× exponential + jitter, honoring Retry-After ≤ 30 s<br>`GarminRequestError` (4xx) → no retry<br>`GarminDecodeError` → no retry (contract drift; `garmin_get` shows raw) | `HttpClient`, `GarminConfig` |
| `TrainingData.*` | domain values (`Activity`, `HrvNight`, …) | `GarminError` passthrough; malformed activity **items** are skipped and counted, not fatal | `GarminClient` |
| `ProfileStore.load` | profile (empty if file missing) | `ProfileError` (unreadable / invalid JSON / schema) → escape to user | env, filesystem |
| `AthleteContext.get` | resolved `Athlete` + today (athlete's time zone) | zones/settings `GarminRequestError`/`GarminDecodeError` → **fallback** with warning (inline divergent strategy); everything else fails | `ProfileStore`, `TrainingData`, `Clock` |
| tools | JSON-able result | `AppError` → `isError` text via `describeError`; defects → "Internal error" | `TrainingData`, `AthleteContext`, `GarminClient` |
| engines | plain data | `projectRace` returns `Either<Projection, InsufficientData>`; everything else is total | nothing |

Error scoping: the HTTP layer receives `HttpClientError`/`ParseError` and emits `GarminError`. The app layer adds
`ProfileError`, `InsufficientData` and `InvalidToolInput`. The MCP boundary turns `AppError` into text. No caller ever
sees an HTTP or parse error type.

## Layers

```
GarminConfig ─┐
HttpClient ───┴─▶ GarminClient ─▶ TrainingData ─┐
                                 ProfileStore ──┴─▶ AthleteContext
```

`LiveLayer` and `demoLayer` differ only at the leaves. Demo swaps in `fakeGarminHttp` (a fake Personal API built from
the published spec) and a built-in profile. The token exchange, retries, status triage and decoding all run the
production code in demo mode and in tests. Layer values are built once per process, so there is one token cache, one
request gate and one response cache.

## Decisions

- **Official Personal API.** It is self-serve, read-only and own-data only. The unofficial SSO libraries broke in 2026.
  The cost is that it cannot write workouts.
- **Low-level MCP `Server`.** Tool inputs are Effect Schemas, decoded at the boundary. Their JSON Schema is generated
  from the same value (`JSONSchema.make`). `McpServer.registerTool` would need parallel zod schemas.
- **Effect 3.** It uses class-based `Context.Tag` services with `static readonly layer` and `Data.TaggedError`. The code
  would port to Effect 4 mostly mechanically.
- **Deterministic engines.** Same inputs, same outputs. No randomness, no wall clock inside engines; `today` is an input.
  Every output carries its `rationale` / `assumptions` so Claude can explain rather than invent.
- **Hours as the volume unit, km-effort for comparisons.** Terrain makes distance meaningless as a trail target.
- **Projection at current fitness.** The CTL trajectory is reported next to the estimate, not folded into the time.

## Logging

stdout is the MCP channel. The Effect logger is replaced with a stderr logfmt logger (`AUTOTRAIN_LOG_LEVEL`). Garmin
requests are logged at debug level by path and status only.
