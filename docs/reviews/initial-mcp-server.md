# Production Readiness Review — initial autotrain MCP server
Verdict: Ship (after fixes below, all applied and tested)   |   Blockers: 0 open (1 found, fixed)

Scope: everything in the first commit, which covers:
- `src/` (Garmin client, training data, engines, tools, MCP wiring)
- `test/`
- docs

Method: each input was traced with concrete bad values through the CLI and tests. Each failure state was exercised
with a scripted HTTP server.

## Blockers (must fix before done)
- [V][Blocker] `src/engines/projection.ts`: weights were rounded to 3 decimals *before* the weighted mean. One old,
  dissimilar past race (weight ≈ 0.0004, a realistic profile) rounded to 0, gave 0/0, and returned
  `likely NaN:NaN`. **Fixed:** the mean now uses raw weights normalized in log space, rounding happens only for
  display, and a non-finite estimate becomes `InsufficientData`. Test: "an old, dissimilar single race still gives a
  finite estimate".

## Findings by dimension
### D — Input contracts
- [D][Major] `IsoDate` accepted any year. `weekStart: "9999-12-31"` produced "−415989 weeks to race", and years near
  10000 break `toISOString` date math. **Fixed:** years are limited to 1990–2100, and `plan_week` requires `weekStart`
  within 52 weeks of today.
- [D][Major] Race fields were unbounded: `distanceKm: 1e-6` or `1e12` reached the engines. **Fixed:** distance 1–1000 km,
  climb 0–50 000 m, name 1–120 chars, durations above 0 and at most 400 h, at most 50 past races.
- [D][Major] `days: ["SATURDAY","SATURDAY"]` passed `minItems(2)` and planned a 1-day week. **Fixed:** `TrainingDays`
  requires 2–7 *distinct* days, in both tools and profile.
- [D][Major] Profile HR overrides could be inconsistent (rest > max gives zero stress everywhere). **Fixed:** they must
  satisfy rest < LTHR < max.
- [D][Minor] `garmin_get` query was unbounded. **Fixed:** at most 20 keys matching `[A-Za-z0-9_]{1,40}`, values ≤ 200
  chars, path ≤ 300 chars. `garmin_activity` ids are capped at `MAX_SAFE_INTEGER`.
- [D][Minor] Env config was unbounded. **Fixed:** `GARMIN_MIN_REQUEST_INTERVAL_MS` must be 0–10000.
- External responses: decoded with Effect Schema from the published spec. Nullable fields are accepted. Malformed
  activity items are skipped and counted; pagination is capped (30 pages) and truncation is reported.

### R — Error honesty
- [R][Major] Validation messages for optional fields printed Effect's union branch ("Expected undefined, actual …"),
  which reads like the wrong cause. **Fixed:** `formatParseError` prints `path: rule`, e.g.
  `weekStart: expected a calendar date YYYY-MM-DD between 1990 and 2100`.
- [R][Minor] HTTP 403 was described as a revoked key. **Fixed:** the message names both causes (endpoint not in the
  Personal API, or key revoked).
- Client vs server errors stay distinct:
  - bad arguments → `InvalidToolInput`
  - Garmin 4xx → `GarminRequestError` (not retried)
  - 5xx, network or timeout → `GarminUnavailable` (retried)
  - contract drift → `GarminDecodeError`, naming the path
  - defects → "Internal error". Tool calls never raise protocol errors.

### I — Isolation & security
- [I][Major] A typo in `GARMIN_API_BASE_URL` would send the API key to that host. **Fixed:** only `https://` URLs on
  `*.garmin.com` or `*.garmin.cn` are accepted; anything else is a startup failure.
- [I][Minor] Garmin error bodies were copied into error details; an echoed key or token would reach Claude. **Fixed:**
  the key and token are scrubbed to `[redacted]` (tested).
- The key and token are `Redacted` and held in memory only. They are never logged; a test checks they are absent from
  errors.
- `garmin_get` is GET-only, uses a fixed host, rejects `..`, `//`, absolute URLs and the token endpoint, and
  URL-encodes the query.
- Single-user local stdio server: there is no multi-tenant surface. Everything is read-only, so there is nothing
  destructive to authorize.

### V — Scale & failure
- [V][Major] There was no request timeout, so a hung Garmin connection blocked a tool indefinitely. **Fixed:** a 20 s
  timeout per request becomes a retryable `GarminUnavailable` (tested with a server that never answers).
- [V][Minor] Two concurrent 401s each dropped the *current* token, so the second dropped the first one's fresh token
  and exchanged again. **Fixed:** compare-and-drop (tested: three concurrent 401s, two exchanges in total).
- [V][Minor] `project_race` fetched data for every past race. **Fixed:** it uses the 12 most recent, with a warning.
- Weakest link: Garmin itself (undocumented rate limits, API launched in October 2026).
  - Mitigations: one request in flight, 250 ms spacing, retry only 429/5xx/timeout (3×, exponential + jitter,
    Retry-After ≤ 30 s), 5-minute response cache, per-call windows capped (≤ 366 days of activities, ≤ 92 days of
    wellness).
  - Breakpoint: `training_load` with 52 weeks issues ~6 activity pages; `project_race` with 12 anchors issues ~13
    windows plus 13 VO2 calls, about 10 s at the default spacing. Acceptable for an interactive tool. At larger scale I
    would cache activities per day on disk and fetch only new ones.
- Deferred on purpose: the 5-minute cache means a just-synced activity can take up to 5 minutes to appear (documented).

### E — Decision ownership
See the decision log. The coaching constants are owned as conservative heuristics, not fitted models:
- growth 1.06 / 1.04
- long-run shares and caps
- vert factors
- readiness thresholds
- the uncertainty increments
- the 0.92 training-to-race factor

They are named, commented and pinned by tests, and the README says they are rules, not a coach.

### S — Proof / tests
105 tests (`bun test`) cover:
- every engine invariant (determinism, spacing of hard days, caps, phases, taper, race week, readiness, projection
  math, NaN regression)
- every client failure state (token cached; 401 refresh; persistent 401; rejected key; 429 retry; 5xx exhaustion; 404
  no-retry; non-JSON; schema drift; 204; missing key; cache; timeout; secret scrubbing; concurrent refresh; base-URL
  validation; config bounds)
- pagination, skipped items and truncation
- profile contract (including the shipped example)
- tool bounds and messages
- the MCP protocol over an in-memory transport

The only path not proven is the **live Garmin API**: no key exists in the build environment. The fake follows the
published spec, and the token response parser accepts both documented-by-report forms. The first live call is the
remaining check; if a shape differs, the decode error names the endpoint and `garmin_get` shows the raw response.

## Decision log (ownership)
- Official Personal API: why: self-serve, sanctioned, and the unofficial SSO broke in 2026; trade-off: read-only, no
  workout push; at scale: still per-user keys only, since the API is not for serving others.
- Effect Schema as the single schema for tool inputs (low-level MCP `Server`): why: decode at the boundary with one
  source of truth; trade-off: uses the SDK's lower-level class; at scale: same.
- Fake API at the HttpClient boundary: why: tests and demo run the production auth/retry/decode code; trade-off: the
  fake must track the spec; at scale: add recorded fixtures from a real account.
- Hours as the volume unit: why: terrain makes distance targets meaningless on trails; trade-off: distance is an
  estimate; at scale: per-terrain pace models.
- Partial decoding of activity lists: why: one odd activity should not block a plan; trade-off: silently smaller
  history (mitigated: counted and reported); at scale: alert when the skip rate rises.
- Retry transient errors only (429, 5xx, network, timeout): why: retrying 4xx or decode errors cannot succeed and
  hides drift; trade-off: a few seconds of backoff on outages; at scale: circuit breaker.
- Projection at current fitness, CTL trajectory reported separately: why: there is no reliable CTL→minutes mapping for
  mountain ultras; trade-off: a less "magic" answer; at scale: calibrate a personal model once enough races exist.
- Riegel k = 1.08 default, fitted only on fitness-adjusted races and shrunk: why: avoids confounding fitness with
  distance on 2–3 data points; trade-off: slow to personalize; at scale: hierarchical fit across many athletes.

## Fix plan
All items above are applied, with tests. The remaining step is a first run against a real Personal API key (see
README → Quick start).


---

# Addendum — remote HTTP mode, OAuth and update_profile
Verdict: Ship   |   Blockers: 0 open

Scope:
- `src/http.ts` and `src/http/server.ts`
- `src/http/oauth.ts`
- `ProfileStore.save`
- the `update_profile` tool
- the `Dockerfile`

Verified with 125 tests, and live against the built Docker image: health, 401 challenge, static bearer, the full OAuth
flow (discovery → DCR → sign-in → PKCE → token → MCP → refresh), and profile writes to the volume.

## Findings (all fixed, with tests)
- [I][Major] `src/http/oauth.ts`: open client registration accepted any https redirect URI. An attacker could register
  their own client and phish the owner into approving it on the real sign-in page. **Fixed:** redirect hosts are
  limited to claude.ai, claude.com, anthropic.com (and their subdomains) and loopback, plus
  `AUTOTRAIN_ALLOWED_REDIRECT_HOSTS`. The sign-in page names the return host.
- [I][Minor] `src/http/server.ts`: the sign-in rate limit keyed on the *first* `X-Forwarded-For` entry, which the client
  controls. **Fixed:** it keys on the proxy-appended last hop, with a global ceiling (30 / 15 min) on top.
- [D][Minor] `/register` read the request body without a size limit. **Fixed:** 64 KB limit (413). OAuth forms are
  limited to 64 KB, and `/mcp` bodies to 1 MB (transport `maxRequestBodySize`).
- [V][Minor] `GET /mcp` opened an SSE stream that closed at once because the server is stateless, which invites client
  reconnect loops. **Fixed:** an explicit 405 (`Allow: POST`).

## Checks that held
- Secrets:
  - The static token and the owner secret are compared in constant time.
  - Logs carry method, path, status and timing only; the token appears 0 times in server logs.
  - `?code=` never reaches logs because only the pathname is logged.
- The HTML page escapes every interpolation and sets CSP `default-src 'none'`, `frame-ancestors 'none'`,
  `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.
- OAuth:
  - PKCE S256 only.
  - Codes live 5 minutes and are single-use.
  - Access tokens live 1 hour and are bound to `<issuer>/mcp`.
  - Refresh tokens rotate, and reuse is rejected.
  - Tampered client ids are shown to the user and never redirected.
- `update_profile` validates the merged profile before writing. Writes are atomic (temp file + rename) with mode 0600.

## Decision log
- Single secret for the bearer token, the sign-in secret and OAuth signing: why: one thing to set and rotate; trade-off:
  rotation logs out everything (intended); at scale: per-client revocation with a token store.
- Stateless signed artifacts: why: survive redeploys on platforms without a database; trade-off: no individual
  revocation, and single-use is tracked in memory (a restart forgets used codes, but those expire within 5 minutes);
  at scale: a database-backed token store.
- Container runs as the image's default user: why: platform volumes mount root-owned, so a non-root user cannot write
  the profile; trade-off: less defense in depth inside the container; at scale: an init step that chowns `/data`,
  then drops privileges.
- No Garmin username/password (SSO) login: why: since March 2026 it requires evading Cloudflare bot protection and
  storing the password; trade-off: no workout push (Personal API is read-only); at scale: Garmin's official partner
  APIs with OAuth.


---

# Addendum — Cloudflare Workers target
Verdict: Ship (Paid plan recommended)   |   Blockers: 0

Scope:
- `src/worker.ts`, `wrangler.jsonc`
- `ProfileStore.kv`, `GarminTokenCache`
- the `useRuntime` option in `src/http/server.ts`

Verified under the real runtime (`wrangler dev`, workerd 2026-11-29, local KV):
- the full OAuth flow, including replay and refresh-reuse rejection
- all tools
- `update_profile` round-trips through KV
- bundle 2.1 MB, 424 KB gzipped

Tests: 132 (`test/worker.test.ts` runs the Worker's `fetch` with a fake KV).

## Findings
- [V][Major] Sharing one Effect runtime across requests would let a request await I/O (and timers) started by
  another. Workers forbid this and may cancel it when the first request ends. **Fixed:** a per-request runtime via
  `useRuntime`. Only plain data is shared: the token `Ref` and the OAuth maps.
- [E][Major] CPU budget: measured ~3.5 ms JSON parse + ~4 ms decode per 140 activities, plus ~1 ms per engine, so
  `plan_week` takes ~10 ms and `project_race` ~20 ms. That exceeds the Free plan's 10 ms. **Owned:** the README
  recommends the Paid plan and states which tools can fail on Free. **Deferred:** caching normalized activities in KV
  would cut repeat parsing by about 10×.
- [R][Minor] The cached handler captured the first request's bindings. **Fixed:** handlers are keyed by the `env`
  object. On workerd that object is stable per isolate (checked: replay protection holds across requests).
- [D][Minor] A missing `AUTOTRAIN_ACCESS_TOKEN` secret now gets a 500 that names the `wrangler secret put` fix, not a
  crash. A missing KV binding makes `update_profile` report the binding to add.

## Accepted
- OAuth single-use and sign-in rate limits are per isolate, and Cloudflare may run several isolates. A replayed code
  could succeed on another isolate within its 5-minute life. It would still need the PKCE verifier, which only the
  client holds. The 256-bit owner secret and PKCE are the real protection. A Durable Object would make this exact if
  ever needed.
- KV is eventually consistent (global propagation up to about 60 s). For one athlete editing their own profile this
  is invisible in practice.
