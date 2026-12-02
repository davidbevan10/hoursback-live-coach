import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CueRate, RateSettings } from './config.js';
import type { Learned } from './engine/session.js';
import type { CallState } from './engine/schema.js';

/**
 * The coach's memory: every call, every cue it showed or held back, David's ratings and notes,
 * and the record of every change to how it coaches (proposed, approved, rejected, retired).
 *
 * Lives in SQLite on the Railway volume next to the raw session logs. Nothing here goes to git
 * or to the HoursBack database: it holds what prospects said.
 */

export type Feedback = 'used' | 'useful' | 'obvious' | 'useless';
export const FEEDBACK: Feedback[] = ['used', 'useful', 'obvious', 'useless'];
export type RuleKind = 'rule' | 'pitfall' | 'threshold';
export type ProposalKind = RuleKind | 'retire';

export interface SessionRow {
  id: string;
  meeting_uuid: string;
  started_at: number;
  ended_at: number | null;
  minutes: number;
  call_id: string | null;
  label: string;
  call_type: string;
  stage: string;
  playbook_title: string | null;
  cue_model: string;
  cue_rate: string;
  rules_version: number;
  turns: number;
  evals: number;
  shown: number;
  held_back: number;
  errors: number;
  final_state: string | null;
  log_file: string;
}

export interface CueRow {
  session_id: string;
  cue_id: string;
  at: number;
  minute: number;
  outcome: string;
  type: string;
  headline: string;
  say_this: string;
  why: string;
  playbook_ref: string;
  confidence: number;
  trigger: string;
  latency_ms: number | null;
  detail: string | null;
  feedback: Feedback | null;
}

export interface RuleRow {
  id: number;
  created_at: number;
  kind: RuleKind;
  title: string;
  body: string;
  params: string | null;
  status: 'active' | 'retired';
  proposal_id: number | null;
  retired_at: number | null;
}

export interface ProposalRow {
  id: number;
  run_id: number;
  created_at: number;
  kind: ProposalKind;
  title: string;
  problem: string;
  evidence: string;
  change_text: string;
  params: string | null;
  target_rule_id: number | null;
  expected_effect: string;
  status: 'proposed' | 'approved' | 'rejected';
  decided_at: number | null;
  decision_note: string | null;
  rule_id: number | null;
}

export interface Turn {
  at: number;
  minute: number;
  speaker: string;
  role: 'host' | 'prospect';
  text: string;
}

const SCHEMA = `
create table if not exists sessions(
  id text primary key, meeting_uuid text, started_at integer, ended_at integer, minutes real,
  call_id text, label text, call_type text, stage text, playbook_title text,
  cue_model text, cue_rate text, rules_version integer not null default 0,
  turns integer, evals integer, shown integer, held_back integer, errors integer,
  final_state text, log_file text, imported_at integer, file_size integer
);
create table if not exists cues(
  session_id text not null, cue_id text not null, at integer, minute real, outcome text,
  type text, headline text, say_this text, why text, playbook_ref text, confidence real,
  trigger text, latency_ms integer, detail text, feedback text, feedback_at integer,
  primary key(session_id, cue_id)
);
create table if not exists notes(id integer primary key, session_id text not null, created_at integer, text text);
create table if not exists rules(
  id integer primary key, created_at integer, kind text, title text, body text, params text,
  status text not null default 'active', proposal_id integer, retired_at integer
);
create table if not exists proposals(
  id integer primary key, run_id integer, created_at integer, kind text, title text, problem text,
  evidence text, change_text text, params text, target_rule_id integer, expected_effect text,
  status text not null default 'proposed', decided_at integer, decision_note text, rule_id integer
);
create table if not exists tuning_runs(
  id integer primary key, created_at integer, trigger text, model text, sessions text,
  summary text, proposals integer, error text
);
create table if not exists decisions(
  id integer primary key, at integer, action text, proposal_id integer, rule_id integer, note text
);
`;

/** Settings a threshold rule may change, and the range each is allowed in. */
export const RATE_LIMITS: Record<keyof RateSettings, [number, number]> = {
  minConfidence: [0.5, 0.95],
  cooldownMs: [4_000, 30_000],
  keywordGapMs: [2_000, 15_000],
  minShownGapMs: [20_000, 300_000],
};

export class Store {
  readonly db: DatabaseSync;

  constructor(
    private dataDir: string,
    private hostName: string,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'coach.db'));
    this.db.exec('pragma journal_mode = wal;');
    this.db.exec(SCHEMA);
  }

  // ---------- learned layer ----------

  /** Increments whenever an approved change starts or stops applying. Stamped on each call so results can be compared before and after. */
  rulesVersion(): number {
    return (this.db.prepare(`select count(*) as n from decisions where action in ('approve', 'retire')`).get() as { n: number }).n;
  }

  activeRules(): RuleRow[] {
    return this.db.prepare(`select * from rules where status = 'active' order by id`).all() as unknown as RuleRow[];
  }

  learned(): Learned {
    const rules = this.activeRules();
    const text = rules
      .filter((r) => r.kind !== 'threshold')
      .map((r) => `## ${r.kind === 'pitfall' ? 'Pitfall' : 'Learned rule'}: ${r.title}\n${r.body}`)
      .join('\n\n');
    const rates: Learned['rates'] = {};
    for (const r of rules.filter((x) => x.kind === 'threshold')) {
      const p = safeJson(r.params) as { cueRate?: CueRate; settings?: Partial<RateSettings> } | null;
      if (!p?.cueRate || !p.settings) continue;
      rates[p.cueRate] = { ...(rates[p.cueRate] ?? {}), ...clampSettings(p.settings) };
    }
    return { version: this.rulesVersion(), text, rates };
  }

  // ---------- sessions ----------

  /** Read a session log into the database. Skips logs where nobody spoke (Zoom's spare stream, a test). */
  importLog(file: string): string | null {
    const parsed = parseSessionLog(file, this.hostName);
    if (!parsed || parsed.turns.length === 0) return null;
    const { session, cues } = parsed;
    const size = fs.statSync(file).size;
    // Ratings given on the review page after the call are kept over whatever the log says.
    const prior = new Map(
      (this.db.prepare(`select cue_id, feedback, feedback_at from cues where session_id = ?`).all(session.id) as { cue_id: string; feedback: string | null; feedback_at: number | null }[]).map((r) => [r.cue_id, r]),
    );
    this.db.exec('begin');
    try {
      this.db
        .prepare(
          `insert or replace into sessions(id, meeting_uuid, started_at, ended_at, minutes, call_id, label, call_type, stage, playbook_title,
            cue_model, cue_rate, rules_version, turns, evals, shown, held_back, errors, final_state, log_file, imported_at, file_size)
           values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          session.id, session.meeting_uuid, session.started_at, session.ended_at, session.minutes, session.call_id, session.label,
          session.call_type, session.stage, session.playbook_title, session.cue_model, session.cue_rate, session.rules_version,
          session.turns, session.evals, session.shown, session.held_back, session.errors, session.final_state, session.log_file, Date.now(), size,
        );
      const ins = this.db.prepare(
        `insert or replace into cues(session_id, cue_id, at, minute, outcome, type, headline, say_this, why, playbook_ref, confidence, trigger, latency_ms, detail, feedback, feedback_at)
         values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const c of cues) {
        const p = prior.get(c.cue_id);
        const fb = p?.feedback_at ? p.feedback : c.feedback;
        ins.run(c.session_id, c.cue_id, c.at, c.minute, c.outcome, c.type, c.headline, c.say_this, c.why, c.playbook_ref, c.confidence, c.trigger, c.latency_ms, c.detail, fb, p?.feedback_at ?? null);
      }
      this.db.exec('commit');
    } catch (err) {
      this.db.exec('rollback');
      throw err;
    }
    return session.id;
  }

  /** Import every session log not yet in the database, or changed since. Safe to run at boot. */
  importAll(skip: Set<string> = new Set()): number {
    if (!fs.existsSync(this.dataDir)) return 0;
    const known = new Map((this.db.prepare(`select log_file, file_size from sessions`).all() as { log_file: string; file_size: number }[]).map((r) => [r.log_file, r.file_size]));
    let n = 0;
    for (const f of fs.readdirSync(this.dataDir).filter((x) => x.endsWith('.jsonl'))) {
      const full = path.join(this.dataDir, f);
      if (skip.has(full)) continue;
      const size = fs.statSync(full).size;
      if (known.get(full) === size) continue;
      try {
        if (this.importLog(full)) n++;
      } catch (err) {
        console.error('import failed', f, String(err).slice(0, 200));
      }
    }
    return n;
  }

  sessions(limit = 100): (SessionRow & { rated: number; good: number; notes: number })[] {
    return this.db
      .prepare(
        `select s.*,
           (select count(*) from cues c where c.session_id = s.id and c.feedback is not null) as rated,
           (select count(*) from cues c where c.session_id = s.id and c.feedback in ('used', 'useful')) as good,
           (select count(*) from notes n where n.session_id = s.id) as notes
         from sessions s order by s.started_at desc limit ?`,
      )
      .all(limit) as unknown as (SessionRow & { rated: number; good: number; notes: number })[];
  }

  session(id: string): SessionRow | null {
    return (this.db.prepare(`select * from sessions where id = ?`).get(id) as unknown as SessionRow) ?? null;
  }

  cues(sessionId: string): CueRow[] {
    return this.db.prepare(`select * from cues where session_id = ? order by at`).all(sessionId) as unknown as CueRow[];
  }

  turns(sessionId: string): Turn[] {
    const s = this.session(sessionId);
    if (!s || !fs.existsSync(s.log_file)) return [];
    return parseSessionLog(s.log_file, this.hostName)?.turns ?? [];
  }

  setFeedback(sessionId: string, cueId: string, label: Feedback | null) {
    const r = this.db.prepare(`update cues set feedback = ?, feedback_at = ? where session_id = ? and cue_id = ?`).run(label, Date.now(), sessionId, cueId);
    return r.changes > 0;
  }

  notes(sessionId: string): { id: number; created_at: number; text: string }[] {
    return this.db.prepare(`select id, created_at, text from notes where session_id = ? order by id`).all(sessionId) as { id: number; created_at: number; text: string }[];
  }

  addNote(sessionId: string, text: string) {
    if (!this.session(sessionId)) return false;
    this.db.prepare(`insert into notes(session_id, created_at, text) values (?,?,?)`).run(sessionId, Date.now(), text.slice(0, 4000));
    return true;
  }

  // ---------- tuning ----------

  lastRun(): { id: number; created_at: number } | null {
    return (this.db.prepare(`select id, created_at from tuning_runs where error is null order by id desc limit 1`).get() as { id: number; created_at: number }) ?? null;
  }

  runs(limit = 20) {
    return this.db.prepare(`select * from tuning_runs order by id desc limit ?`).all(limit) as unknown as { id: number; created_at: number; trigger: string; model: string; sessions: string; summary: string | null; proposals: number; error: string | null }[];
  }

  /** Calls with something to learn from since the last tuning run (or the most recent ones if none). */
  sessionsForTuning(max = 12): SessionRow[] {
    const last = this.lastRun();
    return this.db
      .prepare(`select * from sessions where started_at > ? order by started_at desc limit ?`)
      .all(last ? last.created_at - 14 * 86_400_000 : 0, max) as unknown as SessionRow[];
  }

  newSessionsSinceLastRun(): number {
    const last = this.lastRun();
    return (this.db.prepare(`select count(*) as n from sessions where imported_at > ?`).get(last?.created_at ?? 0) as { n: number }).n;
  }

  recordRun(r: { trigger: string; model: string; sessions: string[]; summary: string | null; proposals: number; error?: string }) {
    const res = this.db
      .prepare(`insert into tuning_runs(created_at, trigger, model, sessions, summary, proposals, error) values (?,?,?,?,?,?,?)`)
      .run(Date.now(), r.trigger, r.model, JSON.stringify(r.sessions), r.summary, r.proposals, r.error ?? null);
    return Number(res.lastInsertRowid);
  }

  addProposal(runId: number, p: { kind: ProposalKind; title: string; problem: string; evidence: string; change: string; params?: unknown; target_rule_id?: number | null; expected_effect: string }) {
    this.db
      .prepare(
        `insert into proposals(run_id, created_at, kind, title, problem, evidence, change_text, params, target_rule_id, expected_effect, status)
         values (?,?,?,?,?,?,?,?,?,?, 'proposed')`,
      )
      .run(runId, Date.now(), p.kind, p.title, p.problem, p.evidence, p.change, p.params ? JSON.stringify(p.params) : null, p.target_rule_id ?? null, p.expected_effect);
  }

  proposals(status?: string): ProposalRow[] {
    return (status
      ? this.db.prepare(`select * from proposals where status = ? order by id desc`).all(status)
      : this.db.prepare(`select * from proposals order by id desc limit 100`).all()) as unknown as ProposalRow[];
  }

  allRules(): RuleRow[] {
    return this.db.prepare(`select * from rules order by id desc`).all() as unknown as RuleRow[];
  }

  decisions(limit = 50) {
    return this.db
      .prepare(
        `select d.*, p.title as proposal_title, r.title as rule_title from decisions d
         left join proposals p on p.id = d.proposal_id left join rules r on r.id = d.rule_id order by d.id desc limit ?`,
      )
      .all(limit) as unknown as { id: number; at: number; action: string; proposal_id: number | null; rule_id: number | null; note: string | null; proposal_title: string | null; rule_title: string | null }[];
  }

  /** Approve or reject a proposal. Approving makes it live for the next call. */
  decide(proposalId: number, action: 'approve' | 'reject', note: string | null): { ok: boolean; error?: string } {
    const p = this.db.prepare(`select * from proposals where id = ?`).get(proposalId) as unknown as ProposalRow | undefined;
    if (!p) return { ok: false, error: 'No such proposal' };
    if (p.status !== 'proposed') return { ok: false, error: `Already ${p.status}` };
    const now = Date.now();
    this.db.exec('begin');
    try {
      let ruleId: number | null = null;
      if (action === 'approve') {
        if (p.kind === 'retire') {
          if (!p.target_rule_id || !this.retireRule(p.target_rule_id, `Retired by proposal ${p.id}`, false)) throw new Error('Target rule not active');
          ruleId = p.target_rule_id;
        } else {
          const params = p.kind === 'threshold' ? validThreshold(safeJson(p.params)) : null;
          if (p.kind === 'threshold' && !params) throw new Error('Threshold change is out of the allowed range');
          const res = this.db
            .prepare(`insert into rules(created_at, kind, title, body, params, status, proposal_id) values (?,?,?,?,?, 'active', ?)`)
            .run(now, p.kind, p.title, p.change_text, params ? JSON.stringify(params) : null, p.id);
          ruleId = Number(res.lastInsertRowid);
        }
      }
      this.db.prepare(`update proposals set status = ?, decided_at = ?, decision_note = ?, rule_id = ? where id = ?`).run(action === 'approve' ? 'approved' : 'rejected', now, note, ruleId, p.id);
      this.db.prepare(`insert into decisions(at, action, proposal_id, rule_id, note) values (?,?,?,?,?)`).run(now, action, p.id, ruleId, note);
      this.db.exec('commit');
      return { ok: true };
    } catch (err) {
      this.db.exec('rollback');
      return { ok: false, error: String((err as Error).message ?? err) };
    }
  }

  /** Stop applying a learned rule. Logged as a decision so the history shows when and why. */
  retireRule(ruleId: number, note: string | null, ownTransaction = true): boolean {
    const r = this.db.prepare(`select status from rules where id = ?`).get(ruleId) as { status: string } | undefined;
    if (!r || r.status !== 'active') return false;
    const run = () => {
      this.db.prepare(`update rules set status = 'retired', retired_at = ? where id = ?`).run(Date.now(), ruleId);
      this.db.prepare(`insert into decisions(at, action, rule_id, note) values (?, 'retire', ?, ?)`).run(Date.now(), ruleId, note);
    };
    if (!ownTransaction) {
      run();
      return true;
    }
    this.db.exec('begin');
    try {
      run();
      this.db.exec('commit');
      return true;
    } catch {
      this.db.exec('rollback');
      return false;
    }
  }

  /** How the coach is doing, grouped by rules version: is each change making it better? */
  metricsByVersion() {
    return this.db
      .prepare(
        `select s.rules_version as version, count(distinct s.id) as calls, round(sum(s.minutes)) as minutes,
           sum(s.shown) as shown,
           round(10.0 * sum(s.shown) / nullif(sum(s.minutes), 0), 2) as per10,
           (select count(*) from cues c join sessions x on x.id = c.session_id where x.rules_version = s.rules_version and c.feedback is not null) as rated,
           (select count(*) from cues c join sessions x on x.id = c.session_id where x.rules_version = s.rules_version and c.feedback in ('used', 'useful')) as good,
           (select count(*) from cues c join sessions x on x.id = c.session_id where x.rules_version = s.rules_version and c.feedback in ('obvious', 'useless')) as bad,
           min(s.started_at) as first_call
         from sessions s group by s.rules_version order by s.rules_version desc`,
      )
      .all() as { version: number; calls: number; minutes: number; shown: number; per10: number | null; rated: number; good: number; bad: number; first_call: number }[];
  }
}

// ---------- helpers ----------

function safeJson(t: string | null | undefined): unknown {
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function clampSettings(s: Partial<RateSettings>): Partial<RateSettings> {
  const out: Partial<RateSettings> = {};
  for (const [k, [lo, hi]] of Object.entries(RATE_LIMITS) as [keyof RateSettings, [number, number]][]) {
    const v = s[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.min(hi, Math.max(lo, v));
  }
  return out;
}

/** A threshold change is only accepted for a real cue rate, known settings, and values inside the allowed range. */
export function validThreshold(p: unknown): { cueRate: CueRate; settings: Partial<RateSettings> } | null {
  const x = p as { cueRate?: string; settings?: Record<string, unknown> } | null;
  if (!x || !['conservative', 'balanced', 'proactive'].includes(x.cueRate ?? '') || !x.settings) return null;
  const settings: Partial<RateSettings> = {};
  for (const [k, v] of Object.entries(x.settings)) {
    const lim = RATE_LIMITS[k as keyof RateSettings];
    if (!lim || typeof v !== 'number' || v < lim[0] || v > lim[1]) return null;
    settings[k as keyof RateSettings] = v;
  }
  return Object.keys(settings).length ? { cueRate: x.cueRate as CueRate, settings } : null;
}

/** Turn one session log (.jsonl) into a session record, its cues, and the transcript. */
export function parseSessionLog(file: string, hostName: string): { session: SessionRow; cues: CueRow[]; turns: Turn[] } | null {
  let lines: Record<string, any>[];
  try {
    lines = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean) as Record<string, any>[];
  } catch {
    return null;
  }
  const start = lines.find((l) => l.kind === 'coach_start');
  if (!start) return null;
  const id = path.basename(file, '.jsonl');
  const startedAt: number = start.receivedAt;
  const minute = (t: number) => Math.round(((t - startedAt) / 60_000) * 10) / 10;
  const host = hostName.toLowerCase().replace(/[^a-z]/g, '');

  const turns: Turn[] = [];
  const cues: CueRow[] = [];
  let bundle: Record<string, any> | null = null;
  let state: CallState | null = null;
  let cueRate: string = start.cueRate;
  let ended: number | null = null;
  let evals = 0;
  let errors = 0;
  let held = 0;
  const feedback = new Map<string, string>();
  let last = startedAt;

  for (const l of lines) {
    last = Math.max(last, l.receivedAt ?? 0);
    switch (l.kind) {
      case 'transcript':
        if (l.text?.trim()) {
          const who = String(l.speaker ?? 'unknown');
          turns.push({ at: l.receivedAt, minute: minute(l.receivedAt), speaker: who, role: who.toLowerCase().replace(/[^a-z]/g, '') === host ? 'host' : 'prospect', text: String(l.text).trim() });
        }
        break;
      case 'coach_bundle':
        if (l.bundle) bundle = l.bundle;
        break;
      case 'call_picked':
        if (bundle) {
          const b: Record<string, any> = bundle;
          bundle = { ...b, callType: l.callType ?? b.callType, stage: l.stage ?? b.stage };
        }
        break;
      case 'coach_state':
        if (l.state) state = l.state;
        break;
      case 'cue_rate':
        cueRate = l.rate;
        break;
      case 'coach_end':
        ended = l.receivedAt;
        break;
      case 'cue_feedback':
        feedback.set(l.cueId, l.label);
        break;
      case 'coach_eval':
        evals++;
        if (l.outcome === 'error' || l.outcome === 'invalid') errors++;
        if (l.cue && ['below_threshold', 'duplicate', 'no_ref'].includes(l.outcome)) {
          held++;
          cues.push(cueRow(id, `h${held}`, l.at, minute(l.at), l.outcome, l.cue, l.triggeredBy, l.latencyMs ?? null, l.detail ?? null));
        }
        break;
      case 'coach_cue':
        if (l.cue) cues.push(cueRow(id, l.cue.id, l.cue.at, minute(l.cue.at), 'shown', l.cue, l.cue.triggeredBy, l.cue.latencyMs ?? null, null));
        break;
    }
  }
  for (const c of cues) {
    const fb = feedback.get(c.cue_id);
    if (fb && (FEEDBACK as string[]).includes(fb)) c.feedback = fb as Feedback;
  }
  const endAt = ended ?? last;
  const safe = id.replace(/^[^_]*_/, '');
  return {
    turns,
    cues,
    session: {
      id,
      meeting_uuid: safe,
      started_at: startedAt,
      ended_at: ended,
      minutes: Math.round(((endAt - startedAt) / 60_000) * 10) / 10,
      call_id: bundle?.callId ?? null,
      label: bundle?.label ?? 'Unknown call',
      call_type: bundle?.callType ?? 'sme_discovery',
      stage: bundle?.stage ?? 'first',
      playbook_title: bundle?.playbookTitle ?? null,
      cue_model: start.cueModel ?? '',
      cue_rate: cueRate,
      rules_version: Number(start.rulesVersion ?? 0),
      turns: turns.length,
      evals,
      shown: cues.filter((c) => c.outcome === 'shown').length,
      held_back: held,
      errors,
      final_state: state ? JSON.stringify(state) : null,
      log_file: file,
    },
  };
}

function cueRow(sessionId: string, cueId: string, at: number, min: number, outcome: string, c: Record<string, any>, trigger: string, latency: number | null, detail: string | null): CueRow {
  return {
    session_id: sessionId,
    cue_id: cueId,
    at,
    minute: min,
    outcome,
    type: c.type ?? '',
    headline: c.headline ?? '',
    say_this: c.say_this ?? '',
    why: c.why ?? '',
    playbook_ref: c.playbook_ref ?? '',
    confidence: Number(c.confidence ?? 0),
    trigger: trigger ?? '',
    latency_ms: latency,
    detail,
    feedback: null,
  };
}
