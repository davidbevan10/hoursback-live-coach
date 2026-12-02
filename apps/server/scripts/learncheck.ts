// Checks the learning loop end to end: a call is filed for review, rated and noted, the tuner
// proposes changes, an approved change applies to the next call, and a retired one stops.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { StubModel, type CueModel } from '../src/engine/model.js';
import { systemBlocks } from '../src/engine/prompt.js';
import { Store } from '../src/store.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coach-learn-'));
const store = new Store(dir, 'David Bevan');

// The tuner's reply, as a model would give it: one good rule, one good threshold, two that must be dropped.
const tuner: CueModel = {
  id: 'fake-tuner',
  async complete(call) {
    assert.match(call.user, /Call 1/);
    assert.match(call.user, /too pushy on price/, "David's note reaches the tuner");
    assert.match(call.user, /rated useless/, 'ratings reach the tuner');
    assert.doesNotMatch(call.user, /Jane Prospect/, 'prospect speaker names are replaced');
    return {
      text: JSON.stringify({
        summary: 'Cued on price too early.',
        proposals: [
          { kind: 'rule', title: 'Hold price probes until pain is costed', problem: 'Price cue came before any cost.', evidence: 'Call 1, cue c1 rated useless.', change: 'Do not cue on price until the prospect has put a cost on the problem.', expected_effect: 'Fewer early price cues.' },
          { kind: 'threshold', title: 'Longer gap between cues', problem: 'Cues bunched.', evidence: 'Call 1.', change: 'Wait 90s between cues on balanced.', params: { cueRate: 'balanced', settings: { minShownGapMs: 90000 } }, expected_effect: 'Less clutter.' },
          { kind: 'threshold', title: 'Out of range', problem: 'x', evidence: 'x', change: 'x', params: { cueRate: 'balanced', settings: { minConfidence: 0.1 } }, expected_effect: 'x' },
          { kind: 'retire', title: 'Retire nothing', problem: 'x', evidence: 'x', change: 'x', target_rule_id: 999, expected_effect: 'x' },
        ],
      }),
      model: 'fake-tuner',
      latencyMs: 1,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    };
  },
};

const playbooks: any = {
  candidatesNear: async () => [],
  recent: async () => [],
  load: async () => ({ callId: null, label: 'x', callType: 'sme_discovery', stage: 'first', prospectPlaybook: null, prospectContext: '', sector: null, warnings: [] }),
};
const cfg = { ...loadConfig(), dataDir: dir, coachToken: 'tok', zoomSecret: '', anthropicKey: '' } as any;
const app = buildApp({ source: { start: async () => {}, stop: async () => {}, on: () => {} } as any, playbooks, store, tunerModel: tuner, models: { cue: new StubModel(), state: new StubModel() }, config: cfg });
const h = { cookie: 'coach_key=tok', 'content-type': 'application/json' };
const said = (speaker: string, text: string) => ({ kind: 'transcript', speaker, speakerId: null, text, sourceTs: null }) as const;

// 1. A call runs and is filed for review when it ends; Zoom's silent second stream is not.
await app.hub.start('s1', 'meeting-A');
await app.hub.start('s1b', 'meeting-A');
app.hub.handle('s1', said('David Bevan', 'Thanks for making the time today.'));
app.hub.handle('s1', said('Jane Prospect', 'Honestly the cost and the hours we lose on invoices each week is the problem.'));
await app.hub.current()!.session.settle();
app.hub.handle('s1', said('Jane Prospect', 'It is mostly time spent chasing hours and budget sign-off.'));
await app.hub.current()!.session.settle();
app.hub.end('s1');
app.hub.end('s1b');
await new Promise((r) => setTimeout(r, 300));
const rows = store.sessions();
assert.equal(rows.length, 1, 'one call filed, silent stream skipped');
const sid = rows[0].id;
const cues = store.cues(sid);
assert.ok(cues.some((c) => c.outcome === 'shown'), 'the shown cue is recorded');
assert.equal(store.turns(sid).length, 3);

// 2. Rating and notes from the review page.
const shown = cues.find((c) => c.outcome === 'shown')!;
let r = await app.inject({ method: 'POST', url: `/api/reviews/${sid}/feedback`, headers: h, payload: { cueId: shown.cue_id, label: 'useless' } });
assert.equal(r.json().ok, true);
r = await app.inject({ method: 'POST', url: `/api/reviews/${sid}/notes`, headers: h, payload: { text: 'Coach was too pushy on price early on.' } });
assert.equal(r.json().ok, true);
assert.equal(store.cues(sid).find((c) => c.cue_id === shown.cue_id)!.feedback, 'useless');
// A re-import of the log keeps the later rating.
store.importLog(rows[0].log_file);
assert.equal(store.cues(sid).find((c) => c.cue_id === shown.cue_id)!.feedback, 'useless');

// 3. Pages render.
for (const url of ['/reviews', `/reviews/${sid}`, '/tuning']) {
  const p = await app.inject({ method: 'GET', url, headers: h });
  assert.equal(p.statusCode, 200, url);
}
assert.equal((await app.inject({ method: 'GET', url: '/reviews' })).statusCode, 401, 'pages need the coach token');

// 4. The tuner proposes; bad proposals are dropped.
r = await app.inject({ method: 'POST', url: '/api/tune', headers: h, payload: {} });
assert.equal(r.json().ok, true, JSON.stringify(r.json()));
const props = store.proposals('proposed');
assert.equal(props.length, 2, 'out-of-range threshold and unknown retire dropped');

// 5. Approving makes it live for the next call; nothing applies before approval.
assert.equal(store.learned().text, '');
for (const p of props) {
  r = await app.inject({ method: 'POST', url: `/api/proposals/${p.id}/decide`, headers: h, payload: { action: 'approve', note: 'Agreed' } });
  assert.equal(r.json().ok, true);
}
const learned = store.learned();
assert.equal(learned.version, 2);
assert.match(learned.text, /## Learned rule: Hold price probes/);
assert.equal(learned.rates.balanced?.minShownGapMs, 90000);
const g = systemBlocks({ callId: null, label: '', callType: 'other', stage: 'first', prospectPlaybook: null, prospectContext: '', sector: null, warnings: [] }, 'David Bevan', learned.text).grounding;
assert.match(g, /LEARNED FROM DAVID'S CALL REVIEWS/);
await app.hub.start('s2', 'meeting-B');
await new Promise((r) => setTimeout(r, 100));
const log2 = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.includes('meeting-B'))!), 'utf8');
assert.match(log2, /"rulesVersion":2/, 'the next call is stamped with the rules it ran on');
app.hub.end('s2');

// 6. Retiring stops it and is logged.
const rule = store.activeRules().find((x) => x.kind === 'rule')!;
r = await app.inject({ method: 'POST', url: `/api/rules/${rule.id}/retire`, headers: h, payload: { note: 'Too strict' } });
assert.equal(r.json().ok, true);
assert.doesNotMatch(store.learned().text, /Hold price probes/);
assert.equal(store.rulesVersion(), 3);
assert.deepEqual(store.decisions().map((d) => d.action), ['retire', 'approve', 'approve']);
r = await app.inject({ method: 'POST', url: `/api/proposals/${props[0].id}/decide`, headers: h, payload: { action: 'reject' } });
assert.equal(r.json().ok, false, 'a decided proposal cannot be decided again');
assert.ok(store.metricsByVersion().length >= 1);

fs.rmSync(dir, { recursive: true, force: true });
console.log('learncheck: all pass');
process.exit(0);
