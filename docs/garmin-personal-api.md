# Garmin Personal API notes

Source of truth: Garmin's published OpenAPI spec, "Garmin Connect Personal API" 1.0.0, rendered at
<https://developer.garmin.com/gc-developer-program/personal/swagger-docs/>, and the
[Personal API FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/). Last checked 2026-12-02.

## Auth

- Create a key at <https://connect.garmin.com/app/settings/personalApiToken>. Expiry is 30, 90 or 180 days, or 1 year.
  The key is shown once.
- `POST https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token` with
  `Authorization: ApiKey <key>` returns an access token. It is valid for 24 h or until the key expires, whichever comes
  first. There are no refresh tokens; you exchange the key again.
- The response format is not documented. Reports say it is a plain-text JWT. `parseTokenBody` also accepts a JSON
  string or `{access_token|accessToken|token}`.
- Data calls use `Authorization: Bearer <token>`. Servers: `personal.connectapi.garmin.com`, `personal.connectapi.garmin.cn`.
- Rate limits are not documented. The client spaces requests (250 ms default), retries 429/5xx with backoff, and caches
  successful GETs for 5 minutes.

## Endpoints used

| Use | Endpoint | Params / limits |
|---|---|---|
| Activities | `GET /activitylist-service/activities/search/activities` | `startDate`, `endDate` (YYYY-MM-DD), `start`, `limit` (default 99), newest first |
| Activity detail | `GET /activity-service/activity/{activityId}` | summary + split summaries |
| HRV | `GET /hrv-service/hrv/daily/{fromDate}/{toDate}` | 204 when empty; chunked to 28 days |
| Sleep | `GET /sleep-service/sleep/dailySleepSummariesByDate` | `startDate`, `endDate`, max 31 days (chunked to 28) |
| Resting HR | `GET /usersummary-service/v2/dailysummaries` | `startDate`, `endDate`, max 1 year; `data[].heartRate.restingValue` |
| VO2 max | `GET /metrics-service/metrics/maxmet/daily/{startDate}/{endDate}` | `[].generic.vo2MaxPreciseValue` |
| HR zones | `GET /biometric-service/heartRateZones/v2` | `generateDefaults=true`; per sport: max, resting, LTHR, zone floors |
| Settings | `GET /userprofile-service/userprofile/settings` | `timeZone`, `availableTrainingDays`, `preferredLongTrainingDays` |

Activity fields used (SummarizedActivityDTO): `activityId`, `activityName`, `startTimeLocal` ("yyyy-MM-dd HH:mm:ss",
local), `activityType.typeKey`, `eventType.typeKey` ("race"), `distance` (m), `duration` / `elapsedDuration` /
`movingDuration` (s), `elevationGain` / `elevationLoss` (m), `averageHR`, `maxHR`, `activityTrainingLoad`,
`aerobicTrainingEffect`, `avgGradeAdjustedSpeed` (m/s). Absent values arrive as `null`.

Other read endpoints in the spec, available through `garmin_get`:

- `/usersummary-service/usersummary/daily`
- `/usersummary-service/stats/{steps,stress,hydration}/daily/{start}/{end}`
- `/wellness-service/wellness/bodyBattery/reports/daily`
- `/wellness-service/wellness/dailyHeartRate`
- `/wellness-service/wellness/daily/spo2acclimation/{date}`
- `/weight-service/weight/{all,range}/{start}/{end}`
- `/fitnessage-service/fitnessage/v2/{date}`
- `/sleep-service/sleep/dailySleep`
- `/hrv-service/hrv/{date}`
- `/activity-service/activity/{id}/workouts`
- `/activity-service/activity/activityTypes/simple`
- `/wellnessactivity-service/activity/summary/range/{from}/{until}`
- `/nutrition-service/food/logs/{date}`
- `/goal-service/goal/user/effective/weightgoal/{start}/{end}`
- women's health under `/periodichealth-service/...`
- the original activity file at `/download-service/files/activity/{id}` (a zip, so not useful as JSON)

## Not available

There is nothing to write: no workouts, calendar, courses or settings (the Training and Courses APIs are business-tier).
There is also no training status, training readiness, race predictor or recovery time.
