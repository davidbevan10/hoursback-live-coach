import { z } from 'zod';
import { CUE_RATES } from './config.js';
import type { CueModel } from './engine/model.js';
import { systemBlocks } from './engine/prompt.js';
import { extractJson } from './engine/schema.js';
import { layer1Text, type PlaybookBundle } from './playbooks/source.js';
import { validThreshold, RATE_LIMITS, type Store } from './store.js';

/**
 * The tuner: reads recent calls (cues shown and held back, David's ratings and notes, the AI
 * debrief where there is one) and proposes a few specific changes to how the coach works.
 * Nothing it proposes applies until David approves it on the Tuning page.
 */

const ProposalSchema = z.object({
  kind: z.enum(['rule', 'pitfall', 'threshold', 'retire']),
  title: z.string().min(3).max(90),
  problem: z.string().max(600),
  evidence: z.string().max(900),
  change: z.string().max(700),
  params: z.unknown().optional(),
  target_rule_id: z.number().int().nullable().optional(),
  expected_effect: z.string().max(400),
});

const OutputSchema = z.object({
  summary: z.string().max(1500),
  proposals: z.array(ProposalSchema).max(6),
});

export interface DebriefSource {
  debriefFor?(callId: string, since: Date): Promise<string | null>;
}

const TUNER_RULES = `You improve a live AI sales-call coach used by David Bevan, founder of HoursBack (UK). During his Zoom calls the coach reads the live transcript and occasionally shows one short cue on a second screen. You review recent calls and propose a small number of specific changes to how it coaches.

Evidence, strongest first:
1. David's own notes on a call.
2. His ratings of cues: "used" (he acted on it) and "useful" are good; "obvious" means he didn't need it; "useless" means wrong or badly timed. Unrated cues are weak evidence.
3. The AI debrief of the call from his admin (scores and improvement tips).
4. Your own reading of the transcript around each cue, and the cues the coach held back.

What you can propose (kind):
- "rule": an instruction about when or how to cue, or what to avoid. Body: one to three plain sentences, max 60 words.
- "pitfall": a mistake David keeps making that the coach should catch. Body format: "Watch for: ... Fix: ...", max 70 words.
- "threshold": change how often the coach cues for one cue rate. Put {"cueRate": "balanced", "settings": {...}} in params, using only these settings and ranges: ${Object.entries(RATE_LIMITS)
  .map(([k, [lo, hi]]) => `${k} ${lo}-${hi}`)
  .join(', ')}. Body: one sentence saying what changes and why.
- "retire": stop applying one of the active learned rules listed below (give its id as target_rule_id) when the evidence says it is hurting.

Standards:
- Propose a change only when at least two cues, or one of David's notes, support it. Fewer, stronger proposals beat many weak ones. Zero proposals is a fine answer.
- At most 4 proposals. Do not repeat or restate an existing rule or pitfall; refine or retire it instead.
- Patterns only: never put a prospect's name, company, figures or other call details in a title, change or problem. In evidence, refer to calls and cues by their labels (for example "Call 2, cue c4").
- British English, plain words, no em dashes.

Reply with ONLY a JSON object:
{"summary":"3-6 sentences: how the coach did across these calls and what stands out","proposals":[{"kind":"rule|pitfall|threshold|retire","title":"","problem":"","evidence":"","change":"","params":null,"target_rule_id":null,"expected_effect":""}]}`;

const BLANK: PlaybookBundle = { callId: null, label: '', callType: 'other', stage: 'first', prospectPlaybook: null, prospectContext: '', sector: null, warnings: [] };

export async function runTuning(opts: { store: Store; model: CueModel; hostName: string; debriefs?: DebriefSource | null; trigger: string }) {
  const { store, model } = opts;
  const sessions = store.sessionsForTuning().reverse();
  if (sessions.length === 0) {
    const id = store.recordRun({ trigger: opts.trigger, model: model.id, sessions: [], summary: 'No reviewed calls yet.', proposals: 0 });
    return { runId: id, proposals: 0, summary: 'No reviewed calls yet.' };
  }

  // ---- what the coach currently does ----
  const active = store.activeRules();
  const learned = store.learned();
  const current = [
    `# The coach's standing instructions\n\n${systemBlocks(BLANK, opts.hostName).rules}`,
    `# Built-in pitfalls and framework notes\n\n${layer1Text('other', null)}`,
    `# Active learned rules (approved by David earlier)\n\n${active.length ? active.map((r) => `[id ${r.id}] (${r.kind}) ${r.title}: ${r.body}${r.params ? ` params=${r.params}` : ''}`).join('\n') : 'None yet.'}`,
    `# Cue-rate settings now in force\n\n${Object.entries(CUE_RATES)
      .map(([rate, base]) => `${rate}: ${JSON.stringify({ ...base, ...(learned.rates[rate as keyof typeof CUE_RATES] ?? {}) })}`)
      .join('\n')}`,
  ].join('\n\n====\n\n');

  // ---- the evidence ----
  const blocks: string[] = [];
  for (const [i, s] of sessions.entries()) {
    const label = `Call ${i + 1}`;
    const turns = store.turns(s.id);
    const cues = store.cues(s.id);
    const notes = store.notes(s.id);
    const anon = (t: { role: string; text: string }) => `${t.role === 'host' ? 'DAVID' : 'PROSPECT'}: ${t.text.slice(0, 280)}`;
    const cueLines = cues.map((c) => {
      const before = turns.filter((t) => t.at <= c.at).slice(-5).map(anon).join('\n    ');
      const status = c.outcome === 'shown' ? `shown, rated ${c.feedback ?? 'not rated'}` : `held back (${c.outcome})`;
      return `- ${c.cue_id} at ${c.minute} min, ${status}, trigger ${c.trigger}, confidence ${c.confidence}\n  [${c.type}] ${c.headline} | say: ${c.say_this} | why: ${c.why} | ref: ${c.playbook_ref}\n  Just before:\n    ${before || '(nothing)'}`;
    });
    let debrief: string | null = null;
    if (s.call_id && opts.debriefs?.debriefFor) debrief = await opts.debriefs.debriefFor(s.call_id, new Date(s.started_at));
    const state = s.final_state ? JSON.parse(s.final_state) : null;
    blocks.push(
      [
        `## ${label}: ${new Date(s.started_at).toISOString().slice(0, 10)}, ${s.minutes} min, stage ${s.stage}, call type ${s.call_type}, ${s.playbook_title ? 'prospect playbook loaded' : 'no prospect playbook'}, cue model ${s.cue_model}, cue rate ${s.cue_rate}, rules version ${s.rules_version}`,
        `Checks ${s.evals}, cues shown ${s.shown}, held back ${s.held_back}, errors ${s.errors}.`,
        notes.length ? `David's notes:\n${notes.map((n) => `- ${n.text}`).join('\n')}` : `David's notes: none.`,
        `Cues:\n${cueLines.join('\n') || '(none)'}`,
        state ? `Coverage at the end: covered ${state.covered?.length ?? 0}; still missing: ${(state.missing ?? []).join('; ') || 'nothing'}` : '',
        debrief ? `AI debrief of this call (scores and tips):\n${debrief}` : 'AI debrief: not available.',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  const user = `Recent calls, oldest first:\n\n${blocks.join('\n\n')}\n\nPropose changes as instructed. JSON only.`;
  try {
    const res = await model.complete({ rules: TUNER_RULES, grounding: current, user, maxTokens: 3000 });
    const out = OutputSchema.parse(extractJson(res.text));
    const activeIds = new Set(active.map((r) => r.id));
    const kept = out.proposals.filter((p) => {
      if (p.kind === 'threshold') return !!validThreshold(p.params);
      if (p.kind === 'retire') return !!p.target_rule_id && activeIds.has(p.target_rule_id);
      return p.change.trim().length > 0;
    });
    const runId = store.recordRun({ trigger: opts.trigger, model: model.id, sessions: sessions.map((s) => s.id), summary: out.summary, proposals: kept.length });
    for (const p of kept) {
      store.addProposal(runId, {
        kind: p.kind,
        title: p.title,
        problem: p.problem,
        evidence: p.evidence,
        change: p.change,
        params: p.kind === 'threshold' ? validThreshold(p.params) : null,
        target_rule_id: p.kind === 'retire' ? (p.target_rule_id ?? null) : null,
        expected_effect: p.expected_effect,
      });
    }
    return { runId, proposals: kept.length, summary: out.summary };
  } catch (err) {
    const error = String((err as Error).message ?? err).slice(0, 500);
    const runId = store.recordRun({ trigger: opts.trigger, model: model.id, sessions: sessions.map((s) => s.id), summary: null, proposals: 0, error });
    return { runId, proposals: 0, summary: null, error };
  }
}

/** True on Monday from 7am London time, so the weekly run lands before the week's calls. */
export function weeklySlot(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(now);
  const day = parts.find((p) => p.type === 'weekday')?.value;
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  return day === 'Mon' && hour >= 7;
}
