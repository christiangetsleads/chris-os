# CHRIS·OS — Routine AI Implementation Plan

> **Purpose of this document.** A complete, build-ready plan to transform CHRIS·OS from a
> three-module deck (Routine / Planner / Playbook) into a **single, AI-powered daily-routine
> operating system**. This is the spec to hand to the implementing model (Fable 5). It is
> grounded in (a) the current codebase, (b) a competitive teardown of ~15 routine/planner apps,
> (c) research on how production AI schedulers actually work, and (d) behavioral-science research
> on habit coaching.

---

## 0. Vision & scope

**One sentence:** CHRIS·OS becomes a routine-only app where you build your day once, run it live
wake-to-sleep, and reshape it in plain English — with an AI that rearranges your routine around
whatever the day throws at you, fills empty blocks with concrete actions, and gives you a weekly
"what to work on" review.

**The three AI capabilities to deliver:**
1. **Rearrange** — "I want to get X, Y, Z done today" or "I have a dentist appointment at 2pm for
   an hour" → the AI rearranges the existing routine to fit, preserving as much as possible.
2. **Fill a block** — tap an empty/vague block → AI proposes concrete, right-sized, energy-matched
   actions.
3. **Weekly review** — a once-a-week coach that surfaces 1–3 things to change or work on, each
   applicable in one tap.

**Explicitly out of scope / removed:** the **Playbook** module and the **Planner** module. The app
is solely about routine.

**The strategic wedge (why this can win):** every heavyweight competitor (Motion, Reclaim, Sunsama)
is desktop-first with a weak or *push-less* mobile experience — Reclaim is literally a home-screen
PWA with **no mobile push notifications**. CHRIS·OS is already a real installable PWA. Nailing a
mobile-first current-block screen + reliable tiered notifications + AI rearrange attacks their
shared weakness directly.

---

## 1. Current state (what exists today)

- **Static PWA**, no build step: hand-written HTML/CSS/vanilla JS. Hosted on GitHub Pages
  (`chris-os.com`) + Firebase Hosting. Repo: `github.com/christiangetsleads/chris-os`.
- **Firebase is live** (`cloud.js`): Google Auth + Firestore per-user sync at
  `users/{uid}/state/{docId}`. **Client SDK only — there are NO Cloud Functions / server backend.**
- **`/` (`index.html`)** — the "Operator Deck" landing page with three module cards: Routine,
  Planner, Playbook. Login-gate only, no data.
- **`/routine/index.html`** — the routine app (single 614-line file). This is what we keep and grow.
- **`/planner/`, `/playbook/`** — to be removed.
- **PWA infra:** `manifest.json`, `sw.js` (service worker, cache-versioned), icons, `.nojekyll`,
  `CNAME`, `firebase.json`.

### Current routine data model (keep and extend)

```js
// State (persisted to localStorage KEY "routine-creator-v2" and to Firestore docId "routine")
state = { view: "Mon", days: { Mon:[block], Tue:[...], ... Sun:[...] } }

// Block
{ id, start:"HH:MM", dur:<minutes>, pillar, title, action, trigger, open }

// Pillars (fixed set today)
PILLARS = { work, faith, family, fitness, growth, rest }  // each: {label, color, cls}
```

### Cloud contract (keep — every page defines this before `cloud.js` runs)

```js
window.CGL_APP = { docId, bootLocal, hydrate, getState, setStatus }
// cloud.js exposes window.CGLCloud.cloudSave(state) which the app calls from doSave()
```

---

## 2. Technical architecture for AI

### 2.1 The core constraint

The app is a **static site with no server**. To call an LLM you cannot safely embed a secret API
key in shipped JS. There are two viable wiring options:

| Option | How it works | Pros | Cons |
|---|---|---|---|
| **A. Bring-your-own-key (BYO-key)** *(recommended for v1)* | User pastes their Anthropic API key once; stored in `localStorage`; browser calls `api.anthropic.com` directly with header `anthropic-dangerous-direct-browser-access: true`. | Zero new infra, ships today, single-user personal app. | Key lives in the browser; only acceptable because this is a personal app used by one trusted operator. |
| **B. Serverless proxy** *(recommended upgrade)* | A ~30-line **Cloudflare Worker** (free tier) or **Firebase Cloud Function** (needs Blaze/billing) holds the key and forwards requests. Browser calls the proxy, never Anthropic directly. | Key never leaves the server; can add rate limiting. | One more deploy target; Firebase Functions requires enabling billing. |

**DECISION (final): Option B — Cloudflare Worker proxy.** Build a Cloudflare Worker (free tier, no
billing, ~30 lines, deploy with `wrangler`) that holds the Anthropic key as a Worker **secret** and
proxies `POST /v1/messages`, injecting `x-api-key` + `anthropic-version`. The browser calls the
Worker URL, **never `api.anthropic.com` directly** — so no key ships in client JS and the
`anthropic-dangerous-direct-browser-access` header is unnecessary. In `ai.js`, the endpoint is a
single constant `AI_ENDPOINT` = the Worker URL. Add a small **"AI Settings"** panel for model
selection (no key entry needed on the client, since the key lives in the Worker).

Worker sketch:
```js
export default {
  async fetch(req, env) {
    if (req.method !== "POST") return new Response("POST only", { status: 405 });
    // (optional) gate with a shared secret header so only your app can call it
    const body = await req.text();
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,      // Worker secret
        "anthropic-version": "2023-06-01",
      },
      body,
    });
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json",
      "access-control-allow-origin": "https://chris-os.com" } });
  }
}
```
Add CORS preflight (`OPTIONS`) handling and lock `access-control-allow-origin` to `chris-os.com`.

### 2.2 Model choice

- **Rearrange + Weekly review:** `claude-opus-4-8` (default). Best reasoning for scheduling and
  coaching judgment. `claude-sonnet-5` is a cheaper near-equal fallback if cost matters.
- **Fill a block (lightweight, frequent):** `claude-haiku-4-5` is plenty and much cheaper.
- Make the model a per-feature constant so it's easy to tune.

### 2.3 Structured outputs — the reliability lever

All three AI features must return **strictly-schema'd JSON**, never free text. Use Claude's
**strict tool use** (a tool with `input_schema` + `strict: true`) or `output_config.format` with a
`json_schema`. This gives ~100% schema compliance and eliminates the malformed-JSON failure mode, so
the app only has to defend against *scheduling* errors, not *parsing* errors.

Request essentials (browser, Option A):
```
POST https://api.anthropic.com/v1/messages
headers:
  x-api-key: <user key>
  anthropic-version: 2023-06-01
  anthropic-dangerous-direct-browser-access: true
  content-type: application/json
body: { model, max_tokens, tools:[{name, input_schema, strict:true}], tool_choice:{type:"tool",name}, messages:[...] }
```

### 2.4 New code module

Add **`/ai.js`** (a plain ES module, same pattern as `cloud.js`) that owns:
- `aiConfig` (key, model, endpoint) with localStorage persistence.
- `callClaude(schemaName, systemPrompt, userPayload)` → returns validated JSON (throws on error).
- The three feature functions: `rearrangeDay()`, `fillBlock()`, `weeklyReview()`.
- The **deterministic validator + repairer** (see §4) — pure JS, no network.

Keep all prompt strings and JSON schemas in `ai.js` as constants so they're easy to iterate.

---

## 3. Data model evolution

Extend the block and pillar models to give the AI (and the rules engine) enough to reason with.
**Backward-compatible:** new fields are optional with sensible defaults so existing saved routines
still load.

### 3.1 Block (extended)

```js
{
  id, start, dur, pillar, title, action, trigger, open,   // existing
  type:      "deep"|"shallow"|"admin"|"recovery"|"social"|"meal"|"sleep"|"personal", // default derived from pillar
  fixed:     false,        // true = anchor (wake, sleep, appointments) — AI never moves it
  priority:  1|2|3|4,      // 1 = highest (P1..P4, Reclaim-style); default 3
  minMinutes: <int>,       // floor when the AI shortens a block; default = min(dur, 15)
  emoji:     "🏋️",        // per-block visual identity; optional
}
```

### 3.2 Completion history (new)

Track per-block/day completion so the rules engine and coach can learn. Store compactly in state:

```js
state.history = {
  // "YYYY-MM-DD": { blockId: "done"|"skipped"|"partial", ... }
}
```
Derive per-pillar weekly minutes, streaks, and completion rate from this. Keep it bounded (e.g.
last 8 weeks) to stay small in Firestore.

### 3.3 Pillar config (new)

```js
state.pillars = {
  faith:   { label:"Faith",   color, weight:3, preferredWindow:"06:00-08:00", weeklyTargetH:3 },
  family:  { ... weight:5, preferredWindow:"17:30-21:00", weeklyTargetH:15 },
  fitness: { ... weight:4, preferredWindow:"06:00-09:00", weeklyTargetH:4 },
  work:    { ... weight:5, preferredWindow:"09:00-17:00", weeklyTargetH:40 },
  growth:  { ... weight:3, preferredWindow:"20:00-22:00", weeklyTargetH:5 },
  rest:    { ... weight:2, preferredWindow:"any",         weeklyTargetH:0 },
}
```
Ships with the current 6 pillars as defaults; user-editable in settings.

### 3.4 Undo snapshots (new)

Before any AI-applied change, snapshot the affected day: `state.snapshot = { day, blocks:[...] }`.
A single **Undo** restores it. This is the trust mechanism that makes "Apply" safe.

---

## 4. Feature A — AI Rearrange (the killer feature)

**The one rule that governs the whole feature: the LLM proposes, deterministic code disposes.**
The LLM handles language + preferences (what should move, where it wants to go, what to shorten, the
plain-English explanation). Plain JavaScript owns the invariants (no overlaps, anchors untouched,
within day bounds). **Never trust the LLM to keep the timeline valid** — the research is explicit
that it can't reliably, and that iterative "you have an overlap, fix it" re-prompting does not
converge. The fix is deterministic validate-and-repair.

### 4.1 Pipeline

```
NL request ("dentist at 2pm for an hour" / "I need to finish the client build and hit the gym today")
  → assemble payload: current day's blocks + pillar config + day bounds + buffer policy + request
  → LLM (strict JSON schema): returns a CHANGE PLAN (ops list) + proposed final_schedule + summary
  → VALIDATOR (pure JS): overlaps? anchor moved? out of bounds? pillar fully dropped? buffers kept?
  → REPAIRER (pure JS): cascade-shift displaced blocks forward to nearest valid slot; honor minMinutes
       └ if still unresolvable: send violations back to LLM ONCE for a re-plan; then fall back to
         "best fit + here's what I had to sacrifice"
  → DIFF: compute exactly what changed vs the original day
  → PREVIEW UI: before → after, per-change accept/reject, one-line reasons, Apply / Undo
```

### 4.2 LLM input contract

```json
{
  "date": "2026-07-03",
  "day_bounds": { "start": "06:00", "end": "22:30" },
  "buffer_minutes": 15,
  "pillars": { "fitness": { "weight": 4, "preferred_window": "06:00-09:00" }, "...": {} },
  "blocks": [
    { "id":"b1","title":"Morning prayer","pillar":"faith","start":"06:30","end":"07:00",
      "fixed":true,"priority":1,"min_minutes":30 },
    { "id":"b3","title":"Deep work","pillar":"work","start":"13:30","end":"15:30",
      "fixed":false,"priority":1,"min_minutes":60 }
  ],
  "request": "I have a dentist appointment at 2pm for an hour"
}
```

### 4.3 LLM output contract (strict schema)

```json
{
  "new_appointments": [
    { "id":"new1","title":"Dentist","pillar":"rest","start":"14:00","end":"15:00","fixed":true }
  ],
  "changes": [
    { "op":"move","id":"b3","from_start":"13:30","from_end":"15:30",
      "to_start":"15:30","to_end":"17:30",
      "reason":"Deep work overlapped the dentist; moved it to the next open work window." },
    { "op":"shorten","id":"b5","to_start":"20:00","to_end":"20:30",
      "reason":"Trimmed Growth 30 min so Family dinner stays fixed." }
  ],
  "final_schedule": [ /* full ordered block list after changes */ ],
  "unplaceable": [],
  "summary": "Added the 2pm dentist. Moved deep work later and trimmed growth; faith, fitness, and family are untouched."
}
```

**Prompt/schema rules to state explicitly and re-verify in code:**
- Every `fixed:true` block (incl. the new appointment) must appear **unchanged** in `final_schedule`.
- `final_schedule` must be time-sorted and non-overlapping (code re-verifies; the LLM's claim is not trusted).
- Prefer `move` / `shorten` over `drop`; anything that can't fit goes in `unplaceable` **with a reason** — never silently delete.
- Respect `min_minutes` when shortening. Each change carries a human-readable `reason`.
- Minimize disruption: change only what the request forces. Objective = fewest blocks moved, fewest minutes shifted.

### 4.4 Deterministic validator + repairer (pure JS — the safety net)

- **Validator** checks: no overlaps; every `fixed` block unchanged; all blocks within `day_bounds`;
  buffers respected around new appointments; no core pillar dropped to zero if it could be shortened.
- **Repairer (cascade-forward):** detect the first overlap → shift that block + all later blocks
  forward to the nearest valid slot → repeat until valid. Deterministic, guaranteed to converge
  (this is the proven primitive from the itinerary-repair research). Prefer forward-shift (past time
  is gone). Shorten low-priority blocks before dropping; drop lowest-priority last.
- **Ambiguity/time resolution:** parse "2pm", "for an hour", "today/tomorrow" against the user's
  actual date + timezone. If ambiguous, ask a one-line clarifying question before applying.

### 4.5 UX (trust-building)

- **Command box**, not a chat thread (schedules are small). One input: "What do you want to change?"
  Optional mic (Web Speech API) for dictation.
- **Preview, don't auto-apply.** Show a **before → after diff** with only deltas highlighted
  ("Deep Work 2:00–3:00 → 3:30–4:30", "Fitness shortened 60→45", "Dentist added 2:00–3:00").
- **One-line reason per change**, tied to pillars ("Moved your run so Family dinner stays put").
- **Per-change accept/reject** (reject one without losing the rest) + **Apply all**.
- **One-tap Undo** after applying (restores the snapshot).
- **Honest tradeoffs:** if something was shortened/dropped, say so up front, don't hide it.
- **Sparkle badge** (Amie-style) on AI-placed/AI-moved blocks so it's always clear what the AI did.

---

## 5. Feature B — Fill a block with concrete actions

**Trigger:** user taps an empty or vague block (e.g. a "Growth" block), or the weekly review flags a
block with no concrete `action`.

**LLM input:** pillar name + the user's definition of it, block duration, time-of-day energy level
(peak/trough), adjacent blocks (for anchoring), the user's stated goals, and past accepted actions
for that pillar.

**Output contract — each suggested action must be:**
1. **Concrete & verb-first** — "Draft the outline for course module 1", not "work on growth".
2. **Right-sized** — fill ~80% of the block, leave buffer; a 90-min block = 1 deep task + short review, not 6 tasks.
3. **Energy-matched** — deep/creative work only if the block sits in a peak; troughs get lighter/admin/review actions.
4. **Anchored** — phrased as an implementation intention ("At 9:00 in your office, start with…").
5. **2-minute on-ramp** — the first action is a trivially easy starter to beat activation energy.

**Example output (90-min morning Growth block):**
```
Warm-up (2 min): Open your course doc, reread last session's final paragraph.
Deep task (70 min): Draft Module 3's script — aim for one complete section.
Wrap (10 min): Note where to pick up next time, then close the doc.
[ Add these ] [ Shuffle ] [ Make it lighter ]
```

**UX:** editable, tappable **chips/tokens** — accept, reject, or tweak without retyping. One-tap
"Add all", per-item accept/edit/dismiss, plus "Make it lighter"/"Shuffle" (which also teach the
model preferences). One-line "why" per suggestion. The user is always the decision-maker; the AI is
the accelerator.

---

## 6. Feature C — Weekly review / what to work on

A once-a-week coach (opt-in cadence, on a day/time the operator chooses). Structured as a **ritual**,
not a stream of pings.

### 6.1 The rules engine (pure JS — runs before any LLM call)

Compute these over the actual schedule + completion history. Each has a **trigger** and a **fix**.
Assume per block: `pillar`, `type`, `start`, `dur`, and per-pillar weekly minutes + completion rate.

**Structural / balance rules**
1. **Pillar under-allocation** — a core pillar < its target floor (e.g. Fitness < 3h/wk or < 60% of target).
2. **Pillar over-domination** — one pillar > ~50–60% of non-sleep time while another core pillar ≈ 0.
3. **Zero-recovery day** — a day has 0 recovery/buffer blocks but ≥2 deep/high-intensity blocks.
4. **No buffer between blocks** — two blocks back-to-back with 0 transition, esp. meeting→deep.
5. **Deep block too long** — a single deep block > 120 min with no embedded break.
6. **Too many deep blocks** — > 2 deep-work blocks in one day.
7. **Deep-work-after-meal** — a deep block starts within 60–90 min after a large meal block.
8. **Peak-energy misuse** — morning peak filled with admin/email while deep work sits in the afternoon trough.
9. **No morning keystone/anchor** — day starts reactive; no morning keystone (movement, planning, defined first anchor).
10. **No wind-down/shutdown** — day ends on a work block with no wind-down.
11. **Fragmentation** — a pillar's weekly time scattered into many <25-min slivers.
12. **Over-commitment** — total scheduled > ~85–90% of waking hours (no slack).
13. **Unprotected planning ritual** — no daily planning block and/or no weekly review block.
14. **Sleep/wake inconsistency** — wake or sleep varies > ~60 min across the week.
15. **Habit with no anchor** — a recurring habit isn't adjacent to a stable existing routine.

**Behavior-completion rules (learned from history)**
16. **Chronically skipped block** (skipped ≥3× in a row / <50% completion) → offer to **shrink it
    (2-min version)**, move it to a higher-energy slot, or drop it — don't just re-add it.
17. **Wrong-time habit** (completes more often at a different time) → suggest moving the block there.
18. **Consistent overrun** (routinely runs long) → suggest lengthening it or adding a buffer after.
19. **Streak worth protecting** (strong streak) → reinforce/celebrate; don't touch it.
20. **Empty/vague block** (pillar but no concrete actions) → trigger **Feature B**.

**Suggestion budget (the single most important anti-nag rule):** surface **at most 1–3** suggestions
per review, ideally **one keystone** change. More than 3 = firehose = ignored.

### 6.2 Review flow (borrow Sunsama's ritual shape)

1. **Reflect on last week** — completion per pillar, streaks, wins. **Lead with a win**
   ("Fitness hit 4/4 — you're becoming someone who trains consistently").
2. Run the rules engine → collect fired rules.
3. **Rank & filter to 1–3** (keystone first); suppress anything the user recently dismissed.
4. Feed the fired rules + context to the LLM only to **phrase** the suggestions warmly and generate
   the concrete apply-able change (the LLM writes the copy + the schedule edit; the rules engine
   decides *what* to raise).
5. Present each as a **one-tap-applicable proposal** with rationale + a flexible window:
   **Apply / Adjust window / Not now**. "Apply" writes real blocks (with proper buffers), so advice
   becomes calendar reality in one tap.

**Example review card:**
```
This week's one thing: protect recovery.
You had 3 deep-work blocks Tue–Thu with no breaks — focus fades after ~90 min.
Want me to add a 20-min recovery block after each?
[ Apply ]  [ Adjust window ]  [ Not now ]
(Also: Fitness got 2h vs your 4h goal — tackle that next week?)
```

### 6.3 Coach tone rules (bake into the system prompt)

- **Cadence:** one daily ritual (plan/fill) + one weekly review. No unsolicited streams.
- **Support existing commitments** ("your Fitness goal"), don't invent new demands.
- **1–3 suggestions max**, one keystone preferred.
- **Specific, not generic** — name the exact block, day, and number.
- **Identity-based, positive framing** — "You're becoming someone who…", never guilt or anxiety copy.
- **Lead with a win**, then one improvement. **Show the reasoning** in one line.
- **Offer, never command** — "Want me to…?" with Apply / Adjust / Not now; "Not now" is remembered.
- **One-tap apply** turns advice into scheduled blocks instantly.
- When a block is chronically skipped, **shrink or move it before re-pushing**.

---

## 7. UI/UX overhaul (routine-only)

Rebuild the routine app around the highest-impact patterns from the teardown. Preserve the CHRIS·OS
HUD aesthetic (Chakra Petch / Space Mono, gold/cyan, grid/scanline background) already in the files.

### 7.1 Screen structure

- **Landing (`/`)** — **DECISION (final): keep a routine-only hero deck.** Rebuild `index.html` as a
  single routine-focused hero screen in the CHRIS·OS HUD style (drop the Planner + Playbook cards and
  the 3-module grid). One clear "Enter Routine" / "Launch" action into `/routine/`, plus the live
  clock/status HUD. Do **not** redirect.
- **Routine app** becomes multi-view (tabs or bottom nav, thumb-reachable):
  - **NOW** *(default landing)* — the current-block hero screen.
  - **DAY** — the editable vertical timeline.
  - **WEEK** — pillar balance + weekly review entry point.
  - **AI** — the command box for rearrange (also reachable via a floating action button on DAY).

### 7.2 Tier-1 patterns (build first)

1. **Vertical day-timeline with duration-proportional blocks** — block height = duration × px/min;
   free time shows as visible gaps. (The current app is a fixed-height card list — change to
   proportional.) *Trivial in CSS.*
2. **Current-block hero (NOW screen)** — one task + live countdown + inline subtask ticking.
   Make it the default view. *This is the single highest-value "what do I do right now" pattern.*
3. **Live "you'll finish at 8:42"** — auto-computed from summed durations from now. *~5 lines, high delight.*
4. **Non-punitive model** — nothing turns red, nothing "fails". Incomplete blocks fade/carry over.
   *The #1 retention driver in this category. It's a design stance — free.*
5. **One-tap pillar/routine templates** — never a blank day. (Current app already has WEEKDAY/WEEKEND
   seeds — extend to per-pillar templates.)
6. **Reliable tiered notifications** — "morning plan" / "start now" / "wind down", never silent-only.
   *This is Reclaim's exact gap — own it.* Service Worker + Notifications API.
7. **Emoji/icon + color as block identity**, with satisfying auto-strikethrough on complete.

### 7.3 Tier-2 patterns

8. **Bookended daily ritual** — morning plan/reflect → evening shutdown, where shutdown seeds
   tomorrow (continuous loop). A 3–4 step guided modal, one-tap-per-step.
9. **Pillar = a movable container** grouping several rituals (Akiflow "Time Slots" / Reclaim "Habits").
10. **Declarative habit recipe** — name + rough window + duration + frequency → greedy gap-filler
    places it into open slots (pure JS, no ML).
11. **Workload-vs-day bar** — total planned time vs chosen bedtime = instant over-commitment signal.
    (The app already computes per-pillar totals — extend to this bar.)
12. **Gentle timer controls** — "+5 min", drag-to-complete-early, one soft end-chime (no harsh alarm).
13. **One tunable headline number + forgiving streak** — 0–100 from completion; streak = consecutive
    days with ≥1 completed block (rewards showing up, not perfection).

### 7.4 Tier-3 differentiators (optional / later)

14. **Energy-curve backdrop** behind the timeline with named tappable day-phases (Peak / Afternoon
    Dip / Wind-Down). Start with a static self-reported chronotype curve (no wearable needed) — and
    make it **change the plan** (which pillar goes where), not just decorate.
15. **Voice on both ends** — mic quick-add (dictate your day) + optional TTS step coaching
    (hands-free). Web Speech API, progressive enhancement (iOS Safari `SpeechRecognition` is spotty).

### 7.5 Anti-patterns to avoid (from competitor complaints)

- Drag must **rewrite the block's time** (the current app's press-and-hold *swaps* two blocks — keep
  that, but also add true drag-to-reschedule).
- Notifications must be **reliable and audible-optional**, never silent-only.
- Stay **restrained** — no pop-up-heavy overwhelm. For a lightweight app, restraint is the feature.

---

## 8. Build sequencing (phases)

Each phase is independently shippable. Recommended order:

- **Phase 0 — Strip.** Delete `/planner/` and `/playbook/`. Redirect `/` → `/routine/` (or rebuild
  landing as routine-only). Remove Planner/Playbook cards, update `sw.js` cache list + bump cache
  version, update `manifest.json` if needed.
- **Phase 1 — UI foundation.** Proportional timeline; NOW current-block hero + countdown; finish-time
  readout; non-punitive completion + emoji identity + auto-strikethrough; multi-view nav. Extend the
  data model (§3) with backward-compatible defaults.
- **Phase 2 — AI plumbing.** Deploy the **Cloudflare Worker proxy** (key as Worker secret, CORS
  locked to `chris-os.com`). `ai.js` module pointing at the Worker via `AI_ENDPOINT`; AI Settings
  panel (model selection only); `callClaude()` with strict-schema tool use.
- **Phase 3 — Feature A (Rearrange).** Payload builder, schema, validator + cascade-forward repairer,
  diff/preview UI, per-change accept, Undo snapshots, sparkle badges. **This is the flagship — get it right.**
- **Phase 4 — Feature B (Fill a block).** Chip UI, schema, energy-matching, 2-min on-ramp.
- **Phase 5 — Feature C (Weekly review).** Rules engine (pure JS), completion-history tracking,
  ritual flow, LLM phrasing pass, one-tap apply, coach-tone system prompt.
- **Phase 6 — Delight & retention.** Tiered notifications (SW), workload bar, headline number +
  streak, daily ritual loop, gentle timer controls.
- **Phase 7 — Differentiators (optional).** Energy curve backdrop; voice in/out; proxy migration
  (Option B) if desired.

---

## 9. Concrete file-level change list (for the implementing model)

- **Delete:** `planner/`, `playbook/`.
- **`index.html`:** remove Planner/Playbook `<a class="mod">` cards; either make it routine-only or
  add a redirect to `/routine/`. Update footer/telemetry copy if it references the removed modules.
- **`routine/index.html`:** the main build target — new views (NOW/DAY/WEEK/AI), proportional
  timeline CSS, extended block/pillar model, settings panel, AI feature UI (command box, diff/preview,
  fill-chips, review cards). Keep the existing `CGL_APP` cloud contract and `bootLocal/hydrate/getState`
  wiring intact.
- **New `ai.js`** (ES module, loaded like `cloud.js`): config, `callClaude`, `rearrangeDay`,
  `fillBlock`, `weeklyReview`, validator + repairer, all prompts + schemas.
- **`sw.js`:** update precache list (drop planner/playbook, add `ai.js`), bump cache version, add
  notification-scheduling logic (Phase 6).
- **`cloud.js`:** unchanged in contract; the extended `state` (history, pillars, snapshot) rides
  through the existing `cloudSave(state)` path automatically. Verify Firestore doc size stays small
  (bound `history` to ~8 weeks).
- **`manifest.json`:** update name/description if desired (routine-focused).

---

## 10. Operator decisions — RESOLVED

All four build-shaping decisions are locked:

1. **AI wiring:** ✅ **Cloudflare Worker proxy** (key held as a Worker secret; browser calls the
   Worker, never Anthropic directly). See §2.1.
2. **Landing page:** ✅ **Keep a routine-only hero deck** — rebuild `index.html` as a single
   routine-focused hero (no redirect). See §7.1.
3. **Model spend:** ✅ **Opus 4.8 for Rearrange + Weekly Review, Haiku 4.5 for Fill-a-block.** See §2.2.
4. **Energy curve (Tier 3):** ✅ **Deferred** to a later phase (Phase 7). Ship core AI + UI first.
```
