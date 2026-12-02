import type { CueRow, ProposalRow, RuleRow, SessionRow, Turn } from '../store.js';

/** Post-call review and tuning pages. Server-rendered, behind the coach token like everything else. */

const esc = (t: unknown) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const date = (ms: number) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric' });

const FB_LABEL: Record<string, string> = { used: 'Used it', useful: 'Useful', obvious: 'Obvious', useless: 'Useless' };
const OUTCOME: Record<string, string> = { below_threshold: 'not confident enough', duplicate: 'repeat of an earlier cue', no_ref: 'no playbook reference' };
/** A threshold change in words: {"cueRate":"balanced","settings":{"minShownGapMs":90000}} -> "Balanced: at least 90s between cues". */
function settingsText(json: string | null) {
  try {
    const p = JSON.parse(json ?? '') as { cueRate: string; settings: Record<string, number> };
    const say: Record<string, (v: number) => string> = {
      minConfidence: (v) => `only show cues with confidence ${v} or more`,
      cooldownMs: (v) => `check at most every ${v / 1000}s`,
      keywordGapMs: (v) => `after price or decision words, check at most every ${v / 1000}s`,
      minShownGapMs: (v) => `at least ${v / 1000}s between cues`,
    };
    const parts = Object.entries(p.settings).map(([k, v]) => (say[k] ? say[k](v) : `${k} ${v}`));
    return `${p.cueRate.charAt(0).toUpperCase()}${p.cueRate.slice(1)} cue rate: ${parts.join('; ')}`;
  } catch {
    return json ?? '';
  }
}

const KIND: Record<string, string> = { rule: 'Coaching rule', pitfall: 'Pitfall to catch', threshold: 'How often it cues', retire: 'Retire a rule' };

function layout(title: string, active: 'reviews' | 'tuning', body: string, pending = 0) {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  :root { --bg:#0f1419; --panel:#172029; --line:#26323d; --text:#e8edf2; --muted:#8b9aa8; --accent:#f0a04b; --good:#4fd18b; --bad:#f2685c; --probe:#5fb3f9; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  a { color: var(--probe); }
  nav { display:flex; gap:20px; align-items:center; padding:14px 24px; border-bottom:1px solid var(--line); }
  nav a { color:var(--muted); text-decoration:none; font-weight:600; }
  nav a.on { color:var(--text); }
  nav .count { background:var(--accent); color:#111; border-radius:10px; padding:0 7px; font-size:12px; margin-left:4px; }
  main { max-width:1100px; margin:0 auto; padding:24px 16px 80px; }
  h1 { font-size:22px; margin:0 0 4px; } h2 { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); margin:28px 0 10px; }
  .muted { color:var(--muted); } .small { font-size:13px; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:12px; }
  .tbl { overflow-x:auto; } table { width:100%; border-collapse:collapse; } th, td { text-align:left; padding:9px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-size:12px; font-weight:600; text-transform:uppercase; letter-spacing:.05em; }
  td.num, th.num { text-align:right; font-variant-numeric: tabular-nums; }
  button { font:inherit; background:#22303c; color:var(--text); border:1px solid var(--line); border-radius:7px; padding:5px 12px; cursor:pointer; }
  button:hover { border-color:var(--muted); } button.on { background:var(--accent); color:#111; border-color:var(--accent); }
  button.primary { background:var(--accent); color:#111; border-color:var(--accent); font-weight:600; }
  button.good { border-color:var(--good); } button.bad { border-color:var(--bad); }
  textarea, input[type=text] { width:100%; font:inherit; background:#0f1419; color:var(--text); border:1px solid var(--line); border-radius:7px; padding:8px; }
  .turn { padding:3px 0; } .turn b { color:var(--muted); font-weight:600; } .turn.host b { color:var(--accent); }
  .t { color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; display:inline-block; width:46px; }
  .cue { border-left:4px solid var(--probe); background:#1b2733; border-radius:8px; padding:10px 14px; margin:10px 0 10px 46px; }
  .cue.held { border-left-color:#4a5866; opacity:.75; }
  .cue .kind { font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; color:var(--probe); }
  .cue.held .kind { color:var(--muted); }
  .cue .head { font-weight:700; font-size:16px; } .cue .say { margin:2px 0; }
  .cue .fb { display:flex; gap:6px; margin-top:8px; flex-wrap:wrap; }
  .tag { display:inline-block; font-size:12px; border:1px solid var(--line); border-radius:10px; padding:0 8px; color:var(--muted); }
  .tag.good { color:var(--good); border-color:var(--good); } .tag.bad { color:var(--bad); border-color:var(--bad); }
  .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap:10px; }
  .stat { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:12px; } .stat .v { font-size:22px; font-weight:700; }
  details summary { cursor:pointer; color:var(--muted); }
  pre { white-space:pre-wrap; font:inherit; margin:0; }
  @media (max-width: 640px) { .cue { margin-left:0; } .t { width:38px; } nav { padding:12px 16px; } }
</style></head><body>
<nav><a href="/">Live coach</a><a href="/reviews" class="${active === 'reviews' ? 'on' : ''}">Call reviews</a><a href="/tuning" class="${active === 'tuning' ? 'on' : ''}">Tuning${pending ? `<span class="count">${pending}</span>` : ''}</a></nav>
<main>${body}</main>
<script>
async function post(url, body) {
  const r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) { const m = document.getElementById('msg'); if (m) m.textContent = j.error || 'Something went wrong (' + r.status + ')'; return null; }
  return j;
}
</script>
</body></html>`;
}

export function reviewsListPage(rows: (SessionRow & { rated: number; good: number; notes: number })[], pending: number) {
  const body = `<h1>Call reviews</h1>
<p class="muted">Every call the coach ran, newest first. Open one to see the cues against the transcript, rate them, and note what felt off. The tuner learns from these.</p>
${
  rows.length
    ? `<div class="tbl"><table><thead><tr><th>Call</th><th>When</th><th class="num">Minutes</th><th class="num">Cues shown</th><th class="num">Held back</th><th class="num">Rated</th><th class="num">Helpful</th><th class="num">Notes</th></tr></thead><tbody>
${rows
  .map(
    (r) => `<tr><td><a href="/reviews/${encodeURIComponent(r.id)}">${esc(r.label)}</a><div class="small muted">${esc(r.stage === 'follow_up' ? 'Follow-up' : 'First call')} · ${esc(r.cue_model.replace('claude-', ''))} · rules v${r.rules_version}</div></td>
<td>${esc(date(r.started_at))}</td><td class="num">${r.minutes}</td><td class="num">${r.shown}</td><td class="num">${r.held_back}</td>
<td class="num">${r.rated}/${r.shown}${r.shown && r.rated < r.shown ? ' <span class="tag">to rate</span>' : ''}</td><td class="num">${r.rated ? Math.round((100 * r.good) / r.rated) + '%' : '-'}</td><td class="num">${r.notes || ''}</td></tr>`,
  )
  .join('')}
</tbody></table></div>`
    : `<div class="panel muted">No calls filed yet. Each call appears here when it ends.</div>`
}`;
  return layout('Call reviews', 'reviews', body, pending);
}

export function reviewPage(s: SessionRow, cues: CueRow[], turns: Turn[], notes: { created_at: number; text: string }[], pending: number) {
  const state = s.final_state ? (JSON.parse(s.final_state) as { stage: string; covered: string[]; missing: string[]; top_gaps: string[] }) : null;
  const shown = cues.filter((c) => c.outcome === 'shown');
  const rated = shown.filter((c) => c.feedback);
  const good = rated.filter((c) => c.feedback === 'used' || c.feedback === 'useful');

  // Transcript with each cue placed where it appeared. Consecutive lines from one speaker are joined.
  const merged: Turn[] = [];
  for (const t of turns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker === t.speaker && t.at - prev.at < 45_000) prev.text += ' ' + t.text;
    else merged.push({ ...t });
  }
  const items: { at: number; html: string }[] = merged.map((t) => ({
    at: t.at,
    html: `<div class="turn ${t.role}"><span class="t">${t.minute.toFixed(1)}</span><b>${esc(t.speaker)}:</b> ${esc(t.text)}</div>`,
  }));
  for (const c of cues) items.push({ at: c.at + 0.5, html: cueCard(c) });
  items.sort((a, b) => a.at - b.at);

  const body = `<p class="small"><a href="/reviews">All calls</a></p>
<h1>${esc(s.label)}</h1>
<p class="muted">${esc(date(s.started_at))} · ${s.minutes} min · ${esc(s.stage === 'follow_up' ? 'Follow-up' : 'First call')} · ${esc(s.call_type)} · ${esc(s.playbook_title ?? 'no prospect playbook')} · ${esc(s.cue_model)} · cue rate ${esc(s.cue_rate)} · rules v${s.rules_version}</p>
<div class="grid">
  <div class="stat"><div class="muted small">Checks</div><div class="v">${s.evals}</div></div>
  <div class="stat"><div class="muted small">Cues shown</div><div class="v">${s.shown}</div></div>
  <div class="stat"><div class="muted small">Held back</div><div class="v">${s.held_back}</div></div>
  <div class="stat"><div class="muted small">Rated</div><div class="v">${rated.length}/${shown.length}</div></div>
  <div class="stat"><div class="muted small">Helpful</div><div class="v">${rated.length ? Math.round((100 * good.length) / rated.length) + '%' : '-'}</div></div>
</div>
<h2>What felt off? (the tuner reads this first)</h2>
<div class="panel">
  ${notes.map((n) => `<p><span class="muted small">${esc(date(n.created_at))}</span><br>${esc(n.text)}</p>`).join('')}
  <textarea id="note" rows="3" placeholder="For example: too pushy about pricing early on; missed that she had already said who signs off; cue at 20 min was spot on."></textarea>
  <div class="row" style="margin-top:8px"><button class="primary" onclick="saveNote()">Save note</button><span id="msg" class="muted small"></span></div>
</div>
${
  state
    ? `<h2>Coverage when the call ended</h2><div class="panel small"><p><b>Stage:</b> ${esc(state.stage)}</p>
${state.missing?.length ? `<p><b>Still missing:</b> ${state.missing.map(esc).join('; ')}</p>` : ''}
${state.covered?.length ? `<details><summary>Covered (${state.covered.length})</summary><p>${state.covered.map(esc).join('; ')}</p></details>` : ''}</div>`
    : ''
}
<h2>Cues against the transcript</h2>
<p class="muted small">Rate each shown cue: it's the main thing the coach learns from. Held-back cues are ones it wanted to show but stopped; they help judge whether it is too cautious.</p>
<div class="panel">${items.map((i) => i.html).join('\n') || '<span class="muted">No transcript.</span>'}</div>
<script>
const SID = ${JSON.stringify(s.id)};
async function rate(cueId, label, el) {
  const card = el.closest('.cue');
  const on = el.classList.contains('on');
  if (await post('/api/reviews/' + encodeURIComponent(SID) + '/feedback', { cueId, label: on ? null : label })) {
    card.querySelectorAll('.fb button').forEach((b) => b.classList.remove('on'));
    if (!on) el.classList.add('on');
  }
}
async function saveNote() {
  const text = document.getElementById('note').value.trim();
  if (!text) return;
  if (await post('/api/reviews/' + encodeURIComponent(SID) + '/notes', { text })) location.reload();
}
</script>`;
  return layout(s.label, 'reviews', body, pending);
}

function cueCard(c: CueRow) {
  if (c.outcome !== 'shown') {
    return `<div class="cue held"><span class="t">${c.minute.toFixed(1)}</span><span class="kind">Held back: ${esc(OUTCOME[c.outcome] ?? c.outcome)}</span>
<details><summary>${esc(c.headline)}</summary><div class="say">${esc(c.say_this)}</div><div class="small muted">${esc(c.why)} · ${esc(c.playbook_ref)} · confidence ${c.confidence}</div></details></div>`;
  }
  return `<div class="cue"><span class="kind">${esc(c.type.replace('_', ' '))} · ${c.minute.toFixed(1)} min · ${esc(c.cue_id)}</span>
<div class="head">${esc(c.headline)}</div><div class="say">${esc(c.say_this)}</div>
<div class="small muted">${esc(c.why)} · ${esc(c.playbook_ref)} · confidence ${c.confidence} · trigger ${esc(c.trigger)}</div>
<div class="fb">${['used', 'useful', 'obvious', 'useless']
    .map((f) => `<button class="${c.feedback === f ? 'on' : ''}" onclick="rate(${esc(JSON.stringify(c.cue_id))}, '${f}', this)">${FB_LABEL[f]}</button>`)
    .join('')}</div></div>`;
}

export function tuningPage(d: {
  proposals: ProposalRow[];
  decided: ProposalRow[];
  rules: RuleRow[];
  decisions: { at: number; action: string; note: string | null; proposal_title: string | null; rule_title: string | null }[];
  runs: { id: number; created_at: number; trigger: string; model: string; sessions: string; summary: string | null; proposals: number; error: string | null }[];
  metrics: { version: number; calls: number; minutes: number; shown: number; per10: number | null; rated: number; good: number; bad: number; first_call: number }[];
  newCalls: number;
  version: number;
}) {
  const active = d.rules.filter((r) => r.status === 'active');
  const lastRun = d.runs[0];
  const body = `<h1>Tuning</h1>
<p class="muted">How the coach gets better. After calls, the tuner reads your ratings, notes and the AI debriefs, and proposes changes. Nothing changes until you approve it here; approved changes apply from the next call, no deploy needed. Every decision is kept below.</p>
<div class="panel row">
  <button class="primary" id="tune" onclick="tune()">Run the tuner now</button>
  <span class="muted small">${lastRun ? `Last run ${esc(date(lastRun.created_at))} (${esc(lastRun.trigger)})` : 'Never run yet'} · ${d.newCalls} new call${d.newCalls === 1 ? '' : 's'} since · also runs itself Monday mornings · rules version now v${d.version}</span>
  <span id="msg" class="muted small"></span>
</div>
${lastRun?.summary ? `<div class="panel"><div class="muted small">Tuner's read of recent calls</div><p>${esc(lastRun.summary)}</p></div>` : ''}
${lastRun?.error ? `<div class="panel"><span class="tag bad">Last run failed</span> <span class="small muted">${esc(lastRun.error)}</span></div>` : ''}

<h2>Waiting for your decision (${d.proposals.length})</h2>
${d.proposals.length ? d.proposals.map(proposalCard).join('') : '<div class="panel muted">Nothing waiting.</div>'}

<h2>Active learned rules (${active.length})</h2>
${
  active.length
    ? active
        .map(
          (r) => `<div class="panel"><div class="row"><span class="tag">${esc(KIND[r.kind] ?? r.kind)}</span><b>${esc(r.title)}</b><span class="muted small">since ${esc(day(r.created_at))}</span></div>
<p>${esc(r.body)}</p>${r.params ? `<p class="small muted">${esc(settingsText(r.params))}</p>` : ''}
<div class="row"><input type="text" id="rn${r.id}" placeholder="Why retire it? (optional)" style="max-width:420px"><button class="bad" onclick="retire(${r.id})">Retire</button></div></div>`,
        )
        .join('')
    : '<div class="panel muted">None yet. The coach is running on its built-in rules and pitfalls.</div>'
}

<h2>Is it getting better?</h2>
<p class="muted small">Calls grouped by rules version. Helpful = rated Used it or Useful. Ratings matter more than volume.</p>
${
  d.metrics.length
    ? `<div class="tbl"><table><thead><tr><th>Rules</th><th>From</th><th class="num">Calls</th><th class="num">Minutes</th><th class="num">Cues per 10 min</th><th class="num">Rated</th><th class="num">Helpful</th><th class="num">Obvious or useless</th></tr></thead><tbody>
${d.metrics
  .map(
    (m) => `<tr><td>v${m.version}</td><td>${esc(day(m.first_call))}</td><td class="num">${m.calls}</td><td class="num">${m.minutes}</td><td class="num">${m.per10 ?? '-'}</td><td class="num">${m.rated}/${m.shown}</td>
<td class="num">${m.rated ? Math.round((100 * m.good) / m.rated) + '%' : '-'}</td><td class="num">${m.rated ? Math.round((100 * m.bad) / m.rated) + '%' : '-'}</td></tr>`,
  )
  .join('')}</tbody></table></div>`
    : '<div class="panel muted">No calls yet.</div>'
}

<h2>Decision log</h2>
${
  d.decisions.length
    ? `<div class="tbl"><table><thead><tr><th>When</th><th>Decision</th><th>What</th><th>Note</th></tr></thead><tbody>${d.decisions
        .map((x) => `<tr><td>${esc(date(x.at))}</td><td>${esc(x.action)}</td><td>${esc(x.proposal_title ?? x.rule_title ?? '')}</td><td class="small">${esc(x.note ?? '')}</td></tr>`)
        .join('')}</tbody></table></div>`
    : '<div class="panel muted">No decisions yet.</div>'
}
${
  d.decided.length
    ? `<details style="margin-top:16px"><summary>Past proposals (${d.decided.length})</summary>${d.decided.map(proposalCard).join('')}</details>`
    : ''
}
<script>
async function tune() {
  const b = document.getElementById('tune'); b.disabled = true; b.textContent = 'Reading recent calls... (up to a minute)';
  const j = await post('/api/tune', {});
  if (j) location.reload(); else { b.disabled = false; b.textContent = 'Run the tuner now'; }
}
async function decide(id, action) {
  const note = (document.getElementById('pn' + id) || {}).value || null;
  if (await post('/api/proposals/' + id + '/decide', { action, note })) location.reload();
}
async function retire(id) {
  const note = (document.getElementById('rn' + id) || {}).value || null;
  if (await post('/api/rules/' + id + '/retire', { note })) location.reload();
}
</script>`;
  return layout('Tuning', 'tuning', body, d.proposals.length);
}

function proposalCard(p: ProposalRow) {
  const decided = p.status !== 'proposed';
  return `<div class="panel">
<div class="row"><span class="tag">${esc(KIND[p.kind] ?? p.kind)}</span><b>${esc(p.title)}</b>${decided ? `<span class="tag ${p.status === 'approved' ? 'good' : 'bad'}">${esc(p.status)} ${p.decided_at ? esc(day(p.decided_at)) : ''}</span>` : ''}</div>
<p><b>Problem:</b> ${esc(p.problem)}</p>
<p><b>Change:</b> ${esc(p.change_text)}</p>
${p.params ? `<p class="small muted">${esc(settingsText(p.params))}</p>` : ''}
${p.target_rule_id ? `<p class="small muted">Retires rule ${p.target_rule_id}</p>` : ''}
<p class="small"><b>Evidence:</b> ${esc(p.evidence)}</p>
<p class="small"><b>Expected effect:</b> ${esc(p.expected_effect)}</p>
${p.decision_note ? `<p class="small muted">Your note: ${esc(p.decision_note)}</p>` : ''}
${
  decided
    ? ''
    : `<div class="row"><input type="text" id="pn${p.id}" placeholder="Note (optional, helps the next run)" style="max-width:420px"><button class="good" onclick="decide(${p.id}, 'approve')">Approve</button><button class="bad" onclick="decide(${p.id}, 'reject')">Reject</button></div>`
}
</div>`;
}
