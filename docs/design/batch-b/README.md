# Batch B: the app shell (branch only)

Spec: `docs/design/SPEC.md` §7 steps 3–6 and decisions §8. Fake data only (`tools/ui-fixture.js`).

- **Before:** `docs/design/batch-a/` (the app after Batch A).
- **After:** `after/` (36 screens: coach, runner and signed-out, at 1280 and 390 px).
- **Accessibility:** `a11y.json` (axe, WCAG 2.1 A/AA, 12 screens in light and dark): **0 failing rules**.

## What changed

**Header**
- "RunDash" with "Angels running group" as a subtitle.
- An account menu replaces the row of header buttons. It shows:
  - who is signed in (name, or email when the login isn't linked to a runner), and coach or runner;
  - My profile, Dark/Light theme, Turn on notifications, Sign out.
- Removed: the team photo hero, the "Real data · Supabase" badge, the "N runners · N runs" line and the developer footer.

**Navigation**
- **Desktop:** tabs in the header.
- **Phone:** a bottom tab bar.
- Tabs:
  - This week · Runs · Races for everyone;
  - Plans for coaches;
  - Me on the phone for runners linked to a login. On desktop, Me is "My profile" in the account menu.
- The long page is split into those views, each with a title.
- **URLs:** `?view=runs`, `?view=races`. A reload keeps the view.

**Sub-pages**
- The run detail, runner profile and Plans open as full pages under the header, not side sheets.
- The bottom tab bar stays visible.
- Each sub-page has "← back" top-left, labelled with where it goes ("← Runs", "← This week", "← Dana K." from a profile).
- The browser's and phone's back gesture does the same, including from a run opened from a profile.
- Leaving a Plans edit with unsaved text still asks first, through a tab or the back gesture.

**Coach's plan for this day**
- The run detail shows the runner's plan line for that day, when there is one.
- It reads `plan_history`, which runners can already read. No database change.

**Profiles from This week**
- Runner names in "Weekly kilometers" are buttons that open the profile. The feed is on its own tab now, so this is the way in from This week.

**Icons**
- Every emoji in the interface is now a Lucide icon:
  - card titles, sport tags, photo buttons, comments, kudos, records and medals (now numbered gold/silver/bronze badges), map, sticker copy, send, edit and carets.
- The share sticker's artwork is unchanged.
- `star` and `ellipsis` were added to `ui-icons.js`.

## Not done here (on purpose)
- **Notification bell with a dot:** there is no notifications inbox to open yet. Push notifications are on/off in the account menu, so a bell would promise something that doesn't exist.
- **"My plan" tab for runners:** that is Batch C step 8. An empty tab now would look unfinished.
- **Group name:** fixed text for now; per-coach later (decision 1).

## Checks run
- `node --test`: 88/88.
- `tools/workout-builder-ui-check.js`: errors none. Its one `false` (no "Edit" after an unconfirmed send) is the intended behaviour; Batch B doesn't touch the builder.
- `tools/ui-shots.js`: 36 shots, 0 failed.
- `tools/ui-a11y.js`: 0 issues.
- Browser walk-through:
  - Runs tab → run → "← Runs" and the browser back both return to Runs;
  - a second back returns to This week;
  - Plans and Me tabs are highlighted while open;
  - only the account menu items that apply are shown.
