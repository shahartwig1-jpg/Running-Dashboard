# RunDash design spec (draft for approval)

Status: **proposal, nothing built yet**. Every screenshot uses fake runners and fake runs.
- Current app: `docs/design/audit/`.
- Mockups: `docs/design/mockups/index.html?screen=home|runs|activity|profile|races|plans|states|login&role=runner|coach`, with screenshots in `docs/design/mockups/shots/`.

The narrow Plans fixes (P1–P5, commit b8b6ae4 on `claude/workout-builder-a0`) are on hold and fold into this plan.

## 1. Principles

1. **One app, one shell.** Every screen sits in the same frame: header, section tabs, page title. Nothing looks bolted on.
2. **Navigation people already know.**
   - Desktop: top tabs.
   - Phone: a bottom tab bar.
   - Back is always top-left, as an arrow plus where it goes ("← Runs").
   - Close (✕) is only for true pop-ups that cover part of the page, such as the "+ Add" menu.
3. **Icons mean something, and they come from one set.** Lucide line icons only, no emoji in the interface. Every icon sits next to a text label; a bare icon gets a screen-reader label and a tooltip.
4. **Numbers first, calm chrome.** Runner data is the content. The hero image, debug badges and developer notes get out of the way.
5. **Readable for everyone.**
   - WCAG AA contrast.
   - 44 px touch targets.
   - Blue focus ring.
   - Hebrew text shown right to left where it appears.
6. **Same words, same formats everywhere.**
   - Dates: "Sat, Dec 19".
   - Times: 24-hour ("06:45").
   - Pace: "4:37 /km".
   - Status words: "Draft", "Sent", "Check send".
7. **Honest states.** Every list has an empty state, a loading state and an error state with a way forward.
   - Never claim a workout is on the watch. The furthest the app can tell is "Sent to Intervals.icu" and Garmin Connect.

## 2. Tooling added (branch only)

| Tool | What | Why this one |
|---|---|---|
| `ui-icons.js` + `tools/ui-icons-build.js` | Lucide icons (ISC license), only the ~45 the app uses, inlined as SVG strings by a small build script | The app has no build step and is one HTML file. A 9 KB generated file needs no bundler and no CDN, and works offline in the PWA. Lucide is consistent, open and has the icons we need (calendar, footprints, watch, heart-pulse…). |
| Design tokens (section 3) | CSS custom properties | The app already uses CSS variables for light and dark themes. Tokens extend that with no framework. |
| `tools/ui-fixture.js` | Fake runners, runs, plans, races, laps | The repo is public, so screenshots must never show real people. It answers every Supabase call the page makes, with no network. |
| `tools/ui-shots.js` | Playwright screenshots of every screen, coach and runner, at 1280 px and 390 px | Playwright is already used for the builder checks and installed here. |
| `tools/ui-a11y.js` | axe-core (WCAG 2.1 A/AA) on the main screens, light and dark | axe runs inside Playwright in seconds with no Chrome-only setup. Lighthouse needs a separate Chrome run and mostly repeats axe for accessibility. |
| `package.json` | Dev tools only (`npm run ui:icons / ui:shots / ui:a11y`) | The app still deploys as static files with no build. CI tests are unchanged. |

## 3. Tokens

**Color.** Light theme; dark gets matching values when built.

| Token | Value | Use |
|---|---|---|
| `--page` | #f7f7f5 | Page background |
| `--surface` / `--surface-2` | #ffffff / #f1f0ec | Cards / subtle fills, chart tracks |
| `--line` | #e4e2dc | Borders, dividers |
| `--text` / `--text-2` | #121211 / #4a4945 | Body / secondary |
| `--muted` | **#6b6964** (5.1:1) | Hints, labels. Today's #898781 is about 3.4:1 and fails AA on ~130 elements per screen. |
| `--accent` | #e34948 | Brand red: charts, today, highlights. Not used for white text. |
| `--accent-strong` | **#c8302f** (5.4:1 with white) | Filled buttons. Today's white-on-#e34948 is 3.9:1 and fails AA. |
| `--focus` | #2f6fdb | Focus ring. Red read as an error. |
| `--good` / `--warn` (+ `-soft`) | #166c30 / #8a5300 (both ≥ 4.5:1 on their soft fills) | Status pills, alerts |

**Type.** 12 / 14 / 16 / 18 / 22 / 28 px, plus 34 px for big numbers, all with tabular figures. Font: Inter, as today.
- Page title: 28 px (22 px on phone).
- Card title: 18 px.
- Body: 16 px.
- Meta: 14 px.
- Labels: 12 px uppercase.

**Spacing and shape.**
- Spacing: 4 / 8 / 12 / 16 / 24 / 32.
- Radius: 8 px controls, 12 px cards, pill 999.
- Touch target: 44 px minimum.
- Shadow: one soft card shadow.

## 4. Components

All of these are in the mockups; `?screen=states` shows the states.
- **App header.**
  - Logo, the product name, and the group name underneath.
  - Desktop: section tabs in the middle; notifications and the account avatar on the right. The avatar opens a menu with My profile, Theme, Notifications and Sign out, replacing today's chips over the hero image.
  - Phone: logo, name and bell only.
- **Section tabs.**
  - Desktop: top tabs with an icon and a label; the current one filled.
  - Phone: a bottom bar with This week (house), Runs (activity), Races (flag), Plans or My plan (calendar) and Me (user).
- **Back button.** Arrow plus a label naming the destination, first item top-left, on every sub-page.
- **Page head.** Title on the left, context controls on the right (runner, week arrows, primary action).
- **Buttons.**
  - Primary: filled `--accent-strong`, one per screen.
  - Secondary: outlined.
  - Ghost.
  - Icon button: 44 px with a label for screen readers.
- **Card** with a title row (icon, title, optional meta or link).
- **Status pill:** Sent (green), Draft (grey), Check send (amber), New record (red with a medal icon).
- **Runner chip:** avatar plus name, 40 px tall, horizontal scroll.
- **Stat tile:** small label, big number, unit.
- **Lists:** a feed row (avatar, title, who and when, key numbers, chevron) and a table for laps.
- **Empty, loading, error and warning states.**
  - Empty: icon, one line of explanation, one action.
  - Loading: skeleton lines.
  - Error: what happened, plus Try again.

## 5. Navigation map

```
Sign in ── (Create account · Forgot password)
App shell
├─ This week   (group km, today's plan, next race, highlight)
│   └─ Runner profile          ← This week
├─ Runs        (feed, filter by runner)
│   └─ Run detail              ← Runs        (stats, coach's plan for that day, laps, charts, note, share)
├─ Races       (list, I'm in; coach: Add race)
├─ Plans  [coach]  week grid · runner picker · + Add · Edit week · Shared plan entry
│   ├─ Day / Plan entry / Edit week / Shared   ← Plans
│   └─ Workout builder → Review → Result       ← Plans
├─ My plan [runner]  the runner's week: plan text + structured workouts (read-only)
└─ Me          my profile, body & fitness, notifications, theme, sign out
```

The run detail and profiles become full pages with a back button instead of side sheets with "Close ✕". On desktop they keep a centered 860 px column.

## 6. Audit: what's wrong today

From the screenshots in `docs/design/audit/` and the axe report `a11y.json`. Global issues come first.

| # | Where | Finding |
|---|---|---|
| G1 | All screens | **Contrast fails AA.** axe flags 130–154 elements per screen, light theme: muted text, small meta, and white text on the red buttons (Log in, Add). Dark theme: the Add button and the active tab. |
| G2 | Brand | **Three names and two looks.** Login is "RunDash" on dark navy with blue. The header says "🏃 Running Group Dashboard" on a red/grey hero. The share sticker says "מלאכיות" (Angels), and a card title says "per Angel". |
| G3 | Main page | **Developer text shown to users:** the "Real data · Supabase" badge, and the footer about `data.json` / `fetch-data.js`. |
| G4 | All screens | **Emoji used as icons** (🏃 📝 📷 ✏️ 📋 🏁 🎉 🔔 🌙), mixed with the new line icons. |
| G5 | Navigation | **Mixed patterns.** Main is one long page with jump pills. Profile and run detail are side sheets with "Close ✕" top-right. Plans is a full page with back top-left. Phone has no persistent navigation. |
| G6 | Touch | **Targets below 44 px:** jump pills (~28 px), Close ✕ (~30 px), hero chips (~26 px), like and comment (~32 px), week arrows in places. |
| G7 | Dates | **12-hour times** ("4:45 AM") for an Israeli group. Formats are mixed ("Fri, Jan 8", "Dec 19, 4:45 AM"; the builder had 12/16/2026). |
| G8 | Hebrew | **No `dir="auto"` anywhere.** Hebrew plan text, notes and names can show with punctuation on the wrong side. |
| G9 | Theme | The dark login page doesn't match the light app. Dark mode exists for the app but not for login. |
| S1 | Main, phone | **Feed is very tall:** about 270 px per run with huge numbers, so 20 runs make a page over 5,000 px tall. |
| S2 | Main, desktop | **The hero image takes ~360 px** before any data. |
| S3 | Runner view | **Runners can't see their plan in the app.** The plan lives only in the coach's Plans pages. |
| S4 | Profile | The Steps chart shows dashes when there is no data instead of an empty state. One chart toggle's accessible name doesn't match its visible text (axe). |
| S5 | Run detail | No link between the run and that day's plan. "Share sticker" sits above the data. |
| S6 | Plans / builder | Covered by P1–P5 (on hold). The remaining look issue: uppercase PLAN ENTRY and STRUCTURED WORKOUT labels on every card. The mockup uses a left color edge and a watch icon instead. |

## 7. Changes, in priority order

Each step goes on a branch with before/after screenshots and the axe report, and waits for Shahar's yes before merging.

1. **Tokens and contrast.** New muted and button colors, blue focus ring, dark-theme pass. Fixes G1.
   - Lowest risk, largest accessibility gain.
2. **App shell.**
   - Header with logo, name and group, plus the avatar menu replacing the hero chips. The hero shrinks to a slim band or is removed (S2).
   - Desktop tabs and the phone bottom bar (G5).
   - The developer text is removed (G3).
3. **Icons.** Lucide everywhere; no emoji in the interface (G4). The share sticker can keep its artwork.
4. **Sub-pages.** Run detail and profiles become pages with a back button (G5).
   - The run detail shows "Coach's plan for this day" above the laps (S5).
5. **Formats and Hebrew.** One date and time helper (24-hour), and `dir="auto"` on all user text (G7, G8).
6. **Runs feed.** Compact rows (S1) with a runner filter.
7. **My plan for runners** (S3). Read-only week view using the same cards as the coach's Plans.
   - Needs no database change: runners can already read their own plan rows. To be confirmed when built.
8. **Plans.** Fold P1–P5 into the new shell; replace the uppercase labels with a color edge and icon (S6).
9. **States pass.** Empty, loading and error states on every list (S4).
10. **Login.** Same brand and light theme as the app (G2, G9).

## 8. Decisions for Shahar

1. **Product name:** "RunDash", with the group name ("Angels running group") as a subtitle? For selling to coaches, the group name becomes a per-coach setting.
2. **Phone navigation:** bottom tab bar (recommended), or keep one long page with jump pills?
3. **Hero photo:** remove it, or keep it as a slim band?
4. **Runner "My plan" tab:** yes or no?
5. **Time format:** 24-hour (recommended)?
