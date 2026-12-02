# Autotrain

A local [MCP](https://modelcontextprotocol.io) server that connects Claude to your Garmin Connect data through
Garmin's **official, read-only Personal API**. It adds two deterministic engines for trail and ultra runners:

- **Weekly training menu**: running sessions (long run, back-to-back, uphill intervals, tempo, vert, easy) plus
  **functional strength** (climb / descend / light). Sized from your last 4 weeks of Garmin data, periodized toward
  your goal race, and adjusted for HRV and form.
- **Race projection**: a finish-time range (optimistic / likely / conservative) for a trail race, built from your past
  results. It scales them by effort distance and adjusts for your fitness change since. It also reports the
  fitness/fatigue/form (CTL/ATL/TSB) trajectory to race day.

Claude calls the engines and explains the results; it does not make up the numbers. Every output includes the rules
that fired, the inputs used, and the assumptions.

Real output on the built-in demo account (`--demo`):

```
plan_week    base week of 2026-12-14, 24 weeks to Demo Ridge 50K 2027 · 7.25 h on feet (~64.1 km-effort,
             900 m D+) · long run 2:10 on SAT · quality: Hill sprints TUE · 2 strength
             (+ every session with HR range, structure and exercises, and the rules that produced it)

project_race Demo Ridge 50K 2027 (50 km, 2800 m D+, 78 km-effort) · likely 11:58 (optimistic 11:05,
             conservative 13:17) at current fitness · goal 11:30: within reach on a good day
             · The plan leads to CTL 56.3 on race morning, vs 40.7 before Demo Ridge 50K (+15.6).
```

## Why the official Personal API

Since October 2026, Garmin Connect lets anyone create a **Personal API key** for their own data (Connect web →
Settings → Personal API). It is official and self-serve. It is also read-only and covers your own data only. The
unofficial login libraries many Garmin tools relied on (garth and others) stopped working when Garmin changed its auth
flow.

The trade-off is that the API is **read-only**. Workouts cannot be pushed to the watch, because Garmin's Training API is
limited to business partners. Autotrain gives you the plan; you enter key sessions on the watch yourself.

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.1.

```sh
git clone https://github.com/indraakkk/Autotrain && cd Autotrain
bun install
bun run src/cli.ts plan_week --demo        # try it on a synthetic account, no Garmin needed
```

### 1. Create your Garmin Personal API key

1. Open <https://connect.garmin.com/app/settings/personalApiToken> (Garmin Connect web, signed in).
2. **Create Key** → accept the terms → choose an expiry (30, 90, 180 days or 1 year) → **Create**.
3. Copy the key. It is shown only once. Garmin emails you about a week before it expires.

### 2. Write your profile

Garmin knows your activities, HR zones and training days, but not your races. Put them in a local profile:

```sh
mkdir -p ~/.autotrain
cp profile.example.json ~/.autotrain/profile.json   # then edit it
```

| Field | Meaning |
|---|---|
| `goalRace` | `name`, `date` (YYYY-MM-DD), `distanceKm`, `elevationGainM`, optional `goalTime` ("11:30") |
| `pastRaces[]` | Same fields plus `finishTime` ("12:52"). Same-course and recent results count most. |
| `availability` | Optional: `days` (e.g. `["TUESDAY","THURSDAY","SATURDAY","SUNDAY"]`), `longRunDay`, `maxWeeklyHours` (default 12). Without `days`, Garmin's training-day settings are used. |
| `heartRate` | Optional overrides: `max`, `rest`, `lactateThreshold`. Otherwise Garmin's HR zones are used. |
| `strength` | Optional: `equipment` (`bodyweight` \| `dumbbells` \| `gym`), `sessionsPerWeek` (0–3). |
| `startingWeeklyHours` | Used only when Garmin has no recent running history (default 4). |
| `timeZone` | Optional IANA zone; defaults to your Garmin setting. |

The file is re-read on every call, so edits apply immediately. Call the `athlete_profile` tool to see what is in use
and where each value came from.

### 3. Add it to Claude

**Claude Code**

```sh
claude mcp add --transport stdio --scope user \
  --env GARMIN_PERSONAL_API_KEY=YOUR_KEY \
  autotrain -- bun run /ABSOLUTE/PATH/TO/Autotrain/src/main.ts
```

**Claude Desktop**: in `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "autotrain": {
      "command": "/ABSOLUTE/PATH/TO/bun",
      "args": ["run", "/ABSOLUTE/PATH/TO/Autotrain/src/main.ts"],
      "env": { "GARMIN_PERSONAL_API_KEY": "YOUR_KEY" }
    }
  }
}
```

Use the absolute path from `which bun`; desktop apps do not inherit your shell's `PATH`. To try everything first
without a key, use `"env": { "AUTOTRAIN_DEMO": "1" }`.

Then ask Claude things like *"plan my next week"*, *"plan the week of 12 January, I can only run Tue/Thu/Sat/Sun"*,
*"show my season to race day"*, *"project my goal race"*, *"how is my HRV and sleep trending?"*.

## Tools

| Tool | What it returns |
|---|---|
| `plan_week` | 7-day menu: every session with duration, HR range, vert, structure, strength exercises; target vs planned volume; baseline weeks; readiness; the rules that fired. Overrides: `weekStart`, `phase`, `downWeek`, `days`, `longRunDay`, `maxWeeklyHours`. |
| `plan_season` | Week-by-week outline to race day (phase, down weeks, hours, long run, vert, sessions) and the CTL/ATL/TSB it leads to. |
| `project_race` | Finish-time range with per-race scaling, fitness signals, weights, uncertainty sources, goal verdict, race-morning load. Optional ad-hoc `race`. |
| `training_load` | Weekly on-feet volume and CTL/ATL/TSB for the last N weeks. |
| `athlete_profile` | HR zones, training days, goal and past races in use, with their sources. |
| `garmin_activities` | Normalized activities in a date range, with km-effort and training stress. |
| `garmin_activity` | One activity with splits. |
| `garmin_wellness` | Daily HRV (status vs baseline), sleep, resting HR. |
| `garmin_get` | Raw read-only GET of any Personal API data endpoint (stress, Body Battery, fitness age, …). |

All tools are read-only. Each one is also a terminal command: `bun run src/cli.ts <tool> '{"json":"args"}' [--demo]`.

## How the engines work

The engines are pure functions in `src/engines`. Constants are named and documented in the code, and `test/` pins the
behavior.

**Load.** Each activity gets *hrTSS*: Banister TRIMP scaled so one hour at lactate-threshold HR scores 100. Without
HR, and always for strength, it gets a per-sport estimate. CTL is a 42-day exponential average and ATL a 7-day one;
TSB is yesterday's CTL − ATL.

**Volume** is hours on feet (run, trail run, hike). Time is the robust unit on trails. *km-effort* = km + D+/100 (ITRA)
compares runs with different climbing.

**Periodization** counts back from the race week:

- base ≥ 14 weeks out, build 6–13, peak 2–5, taper 1, race week 0, then 2 recovery weeks.
- Every 4th week before the taper is a down week at 70 %.
- Weekly hours grow 4–6 % from the recent reference, never above 1.2 × the 4-week average (acute:chronic) or your max
  weekly hours.
- Long runs are a phase-dependent share of the week, may grow at most +15 % / +20 min, and peak weeks of ≥ 6 h add a
  back-to-back.
- Weekly vert scales with the climbing rate your race demands, capped from your recent vert.

**Weekly layout.**

- The long run goes on your long-run day.
- Quality sessions are never the day before or after the long run, and never next to each other.
- With 7 training days there is a full rest day after the long run.
- Strength A (climb: step-ups, split squats, single-leg RDL, calves) and B (descend: eccentric step-downs, lateral
  lunges, Copenhagen plank, tibialis, balance) go on hard days first, 48 h apart, never the day before the long run.
  They are lighter in peak, down and taper weeks.
- Readiness (current or next week only) works like this:
  - 2 LOW/POOR HRV nights in the last 5, 3 UNBALANCED nights, or TSB < −25 → **caution**: −15 %, one quality session.
  - 3 LOW/POOR nights or TSB < −35 → **recover**: −30 %, no quality sessions.

**Projection.**

- Each past race is scaled to the target by effort distance, T ∝ E^k (Riegel).
  - k defaults to 1.08 for ultra-trail. It is fitted from your races when they differ enough in length, after adjusting
    them to common fitness and shrinking toward the default.
- Each result is multiplied by a fitness factor: the change in Garmin VO2 max and in aerobic efficiency (km-effort per
  hour per heartbeat on steady runs) between the weeks before that race and the last 6 weeks, clamped to ±15 %.
- Results are weighted by recency (1-year half-life), similarity of effort, and same course (×1.5).
- The range is likely × (1 − u) to likely × (1 + 1.5u). The uncertainty u starts at 5 % and grows with a single
  anchor, a missing fitness signal, extrapolation and time to race.
- The estimate is for **current fitness**. The race-morning CTL the plan leads to is reported next to it, not turned
  into minutes, because no model maps CTL to finish time on a mountain course reliably.

## Limitations

- **Read-only.** No workout push to the watch (business-only Training API).
- **New API.** Garmin documents the token endpoint only as "returns an access token"; the client accepts plain-text
  JWT or JSON. Data endpoints and fields follow Garmin's published spec (see
  [docs/garmin-personal-api.md](docs/garmin-personal-api.md)). Training status, training readiness and the race
  predictor are not in the Personal API.
- **Plans are rules, not a coach.** They are conservative by design (ramp caps, down weeks) and do not know about
  injuries, illness, heat, or life. Distances are estimates; prescriptions are in time and HR. Not medical advice.

## Privacy and security

- Your key is read from the environment and held in memory as a redacted value. Access tokens (24 h) are kept in memory
  only. Neither is logged or included in errors.
- The only host contacted is `personal.connectapi.garmin.com` (`GARMIN_API_BASE_URL` can point to the `.cn` server).
  Tool results go to Claude, which is the point; nothing else leaves your machine.
- Your profile lives outside the repo (`~/.autotrain/profile.json`), and `profile.json` is git-ignored in case you put
  one here.

## Configuration

| Variable | Default | |
|---|---|---|
| `GARMIN_PERSONAL_API_KEY` | – | Required for live data |
| `AUTOTRAIN_PROFILE` | `~/.autotrain/profile.json` | Profile path |
| `AUTOTRAIN_DEMO` | – | `1` = synthetic account, no key needed |
| `GARMIN_API_BASE_URL` | `https://personal.connectapi.garmin.com` | |
| `GARMIN_MIN_REQUEST_INTERVAL_MS` | `250` | Spacing between Garmin requests |
| `AUTOTRAIN_LOG_LEVEL` | `info` | Logs go to stderr (stdout is the MCP channel) |

## Development

```sh
bun test              # 100+ tests: engines, Garmin client (auth/retry/decode), pagination, tools, MCP protocol
bun run typecheck
bun run src/cli.ts list
```

Stack: TypeScript, [Effect](https://effect.website) 3, Bun, `@modelcontextprotocol/sdk`. The design (call graph,
error strategy, layers) is in [docs/architecture.md](docs/architecture.md).
