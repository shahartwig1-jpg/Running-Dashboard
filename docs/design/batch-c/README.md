# Batch C: screens

Branch `claude/workout-builder-a0`. All screenshots use the fake-data fixture (`tools/ui-fixture.js`); no real runners.

- **Before:** `docs/design/batch-b/after/` (36 shots, Batch B app shell)
- **After:** `docs/design/batch-c/after/` (40 shots: coach and runner, desktop 1280 and phone 390)
- **Accessibility:** `docs/design/batch-c/a11y.json`: axe (WCAG 2.1 A/AA) on 14 screens, light and dark: 0 issues

## What changed

| Screen | Change |
|---|---|
| This week | Two columns: Weekly kilometers on the left. On the right: Today's plan (one runner when filtered or signed in as a runner, else everyone with a plan today), Next race (date box, "All races"), Group highlight. On phones the right column comes first. |
| Runs | Compact rows: avatar, title and record badge, "name · date", 2-line note, one line of numbers, kudos and comments. Photo or route map as a small thumbnail on the right, only when there is one. |
| My plan (new, runners) | The runner's week from `plan_history`, read-only, with week navigation and today highlighted. No database change: signed-in users can already read `plan_history`. |
| Me (new, phone tab) | Avatar and role, then My profile, My plan, Notifications, Theme, and Sign out. |
| Plans (coach) | Cards have a colored left edge (gray = plan text, red = structured workout with a watch icon) in place of the uppercase "PLAN ENTRY" / "STRUCTURED WORKOUT" labels. Screen readers still hear the kind. |

Wording: the app says structured workouts are "sent to Intervals.icu, which passes them on to Garmin Connect", never that they reached the watch.

## Checks

- `node --test`: 88/88
- `tools/workout-builder-ui-check.js`: errors none
- `tools/ui-shots.js`: 40 screenshots, 0 failed
- `tools/ui-a11y.js`: 0 issues
