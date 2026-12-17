# Project rules for Claude sessions

## Workout steps: every step gets a Garmin step type (owner's standing rule, 2026-12-17)

Every step of every workout sent to Intervals.icu / Garmin (by `push-plan.js`, a `plans/*.txt` file, or the workout builder) must carry exactly one Garmin Connect step type:

**Warm Up · Run · Walk · Recover · Rest · Cool Down · Other**

- If a workout is given and it isn't clear which type a step is (walk? recover? run? rest?), **ask the owner before building or pushing it.** Don't guess. An easy minute between reps is not automatically "Recover": ask unless it was stated.
- Write the type explicitly on every step line. Don't rely on section names or on Intervals.icu inferring it from a low pace. Without an explicit type, Intervals sent the 1' easy parts of the 2026-12-17 ladder to Garmin as plain work steps.
- Every work step should also carry its target pace when the workout gives one.

How each type is written in Intervals.icu workout text:

| Garmin step type | Intervals.icu step line | Status |
|---|---|---|
| Warm Up | `- 15m 5:00-5:45/km Pace intensity=warmup` (or under a `Warmup` heading) | verified on the watch (2026-12-17) |
| Run | `- 4m 4:12-4:18/km Pace intensity=active` | verified on the watch (2026-12-17) |
| Recover | `- 1m 5:30-7:00/km Pace intensity=recovery` | verified on the watch (2026-12-17) |
| Rest | `- 1m intensity=rest` | not yet verified on Garmin |
| Cool Down | `- 10m 5:00-5:45/km Pace intensity=cooldown` (or under a `Cooldown` heading) | verified on the watch (2026-12-17) |
| Walk | no known Intervals.icu syntax | unknown: ask the owner; don't push until verified |
| Other | `intensity=other` (unverified) | unknown: ask the owner |

Pace targets reach the watch only when the runner has a **Threshold Pace** set in Intervals.icu (Settings > Sport Settings > Run > Pace Settings). Without it Intervals drops every pace target on the way to Garmin and the watch shows "No Target" (seen 2026-12-17; fixed by setting it, then verified on the watch). Check it with `node push-plan.js pacesettings <athlete>` before pushing to a new runner.

Until a mapping is verified with one owner-approved test workout (checked in Garmin Connect and on the watch, then deleted), treat it as unverified and say so.

## Writes to runners' calendars and deploys

- Nothing is pushed to Intervals.icu / Garmin, and nothing is deployed (Render, Supabase functions, SQL), without the owner's explicit approval for that step.
- The repository is public. No runner names, Intervals ids, keys, emails or health data go in commits, docs or CI logs. CI output names runners only as `#N`.
- Never delete a workout from a calendar unless the owner asked for it.
