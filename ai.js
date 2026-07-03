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
 * Cascade-forward repair (the proven primitive):
 * anchors (fixed:true) never move; flexible blocks are pushed forward to the
 * nearest valid slot, shortened toward minMinutes when squeezed against an
 * anchor, and dropped to `unplaceable` only as a last resort.
 * Deterministic and guaranteed to converge.
 */
function repairSchedule(blocks) {
  const DAY_END = 24 * 60;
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
    let s = toMin(b.start);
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
const REARRANGE_SCHEMA = {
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
          pillar: { type: "string", enum: ["work", "faith", "family", "fitness", "growth", "rest"] },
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
};

const REARRANGE_SYSTEM = `You are the scheduling engine inside CHRIS·OS, a personal daily-routine app organized around life pillars (faith, family, fitness, work, growth, rest).

You receive today's schedule as JSON blocks plus a plain-English request. Return a CHANGE PLAN via the tool — never prose.

Hard rules:
- Blocks with "fixed": true are ANCHORS. Never move, shorten, or drop them. New external appointments (dentist, meetings) are fixed:true.
- Change ONLY what the request forces. The objective is a valid day that looks as much like the original as possible: fewest blocks moved, fewest minutes shifted.
- Prefer move over shorten, shorten over drop. Never shorten below a block's min_minutes. Never silently delete — anything that can't fit goes in "unplaceable" with a reason.
- Add a 15-minute buffer before and after new external appointments (leave gaps; do not create buffer blocks).
- Prefer shifting blocks LATER the same day (past time is gone). Respect each pillar's preferred window when choosing a new slot.
- Respect what's already done: don't move blocks that end before "now".
- Resolve times like "2pm" or "in an hour" against the provided date and current time.
- Each change carries a one-line reason a human will read, tied to pillars ("Moved your run so family dinner stays put").
- If the request is truly ambiguous (e.g. no date for an appointment), assume today and note the assumption in the summary.`;

async function rearrangeDay({ dateISO, dayName, nowHM, blocks, pillars, request }) {
  const payload = {
    date: dateISO, day: dayName, now: nowHM,
    pillars: Object.fromEntries(Object.entries(pillars).map(([k, p]) => [k, { weight: p.weight, preferred_window: p.window }])),
    blocks: bySort(blocks).map((b) => ({
      id: b.id, title: b.title || "Untitled", pillar: b.pillar,
      start: b.start, end: toHM(toMin(b.start) + b.dur), dur: b.dur,
      fixed: !!b.fixed, priority: b.priority || 3, min_minutes: b.minMinutes || 15, type: b.type || "shallow",
    })),
    request,
  };
  const out = await callClaude({
    model: cfg.modelMain,
    system: REARRANGE_SYSTEM,
    user: JSON.stringify(payload),
    toolName: "submit_change_plan",
    schema: REARRANGE_SCHEMA,
    maxTokens: 4096,
  });

  /* ---- LLM proposed; now code disposes. Simulate → repair → diff. ---- */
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
function runRules({ days, history, pillars }) {
  const findings = [];
  const deepOf = (list) => list.filter((b) => b.type === "deep");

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

    // R12 over-commitment
    const total = list.reduce((a, b) => a + b.dur, 0);
    if (total > 17 * 60 * 0.85) {
      findings.push({
        rule: "over-commitment", severity: 1,
        title: `${d} is over-committed`,
        body: `${(total / 60).toFixed(1)}h scheduled leaves no slack — one overrun cascades through the whole day. Plan to do less; protect ~15% open time.`,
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

Rephrase up to 3 findings as coach cards via the tool. Voice rules:
- Lead with specifics: name the exact day, block, and numbers from the finding.
- Identity-based, positive framing ("you're becoming someone who…"). Never guilt, never anxiety copy.
- Offer, never command — end the body with a "Want me to…?" style offer when the finding has an applyable fix.
- One line of reasoning max per card. Keep each body under 60 words.`;

async function weeklyReview({ days, history, pillars, todayISO }) {
  const findings = runRules({ days, history, pillars });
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

/* ---------------- expose ---------------- */
window.CGLAI = {
  getConfig, setConfig,
  rearrangeDay, fillBlock, weeklyReview,
  applyOps, repairSchedule, hasOverlap, diffSchedules, runRules,
};
