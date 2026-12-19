# Batch A: foundations (branch only)

Before: `docs/design/audit/` and `audit/a11y.json`. After: this folder and `a11y.json`. All screenshots use fake data (`tools/ui-fixture.js`).

| Check | Before | After |
|---|---|---|
| axe, WCAG 2.1 A/AA, 7 screens × light and dark | 11 failing rules, 983 serious elements | **0** |
| Unit tests | 85/85 | 85/85 |
| Builder browser check (1280/375/320 px) | pass | pass |

**Changes**
- **Tokens:**
  - Muted text #898781 → #6b6964 (5.1:1).
  - New `--accent-strong` #c8302f for every red fill with white text (buttons, Today chip, active tab): 5.4:1. The brand red stays for charts and highlights.
  - Red step chip: darker red in light mode, lighter red in dark mode.
- **Focus:** one blue focus ring (`--focus`) across the app, keyboard only. Invalid builder fields keep a red ring.
- **Past days in Plans** are no longer faded, because fading dropped their text below AA. Now only the day name is muted.
- **Chart bars** in the profile: the accessible name now includes the visible label.
- **24-hour time** everywhere: run start, comments, group sessions, highlights, last sync.
- **Hebrew and English text:** names, run titles, notes, comments, plan text and every text field take the direction of their first letter (`unicode-bidi: plaintext`).
- **Icons:** the app loads `ui-icons.js` (Lucide). The hand-drawn icon set from P1–P5 is replaced by Lucide icons of the same meaning.
