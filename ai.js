/* =====================================================================
   CHRIS·OS — AI module (Feature A: rearrange · B: fill block · C: review)
   ---------------------------------------------------------------------
   Architecture rule: THE LLM PROPOSES, DETERMINISTIC CODE DISPOSES.
   Claude handles language + preferences; this module owns the invariants:
   no overlaps, anchors never move, cascade-forward repair, honest diffs.

   Network: all calls go to a Cloudflare Worker proxy (AI Settings →
   endpoint). The Anthropic key lives in the Worker, never in this browser.
   ===================================================================== */

/* ---------------- config ---------------- */
const CFG_KEY = "cgl-ai-config";
let cfg = { endpoint: "https://chris-os-ai.chris-os.workers.dev", modelMain: "claude-sonnet-5", modelLite: "claude-haiku-4-5" };
try { const raw = localStorage.getItem(CFG_KEY); if (raw) cfg = { ...cfg, ...JSON.parse(raw) }; } catch (e) {}

function getConfig() { return { ...cfg }; }
function setConfig(next) {
  cfg = { ...cfg, ...next };
  try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
}

/* ---------------- time helpers (self-contained) ---------------- */
const toMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const toHM = (t) => { t = ((Math.round(t) % 1440) + 1440) % 1440; return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0"); };
const fmt12 = (hhmm) => { let [h, m] = hhmm.split(":").map(Number); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12; return h + ":" + String(m).padStart(2, "0") + " " + ap; };

/* =====================================================================
   callClaude — strict-schema tool use through the Worker proxy
   ===================================================================== */
async function callClaude({ model, system, user, toolName, schema, maxTokens = 4096 }) {
  if (!cfg.endpoint) throw new Error("No AI endpoint set. Open the AI tab → AI settings and paste your Worker URL (see worker/README.md in the repo).");
  let r;
  try {
    r = await fetch(cfg.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: user }],
        tools: [{ name: toolName, description: "Submit the structured result.", strict: true, input_schema: schema }],
        tool_choice: { type: "tool", name: toolName },
      }),
    });
  } catch (e) {
    throw new Error("Could not reach the AI endpoint. Check the Worker URL and your connection.");
  }
  const body = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = body && body.error && body.error.message ? body.error.message : "HTTP " + r.status;
    throw new Error("AI request failed: " + msg);
  }
  const block = body && Array.isArray(body.content) && body.content.find((b) => b.type === "tool_use");
  if (!block || !block.input) throw new Error("AI returned no structured result. Try again.");
  return sanitize(block.input);
}

/** Strip stray XML-ish tags the model occasionally leaks into strings. */
function sanitize(v) {
  if (typeof v === "string") return v.replace(/<\/?[a-z_][a-z0-9_-]*>/gi, "").trim();
  if (Array.isArray(v)) return v.map(sanitize);
  if (v && typeof v === "object") { for (const k of Object.keys(v)) v[k] = sanitize(v[k]); return v; }
  return v;
}

/* =====================================================================
   DETERMINISTIC CORE — validate, repair, diff, apply
   ===================================================================== */

/** Sort a copy by start time. */
const bySort = (blocks) => [...blocks].sort((a, b) => toMin(a.start) - toMin(b.start));

/**
 * The waking window — sleep brackets every day, so scheduling only ever
 * happens between wake and lights-out. The app syncs this from its sleep
 * setting before each AI call; defaults keep legacy behavior sane.
 */
let DAY_WIN = { start: 6 * 60 + 30, end: 22 * 60 + 30 };
function setDayWindow(w) {
  if (w && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    DAY_WIN = { start: Math.max(0, w.start), end: Math.min(24 * 60, w.end) };
}

/**
 * Cascade-forward repair (the proven primitive):
 * anchors (fixed:true) never move; flexible blocks are pushed forward to the
 * nearest valid slot, shortened toward minMinutes when squeezed against an
 * anchor, and dropped to `unplaceable` only as a last resort.
 * Deterministic and guaranteed to converge.
 */
function repairSchedule(blocks) {
  const DAY_END = DAY_WIN.end;
  const fixed = bySort(blocks.filter((b) => b.fixed));
  const flex = bySort(blocks.filter((b) => !b.fixed));
  const unplaceable = [];
  let modified = 0;

  // Fixed blocks are inviolable. If the LLM produced overlapping anchors,
  // keep the earlier one and demote later overlappers to flexible.
  let prevEnd = -1;
  const anchors = [];
  for (const f of fixed) {
    const s = toMin(f.start);
    if (s < prevEnd) { f.fixed = false; flex.push(f); modified++; continue; }
    anchors.push(f); prevEnd = s + f.dur;
  }
  flex.sort((a, b) => toMin(a.start) - toMin(b.start));

  const placed = [...anchors];
  const overlapsAnchor = (s, d) => anchors.find((a) => s < toMin(a.start) + a.dur && s + d > toMin(a.start));

  for (const b of flex) {
    let s = Math.max(DAY_WIN.start, toMin(b.start)); // never before wake
    let d = b.dur;
    const minD = Math.min(d, Math.max(5, b.minMinutes || 15));
    // push past any already-placed block it overlaps (anchors + earlier flex)
    let guard = 0;
    let done = false;
    while (guard++ < 200) {
      const hit = placed.find((p) => s < toMin(p.start) + p.dur && s + d > toMin(p.start));
      if (!hit) break;
      const hitStart = toMin(hit.start), hitEnd = hitStart + hit.dur;
      // can we shorten to fit before the hit?
      const gap = hitStart - s;
      if (gap >= minD && s >= 0) { d = gap; modified++; break; }
      // otherwise jump past it
      s = hitEnd; modified++;
      if (s + minD > DAY_END) {
        // try to shrink into whatever remains of the day
        if (DAY_END - s >= minD) { d = DAY_END - s; }
        else { unplaceable.push({ title: b.title || "Untitled", reason: "no room left in the day" }); done = true; }
        break;
      }
    }
    if (done) { modified++; continue; }
    if (s !== toMin(b.start) || d !== b.dur) modified++;
    b.start = toHM(s); b.dur = Math.max(minD, Math.min(d, DAY_END - s));
    placed.push(b);
    placed.sort((a, x) => toMin(a.start) - toMin(x.start));
  }
  return { blocks: bySort(placed), unplaceable, modified };
}

/** True if any two blocks overlap. */
function hasOverlap(blocks) {
  const s = bySort(blocks);
  for (let i = 1; i < s.length; i++) {
    if (toMin(s[i].start) < toMin(s[i - 1].start) + s[i - 1].dur) return true;
  }
  return false;
}

/**
 * Diff original vs final block lists into human-reviewable ops.
 * add / move / shorten / drop — each op fully describes one mutation.
 */
function diffSchedules(original, final, reasons = {}) {
  const ops = [];
  const origById = Object.fromEntries(original.map((b) => [b.id, b]));
  const finalById = Object.fromEntries(final.map((b) => [b.id, b]));
  for (const f of final) {
    const o = origById[f.id];
    if (!o) {
      ops.push({ op: "add", id: f.id, title: f.title, pillar: f.pillar, start: f.start, dur: f.dur, fixed: !!f.fixed, action: f.action || "", reason: reasons[f.id] || reasons[f.title] || "" });
      continue;
    }
    const moved = o.start !== f.start;
    const resized = o.dur !== f.dur;
    if (resized) ops.push({ op: "shorten", id: f.id, title: f.title, from_dur: o.dur, to_dur: f.dur, from_start: o.start, to_start: f.start, reason: reasons[f.id] || "" });
    else if (moved) ops.push({ op: "move", id: f.id, title: f.title, from_start: o.start, to_start: f.start, reason: reasons[f.id] || "" });
  }
  for (const o of original) {
    if (!finalById[o.id]) ops.push({ op: "drop", id: o.id, title: o.title, reason: reasons[o.id] || "" });
  }
  return ops;
}

/**
 * Apply a set of ops to a block list, then validate + repair.
 * This is the ONLY code path that mutates a day from AI output.
 */
function applyOps(blocks, ops, makeId) {
  let out = JSON.parse(JSON.stringify(blocks));
  for (const o of ops) {
    if (o.op === "add") {
      out.push({
        id: makeId ? makeId() : "ai" + Math.random().toString(36).slice(2, 8),
        start: o.start, dur: o.dur, pillar: o.pillar || "rest",
        title: o.title || "New block", action: o.action || "", trigger: "",
        type: o.type || "personal", fixed: !!o.fixed, priority: o.priority || 2,
        minMinutes: Math.min(o.dur, 15), emoji: o.emoji || "", ai: true,
      });
    } else if (o.op === "move") {
      const b = out.find((x) => x.id === o.id);
      if (b && !b.fixed) { b.start = o.to_start; b.ai = true; }
    } else if (o.op === "shorten") {
      const b = out.find((x) => x.id === o.id);
      if (b && !b.fixed) {
        b.dur = Math.max(Math.max(5, b.minMinutes || 15), o.to_dur);
        if (o.to_start) b.start = o.to_start;
        b.ai = true;
      }
    } else if (o.op === "drop") {
      const b = out.find((x) => x.id === o.id);
      if (b && !b.fixed) out = out.filter((x) => x.id !== o.id);
    }
  }
  const rep = repairSchedule(out);
  return { blocks: rep.blocks, repaired: rep.modified > 0 ? rep.modified : 0, unplaceable: rep.unplaceable };
}

/* =====================================================================
   FEATURE A — rearrangeDay
   ===================================================================== */
/* schema is built per-call so custom pillars are valid enum values */
const rearrangeSchema = (pillarKeys) => ({
  type: "object",
  additionalProperties: false,
  required: ["new_appointments", "changes", "unplaceable", "summary"],
  properties: {
    new_appointments: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["title", "pillar", "start", "dur", "fixed", "action"],
        properties: {
          title: { type: "string" },
          pillar: { type: "string", enum: pillarKeys.length ? pillarKeys : ["rest"] },
          start: { type: "string", description: "HH:MM 24h" },
          dur: { type: "integer", description: "minutes" },
          fixed: { type: "boolean" },
          action: { type: "string", description: "what happens in this block; empty string if unknown" },
        },
      },
    },
    changes: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["op", "id", "to_start", "to_dur", "reason"],
        properties: {
          op: { type: "string", enum: ["move", "shorten", "drop"] },
          id: { type: "string" },
          to_start: { type: "string", description: "HH:MM 24h for move/shorten; empty string for drop" },
          to_dur: { type: "integer", description: "minutes for shorten; 0 otherwise" },
          reason: { type: "string", description: "one human line, tied to pillars" },
        },
      },
    },
    unplaceable: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["title", "reason"],
        properties: { title: { type: "string" }, reason: { type: "string" } },
      },
    },
    summary: { type: "string", description: "2-3 plain sentences: what was added/moved, what stayed untouched, any tradeoff" },
  },
});

const REARRANGE_SYSTEM = `You are the scheduling engine inside CHRIS·OS, a personal daily-routine app organized around life pillars (faith, family, fitness, work, growth, rest).

You receive today's schedule as JSON blocks plus a plain-English request. Return a CHANGE PLAN via the tool — never prose.

Hard rules:
- Blocks with "fixed": true are ANCHORS. Never move, shorten, or drop them. New external appointments (dentist, meetings) are fixed:true.
- Change ONLY what the request forces. The objective is a valid day that looks as much like the original as possible: fewest blocks moved, fewest minutes shifted.
- Prefer move over shorten, shorten over drop. Never shorten below a block's min_minutes. Never silently delete — anything that can't fit goes in "unplaceable" with a reason.
- Add a 15-minute buffer before and after new external appointments (leave gaps; do not create buffer blocks).
- Prefer shifting blocks LATER the same day (past time is gone). Respect each pillar's preferred window when choosing a new slot.
- Respect what's already done: don't move blocks that end before "now".
- The user is only awake between waking_window.wake and waking_window.sleep. Never place or move a block outside that window — sleep is planned time and non-negotiable.
- Resolve times like "2pm" or "in an hour" against the provided date and current time.
- Each change carries a one-line reason a human will read, tied to pillars ("Moved your run so family dinner stays put").
- If recent_journal entries are provided (the user's per-block efficiency ratings and notes), let them inform WHERE things land: avoid re-placing work into slots the user consistently rates poorly, and respect what the notes say worked.
- If the request is truly ambiguous (e.g. no date for an appointment), assume today and note the assumption in the summary.`;

async function rearrangeDay({ dateISO, dayName, nowHM, blocks, pillars, request, journal }) {
  const payload = {
    date: dateISO, day: dayName, now: nowHM,
    pillars: Object.fromEntries(Object.entries(pillars).map(([k, p]) => [k, { label: p.label, weight: p.weight, preferred_window: p.window }])),
    blocks: bySort(blocks).map((b) => ({
      id: b.id, title: b.title || "Untitled", pillar: b.pillar,
      start: b.start, end: toHM(toMin(b.start) + b.dur), dur: b.dur,
      fixed: !!b.fixed, priority: b.priority || 3, min_minutes: b.minMinutes || 15, type: b.type || "shallow",
    })),
    waking_window: { wake: toHM(DAY_WIN.start), sleep: toHM(DAY_WIN.end) },
    recent_journal: (journal || []).slice(0, 24),
    request,
  };
  const out = await callClaude({
    model: cfg.modelMain,
    system: REARRANGE_SYSTEM,
    user: JSON.stringify(payload),
    toolName: "submit_change_plan",
    schema: rearrangeSchema(Object.keys(pillars || {})),
    maxTokens: 4096,
  });
  return simulateRearrange(out, blocks);
}

/* ---- LLM proposed; now code disposes. Simulate → repair → diff.
   Shared by rearrangeDay and planDay's rearrange mode. ---- */
function simulateRearrange(out, blocks) {
  const reasons = {};
  const sim = JSON.parse(JSON.stringify(blocks));
  // new appointments
  const adds = [];
  for (const a of out.new_appointments || []) {
    const nb = {
      id: "new_" + Math.random().toString(36).slice(2, 8),
      start: a.start, dur: Math.max(5, a.dur), pillar: a.pillar || "rest",
      title: a.title, action: a.action || "", trigger: "",
      type: "personal", fixed: a.fixed !== false, priority: 1, minMinutes: Math.min(a.dur, 15), emoji: "", ai: true,
    };
    sim.push(nb); adds.push(nb);
    reasons[nb.id] = "Requested — added as a locked anchor.";
    reasons[nb.title] = reasons[nb.id];
  }
  // changes (ignore any attempt to touch anchors)
  for (const c of out.changes || []) {
    const b = sim.find((x) => x.id === c.id);
    if (!b || b.fixed) continue;
    if (c.op === "drop") { sim.splice(sim.indexOf(b), 1); reasons[c.id] = c.reason || ""; continue; }
    if (c.op === "move" && c.to_start) { b.start = c.to_start; }
    if (c.op === "shorten") {
      if (c.to_dur) b.dur = Math.max(Math.max(5, b.minMinutes || 15), c.to_dur);
      if (c.to_start) b.start = c.to_start;
    }
    b.ai = true;
    reasons[c.id] = c.reason || "";
  }
  // deterministic safety net
  const rep = repairSchedule(sim);
  const ops = diffSchedules(blocks, rep.blocks, reasons);
  const unplaceable = [...(out.unplaceable || []), ...rep.unplaceable];
  if (!ops.length && !unplaceable.length) {
    throw new Error("The AI didn't find anything to change for that request. Try being more specific.");
  }
  return { ops, unplaceable, summary: out.summary || "Here's the reshaped day." };
}

/* =====================================================================
   FEATURE A2 — planDay: one smart entry point.
   The model classifies the request as "rearrange" (adjust an existing
   day) or "compose" (design a whole day around an intent) and names the
   target weekday. Compose returns full flexible blocks; anchors on the
   target day are preserved by code, and everything still runs through
   repairSchedule. LLM proposes, code disposes — same as ever.
   ===================================================================== */
const WEEK_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const planSchema = (pillarKeys) => {
  const pills = pillarKeys.length ? pillarKeys : ["rest"];
  const base = rearrangeSchema(pillarKeys);
  return {
    type: "object",
    additionalProperties: false,
    required: ["mode", "target_day", "new_appointments", "changes", "unplaceable", "day_blocks", "summary"],
    properties: {
      mode: { type: "string", enum: ["rearrange", "compose"], description: "rearrange = adjust the existing day; compose = design the day from the request" },
      target_day: { type: "string", enum: [...WEEK_DAYS, ""], description: "weekday the request names; empty string if none named" },
      new_appointments: base.properties.new_appointments,
      changes: base.properties.changes,
      unplaceable: base.properties.unplaceable,
      day_blocks: {
        type: "array",
        description: "compose mode only: the full set of FLEXIBLE blocks for the day (never include the locked anchors); empty array in rearrange mode",
        items: {
          type: "object", additionalProperties: false,
          required: ["title", "pillar", "start", "dur", "action", "type", "priority"],
          properties: {
            title: { type: "string" },
            pillar: { type: "string", enum: pills },
            start: { type: "string", description: "HH:MM 24h" },
            dur: { type: "integer", description: "minutes" },
            action: { type: "string", description: "verb-first: exactly what happens in this block" },
            type: { type: "string", enum: ["deep", "shallow", "admin", "recovery", "social", "meal", "personal"] },
            priority: { type: "integer", description: "1 critical … 4 low" },
          },
        },
      },
      summary: { type: "string", description: "2-3 plain sentences describing the plan's shape and any tradeoff" },
    },
  };
};

const PLAN_SYSTEM = `You are the scheduling engine inside CHRIS·OS, a personal daily-routine app organized around life pillars. You receive the user's full week as JSON (blocks per weekday), today's date and time, the day they are currently viewing, their pillars (weekly-hour goals + preferred windows), recent journal entries (their own 1-10 efficiency ratings and notes per block), and a plain-English request. Answer only via the tool.

FIRST classify the request into a mode:
- "compose" — the user wants a day DESIGNED, THEMED, or RESTRUCTURED around an intent ("make Sunday a rest and learning day", "plan Wednesday for a content push", "build me a productive Monday"). Return the day's flexible blocks in day_blocks; leave new_appointments/changes empty.
- "rearrange" — the user wants an EXISTING day adjusted ("dentist at 2pm", "move my workout later", "clear my afternoon"). Return new_appointments/changes exactly as a change plan; leave day_blocks empty.

Set target_day to the weekday the request names ("Sunday" → "Sun", "Wednesday" → "Wed"). Empty string if no day is named — the app falls back to the day the user is viewing.

COMPOSE rules:
- Blocks with "fixed": true on the target day are ANCHORS. They stay exactly where they are — do NOT include them in day_blocks, and leave their time windows empty so nothing collides with them.
- Design a realistic day that fills the user's waking_window (wake → sleep, provided in the payload) in the spirit of the request. Never schedule outside that window — sleep brackets the day and is non-negotiable. Concrete titles, a verb-first action for every block, right-sized durations (deep focus 60–150m, meals 30–45m, breaks 10–20m, learning 45–90m). No overlaps.
- Respect each pillar's preferred_window. Lean toward pillars that are under-fed against their weekly_goal_h. Keep the day human: include meals, at least one recovery break, and a wind-down before bed.
- If the request blends intents ("rest + learning + prep for the week"), balance them across the day instead of filling it with one pillar.
- Use recent_journal to place demanding blocks where the user historically performs well and to avoid patterns they rated poorly.

REARRANGE rules:
- Blocks with "fixed": true are ANCHORS. Never move, shorten, or drop them. New external appointments (dentist, meetings) are fixed:true.
- Change ONLY what the request forces: fewest blocks moved, fewest minutes shifted. Prefer move over shorten, shorten over drop. Never shorten below min_minutes. Anything that can't fit goes in "unplaceable" with a reason.
- Add a 15-minute buffer before and after new external appointments (leave gaps; do not create buffer blocks).
- Prefer shifting blocks LATER the same day. Don't move blocks that already ended before "now" when the target day is today.
- Resolve times like "2pm" against the provided date and current time. Each change carries a one-line human reason tied to pillars.

summary: 2-3 plain sentences a human will read — what the day looks like now and any tradeoff.`;

async function planDay({ dateISO, viewDay, todayName, nowHM, daysCtx, pillars, request, journal }) {
  const compactBlocks = (list) => bySort(list || []).map((b) => ({
    id: b.id, title: b.title || "Untitled", pillar: b.pillar,
    start: b.start, end: toHM(toMin(b.start) + b.dur), dur: b.dur,
    fixed: !!b.fixed, priority: b.priority || 3, min_minutes: b.minMinutes || 15, type: b.type || "shallow",
  }));
  const payload = {
    date: dateISO, today: todayName, viewing_day: viewDay, now: nowHM,
    pillars: Object.fromEntries(Object.entries(pillars || {}).map(([k, p]) => [k, { label: p.label, weight: p.weight, preferred_window: p.window, weekly_goal_h: p.targetH || 0 }])),
    week: Object.fromEntries(WEEK_DAYS.map((d) => [d, compactBlocks((daysCtx || {})[d])])),
    waking_window: { wake: toHM(DAY_WIN.start), sleep: toHM(DAY_WIN.end) },
    recent_journal: (journal || []).slice(0, 24),
    request,
  };
  const out = await callClaude({
    model: cfg.modelMain,
    system: PLAN_SYSTEM,
    user: JSON.stringify(payload),
    toolName: "submit_day_plan",
    schema: planSchema(Object.keys(pillars || {})),
    maxTokens: 6000,
  });

  const day = WEEK_DAYS.includes(out.target_day) ? out.target_day : viewDay;
  const blocks = (daysCtx || {})[day] || [];

  if (out.mode === "compose") {
    const flexIn = out.day_blocks || [];
    if (!flexIn.length) throw new Error("The AI didn't produce any blocks for that day. Try describing the day you want in a bit more detail.");
    // anchors survive verbatim; the model only designs the flexible blocks
    const anchors = blocks.filter((b) => b.fixed).map((b) => JSON.parse(JSON.stringify(b)));
    const makeId = () => "ai" + Math.random().toString(36).slice(2, 8);
    const flex = flexIn.map((db) => ({
      id: makeId(),
      start: db.start, dur: Math.max(5, db.dur),
      pillar: pillars && pillars[db.pillar] ? db.pillar : "rest",
      title: db.title || "Block", action: db.action || "", trigger: "",
      type: db.type || "personal", fixed: false,
      priority: db.priority >= 1 && db.priority <= 4 ? db.priority : 3,
      minMinutes: Math.min(Math.max(5, db.dur), 15), ai: true,
    }));
    const rep = repairSchedule([...anchors, ...flex]);
    return {
      mode: "compose", day, blocks: rep.blocks,
      unplaceable: [...(out.unplaceable || []), ...rep.unplaceable],
      summary: out.summary || ("Here's your new " + day + "."),
    };
  }

  const res = simulateRearrange(out, blocks); // throws if nothing to change
  return { mode: "rearrange", day, ...res };
}

/* =====================================================================
   FEATURE B — fillBlock
   ===================================================================== */
const FILL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["actions"],
  properties: {
    actions: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["label", "minutes", "text"],
        properties: {
          label: { type: "string", description: "Warm-up | Deep task | Wrap | etc." },
          minutes: { type: "integer" },
          text: { type: "string", description: "one concrete, verb-first action" },
        },
      },
    },
  },
};

const FILL_SYSTEM = `You suggest concrete actions for one block in a personal daily routine. Return 2-4 actions via the tool.

Rules:
- Verb-first and concrete ("Draft the outline for module 1"), never vague ("work on growth").
- The FIRST action is a 2-minute on-ramp: trivially easy, beats activation energy.
- Right-size: total minutes ≈ 80% of the block (leave buffer). A 90-min block = warm-up + ONE deep task + short wrap, not six tasks.
- Energy-match: morning blocks (before 12:00) get deep/creative work; blocks in the 13:00–15:00 post-lunch dip get lighter/admin/review work.
- Phrase like implementation intentions where natural ("At the desk, open ... and ...").`;

async function fillBlock({ pillar, pillarLabel, title, durationMin, start, before, after, type }) {
  const out = await callClaude({
    model: cfg.modelLite,
    system: FILL_SYSTEM,
    user: JSON.stringify({
      pillar: pillarLabel || pillar, block_title: title || "(untitled)", minutes: durationMin,
      starts_at: start, block_type: type, previous_block: before, next_block: after,
    }),
    toolName: "submit_actions",
    schema: FILL_SCHEMA,
    maxTokens: 1024,
  });
  const actions = (out.actions || []).slice(0, 4);
  if (!actions.length) throw new Error("No suggestions came back. Try again.");
  return { actions };
}

/* =====================================================================
   FEATURE C — rules engine + weeklyReview
   ===================================================================== */
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const JS_DAY = { 0: "Sun", 1: "Mon", 2: "Tue", 3: "Wed", 4: "Thu", 5: "Fri", 6: "Sat" };

/** Pure-JS rules engine. Each finding: {rule, severity(1=worst), title, body, ops?} */
function runRules({ days, history, pillars, journal }) {
  const findings = [];
  const deepOf = (list) => list.filter((b) => b.type === "deep");
  const titleOf = (id) => { for (const d of DAYS) { const b = (days[d] || []).find((x) => x.id === id); if (b) return b.title || "Untitled"; } return null; };

  // R30 journal pattern: a block the user keeps rating as low-efficiency
  if (journal && typeof journal === "object") {
    const stats = {}; // blockId -> {n, sum}
    Object.values(journal).forEach((ents) => Object.entries(ents || {}).forEach(([id, e]) => {
      if (!e || !e.rating) return;
      stats[id] = stats[id] || { n: 0, sum: 0 };
      stats[id].n++; stats[id].sum += e.rating;
    }));
    Object.entries(stats)
      .filter(([, s]) => s.n >= 2 && s.sum / s.n <= 4)
      .sort((a, b) => a[1].sum / a[1].n - b[1].sum / b[1].n)
      .slice(0, 1)
      .forEach(([id, s]) => {
        const t = titleOf(id); if (!t) return;
        findings.push({
          rule: "low-efficiency", severity: 1,
          title: `"${t}" keeps rating low in your notes`,
          body: `You've rated "${t}" ${(s.sum / s.n).toFixed(1)}/10 across ${s.n} journal entries. The slot, the scope, or the energy isn't working — shrink it, move it, or change what happens inside it.`,
        });
      });
  }

  // weekly pillar minutes
  const weekMin = {};
  Object.keys(pillars).forEach((k) => (weekMin[k] = 0));
  DAYS.forEach((d) => (days[d] || []).forEach((b) => (weekMin[b.pillar] = (weekMin[b.pillar] || 0) + b.dur)));

  // R1 pillar under-allocation
  for (const [k, p] of Object.entries(pillars)) {
    if (p.targetH > 0 && weekMin[k] / 60 < p.targetH * 0.6) {
      findings.push({
        rule: "under-allocation", severity: 2,
        title: `${p.label} is under-fed`,
        body: `${p.label} gets ${(weekMin[k] / 60).toFixed(1)}h this week against a ${p.targetH}h target. Small, anchored blocks beat one heroic session.`,
      });
    }
  }

  DAYS.forEach((d) => {
    const list = [...(days[d] || [])].sort((a, b) => toMin(a.start) - toMin(b.start));
    if (!list.length) return;
    const deep = deepOf(list);

    // R3 zero-recovery day
    if (deep.length >= 2 && !list.some((b) => b.type === "recovery")) {
      const ops = deep.slice(0, 2).map((b) => ({
        op: "add", day: d, title: "Recovery break", pillar: "rest", type: "recovery",
        start: toHM(toMin(b.start) + b.dur), dur: 15, fixed: false,
        action: "Stand, water, no screens. Reset the focus.",
      }));
      findings.push({
        rule: "zero-recovery", severity: 1,
        title: `${d} has deep work but zero recovery`,
        body: `${d} runs ${deep.length} deep blocks with no recovery between them — focus fades after ~90 minutes. Add a 15-minute reset after each deep block?`,
        ops,
      });
    }

    // R5 deep block too long
    deep.filter((b) => b.dur > 120).forEach((b) => {
      findings.push({
        rule: "deep-too-long", severity: 2,
        title: `"${b.title}" (${d}) runs ${Math.round(b.dur / 60 * 10) / 10}h straight`,
        body: `Single focus blocks past ~2h under-deliver. Splitting it around a 15-minute break protects the second half.`,
      });
    });

    // R6 too many deep blocks
    if (deep.length > 2) {
      findings.push({
        rule: "too-many-deep", severity: 2,
        title: `${d} schedules ${deep.length} deep blocks`,
        body: `One or two quality deep bouts a day is what's sustainable. Consider demoting the least critical one to shallow work.`,
      });
    }

    // R10 ends on work
    const last = list[list.length - 1];
    if (last && (last.pillar === "work" || last.type === "deep")) {
      findings.push({
        rule: "no-winddown", severity: 1,
        title: `${d} ends cold on "${last.title}"`,
        body: `The day ends on a work block with no wind-down. A 30-minute shutdown (plan tomorrow, off screens) contains the open loops.`,
        ops: [{
          op: "add", day: d, title: "Wind down", pillar: "rest", type: "recovery",
          start: toHM(toMin(last.start) + last.dur), dur: 30, fixed: false,
          action: "Shutdown ritual: note tomorrow's top 3, then off screens.",
        }],
      });
    }

    // R12 unplanned time — the app's thesis is a purpose for every waking hour
    const total = list.reduce((a, b) => a + b.dur, 0);
    const wakingMin = DAY_WIN.end - DAY_WIN.start;
    if (wakingMin - total > 120) {
      findings.push({
        rule: "unplanned-time", severity: 2,
        title: `${d} leaves ${((wakingMin - total) / 60).toFixed(1)}h without a purpose`,
        body: `Only ${(total / 60).toFixed(1)}h of the ${(wakingMin / 60).toFixed(1)}h waking window is designed. Unplanned time becomes whatever you feel like doing — decide it in advance instead.`,
      });
    }

    // R20 empty/vague blocks
    list.filter((b) => b.dur >= 45 && !(b.action || "").trim()).slice(0, 1).forEach((b) => {
      findings.push({
        rule: "vague-block", severity: 3,
        title: `"${b.title || "Untitled"}" (${d}) has no set action`,
        body: `A ${Math.round(b.dur)}-minute block with nothing decided in advance becomes scroll time. Open it and tap "Fill with AI".`,
      });
    });
  });

  // R16 chronically skipped (per weekday block ids across history)
  const trackedDates = Object.keys(history || {});
  if (trackedDates.length >= 3) {
    const stats = {}; // id -> {sched, done, title, day}
    trackedDates.forEach((dateKey) => {
      const wd = JS_DAY[new Date(dateKey + "T12:00").getDay()];
      (days[wd] || []).forEach((b) => {
        stats[b.id] = stats[b.id] || { sched: 0, done: 0, title: b.title, day: wd };
        stats[b.id].sched++;
        if (history[dateKey] && history[dateKey][b.id] === "done") stats[b.id].done++;
      });
    });
    Object.values(stats).filter((s) => s.sched >= 3 && s.done / s.sched < 0.4).slice(0, 1).forEach((s) => {
      findings.push({
        rule: "chronically-skipped", severity: 1,
        title: `"${s.title}" keeps getting skipped`,
        body: `Completed ${s.done} of the last ${s.sched} times it was scheduled. Don't re-push it as-is — shrink it to a 2-minute starter version, or move it to a slot where you actually have energy.`,
      });
    });
  }

  findings.sort((a, b) => a.severity - b.severity);
  return findings.slice(0, 3); // suggestion budget: 1–3, keystone first
}

/** Best completed pillar this week → a "win" line. */
function computeWin({ days, history }) {
  const dates = Object.keys(history || {});
  if (!dates.length) return null;
  let total = 0, done = 0;
  dates.slice(-7).forEach((k) => {
    const wd = JS_DAY[new Date(k + "T12:00").getDay()];
    (days[wd] || []).forEach((b) => { total++; if (history[k][b.id] === "done") done++; });
  });
  if (!total) return null;
  const pct = Math.round((done / total) * 100);
  if (pct >= 60) return `You completed ${pct}% of your scheduled blocks this week — you're becoming someone who runs the day instead of chasing it.`;
  if (done > 0) return `${done} blocks landed this week. Every one is a vote for the person you're building.`;
  return null;
}

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["win", "picks"],
  properties: {
    win: { type: "string", description: "one warm identity-framed sentence celebrating the week's best pattern; empty string if nothing to celebrate" },
    picks: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["index", "title", "body"],
        properties: {
          index: { type: "integer", description: "index into the provided findings array" },
          title: { type: "string", description: "short, specific card title" },
          body: { type: "string", description: "2-3 sentences: the specific numbers, the why in one line, then the offer phrased as 'Want me to…?'" },
        },
      },
    },
  },
};

const REVIEW_SYSTEM = `You are the weekly coach inside a personal routine app. You are given machine-computed findings about the user's actual week (they are already correct — do not invent new ones, do not drop the numbers).

You may also receive recent_journal — the user's own per-block efficiency ratings (1-10) and notes — and adherence — their actual completion counts per block over the last month. Use them only to sharpen the wording of a finding (quote what the user themselves observed, cite their real completion numbers plainly); never invent findings from them.

Rephrase up to 3 findings as coach cards via the tool. Voice rules:
- Lead with specifics: name the exact day, block, and numbers from the finding.
- Identity-based, positive framing ("you're becoming someone who…"). Never guilt, never anxiety copy.
- Offer, never command — end the body with a "Want me to…?" style offer when the finding has an applyable fix.
- One line of reasoning max per card. Keep each body under 60 words.`;

/** Compact journal digest for LLM payloads: [{date, block, rating, note}] */
function journalDigest(days, journal, maxEntries = 24) {
  if (!journal || typeof journal !== "object") return [];
  const titleOf = (id) => { for (const d of DAYS) { const b = (days[d] || []).find((x) => x.id === id); if (b) return b.title || "Untitled"; } return "(removed block)"; };
  const out = [];
  Object.keys(journal).sort().reverse().slice(0, 14).forEach((dk) => {
    Object.entries(journal[dk] || {}).forEach(([bid, e]) => {
      if (out.length >= maxEntries || !e) return;
      out.push({ date: dk, block: titleOf(bid), rating: e.rating || null, note: (e.text || "").slice(0, 140) });
    });
  });
  return out;
}

async function weeklyReview({ days, history, pillars, todayISO, journal, adherence }) {
  const findings = runRules({ days, history, pillars, journal });
  // the user's own record outranks heuristics: surface the worst follow-through gap first
  (adherence || []).filter((a) => a.planned >= 4 && a.rate < 50).slice(0, 1).forEach((a) => {
    findings.unshift({
      rule: "adherence", severity: 1,
      title: `"${a.title}" — done ${a.done} of ${a.planned} times`,
      body: `Your own record: ${a.rate}% follow-through over the last weeks. Move it to a slot with real energy, shrink it to a starter version, or admit it's not a priority and give that time a different purpose.`,
    });
  });
  findings.splice(3);
  const win = computeWin({ days, history });

  // Graceful degradation: no endpoint → rules-engine phrasing straight through.
  if (!cfg.endpoint) {
    return {
      win,
      suggestions: findings.map((f) => ({ title: f.title, body: f.body, ops: f.ops || null })),
      note: "local",
    };
  }
  if (!findings.length) return { win, suggestions: [] };

  const out = await callClaude({
    model: cfg.modelMain,
    system: REVIEW_SYSTEM,
    user: JSON.stringify({
      date: todayISO,
      findings: findings.map((f, i) => ({ index: i, rule: f.rule, title: f.title, detail: f.body, has_fix: !!f.ops })),
      recent_journal: journalDigest(days, journal),
      adherence: (adherence || []).slice(0, 8),
      win_hint: win || "",
    }),
    toolName: "submit_review",
    schema: REVIEW_SCHEMA,
    maxTokens: 1500,
  });

  // Ops always come from the rules engine, never from the LLM.
  const suggestions = (out.picks || [])
    .filter((p) => findings[p.index])
    .slice(0, 3)
    .map((p) => ({ title: p.title, body: p.body, ops: findings[p.index].ops || null }));
  return { win: out.win || win, suggestions };
}

/* =====================================================================
   FEATURE D — coachBlock (per-block coaching from journal history)
   ===================================================================== */
const COACH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["tip", "action_hint"],
  properties: {
    tip: { type: "string", description: "2-3 sentences of coaching grounded in the user's own past notes/ratings for this block; specific, warm, no guilt" },
    action_hint: { type: "string", description: "one concrete, verb-first line the user could append to the block's set action; empty string if no tweak is warranted" },
  },
};

const COACH_SYSTEM = `You are a per-block coach inside a personal routine app. You receive one block (title, pillar, time, its set action) plus the user's own dated journal entries for that block: a 1-10 efficiency rating and a short note about what happened.

Return via the tool:
- tip: 2-3 sentences that reference the user's OWN observations (quote or paraphrase their notes and cite ratings when useful). Find the pattern: what do the good days share, what do the bad days share. Warm, specific, zero guilt.
- action_hint: ONE concrete verb-first tweak to the block's set action that would make the good pattern the default (e.g. "Phone in the other room before sitting down."). Empty string if the notes don't support a specific tweak.

If there are no past entries, coach from the block itself: how to make its set action more concrete and easier to start.`;

async function coachBlock({ block, pastNotes, today }) {
  const out = await callClaude({
    model: cfg.modelMain,
    system: COACH_SYSTEM,
    user: JSON.stringify({
      block: {
        title: block.title || "Untitled", pillar: block.pillar, starts_at: block.start,
        minutes: block.dur, set_action: block.action || "", type: block.type || "",
      },
      todays_entry: today || null,
      past_entries: (pastNotes || []).slice(0, 10),
    }),
    toolName: "submit_coaching",
    schema: COACH_SCHEMA,
    maxTokens: 800,
  });
  if (!out.tip) throw new Error("No coaching came back. Try again.");
  return { tip: out.tip, action_hint: out.action_hint || "" };
}

/* =====================================================================
   FEATURE E — eveningDebrief: close the loop; edit tomorrow from today's record
   ===================================================================== */
const DEBRIEF_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["reflection", "suggestions"],
  properties: {
    reflection: { type: "string", description: "3-4 sentences: honest, warm read of the day against the plan, citing the user's own numbers and words. No guilt." },
    suggestions: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["title", "body", "kind", "block_title", "day", "start", "dur", "pillar"],
        properties: {
          title: { type: "string", description: "short card title" },
          body: { type: "string", description: "1-2 sentences: the pattern in today's data, then the concrete change" },
          kind: { type: "string", enum: ["move", "shrink", "drop", "add", "none"] },
          block_title: { type: "string", description: "exact title of the block to change (or the new block's title for add); empty for kind none" },
          day: { type: "string", description: "weekday the change applies to: Mon Tue Wed Thu Fri Sat Sun; empty = tomorrow" },
          start: { type: "string", description: "HH:MM for move/add; empty string otherwise" },
          dur: { type: "integer", description: "minutes for shrink/add; 0 otherwise" },
          pillar: { type: "string", description: "pillar key for add; empty string otherwise" },
        },
      },
    },
  },
};

const DEBRIEF_SYSTEM = `You are the evening-debrief coach inside CHRIS·OS, a routine app whose whole philosophy is that every minute of the day gets a purpose decided in advance.

You receive today's planned blocks (with done flags and timestamped work-log entries), the user's own debrief note, their recent adherence record, their pillars, and tomorrow's current plan. Answer only via the tool.

reflection: 3-4 sentences reading the day honestly against the plan — cite their real numbers and their own words. Identity-based and warm; zero guilt.

suggestions: up to 3 concrete changes to TOMORROW's plan that today's evidence supports. Each is one of:
- move (block_title + start): the block keeps failing in its slot; put it where the user's data says they have energy
- shrink (block_title + dur): chronic overrun or skip; make it small enough to actually happen
- drop (block_title): it has not earned its minutes; that time gets a better purpose
- add (block_title + start + dur + pillar): something today proved is missing
- none: an observation worth acting on manually (no automatic change)
Rules: never touch blocks marked fixed. Stay inside waking_window. Prefer the smallest change the evidence supports. If today went to plan, return fewer suggestions — or none.`;

async function eveningDebrief({ dateISO, dayName, tomorrowName, todayPlan, tomorrowPlan, note, adherence, pillars }) {
  const out = await callClaude({
    model: cfg.modelMain,
    system: DEBRIEF_SYSTEM,
    user: JSON.stringify({
      date: dateISO, day: dayName, tomorrow: tomorrowName,
      waking_window: { wake: toHM(DAY_WIN.start), sleep: toHM(DAY_WIN.end) },
      today_plan: todayPlan,
      tomorrow_plan: tomorrowPlan,
      user_note: note || "",
      adherence: (adherence || []).slice(0, 8),
      pillars: Object.fromEntries(Object.entries(pillars || {}).map(([k, p]) => [k, { label: p.label, weight: p.weight }])),
    }),
    toolName: "submit_debrief",
    schema: DEBRIEF_SCHEMA,
    maxTokens: 2000,
  });
  return { reflection: out.reflection || "", suggestions: (out.suggestions || []).slice(0, 3) };
}

/* =====================================================================
   FEATURE F — generateSOP: distill work-log entries into a repeatable procedure
   ===================================================================== */
const SOP_SCHEMA = {
  type: "object", additionalProperties: false, required: ["title", "steps"],
  properties: {
    title: { type: "string", description: "short SOP name, e.g. 'Deep work — client builds'" },
    steps: { type: "array", items: { type: "string", description: "one imperative step, 5-10 total" } },
  },
};

const SOP_SYSTEM = `You turn a user's timestamped work-log entries for one recurring block into a Standard Operating Procedure — the repeatable sequence their own best sessions actually follow.
Use ONLY what the logs show they really do (plus the block's set action). Order steps the way the timestamps suggest. Merge duplicates across days; concrete, verb-first wording. 5-10 steps. If the logs are too thin, produce the best 5-step starter SOP for this block's stated action and say so in the title.`;

async function generateSOP({ block, entries }) {
  const out = await callClaude({
    model: cfg.modelMain,
    system: SOP_SYSTEM,
    user: JSON.stringify({
      block: { title: block.title || "Untitled", pillar: block.pillar, minutes: block.dur, set_action: block.action || "" },
      logs: entries,
    }),
    toolName: "submit_sop",
    schema: SOP_SCHEMA,
    maxTokens: 1200,
  });
  if (!out.steps || !out.steps.length) throw new Error("No SOP came back. Log a few work sessions first.");
  return out;
}

/* ---------------- expose ---------------- */
window.CGLAI = {
  getConfig, setConfig, setDayWindow,
  planDay, rearrangeDay, fillBlock, weeklyReview, coachBlock, eveningDebrief, generateSOP,
  applyOps, repairSchedule, hasOverlap, diffSchedules, runRules,
};
