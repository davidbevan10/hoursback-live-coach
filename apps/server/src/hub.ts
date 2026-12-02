import type { Config, CueRate } from './config.js';
import { openSessionLog } from './logger.js';
import type { CueModel } from './engine/model.js';
import { CoachSession, summary, type SessionEvent } from './engine/session.js';
import type { CallCandidate, CallStage, CallType, PlaybookBundle, PlaybookSource } from './playbooks/source.js';
import type { CoachEvent } from './sources/types.js';
import type { Feedback, Store } from './store.js';
import path from 'node:path';

type Listener = (event: string, data: unknown) => void;

interface Live {
  streamId: string;
  meetingUuid: string;
  startedAt: number;
  session: CoachSession;
  candidates: CallCandidate[];
  log: ReturnType<typeof openSessionLog>;
  feedback: Record<string, string>;
  stats: Record<string, number>;
  ended: boolean;
  /** The pre-call choices this session was set up with, if any. */
  fromPrep: Prep | null;
  heardSpeech: boolean;
}

type Prep = { callId?: string | null; callType?: CallType; stage?: CallStage; at: number };

const EMPTY_BUNDLE = (callType: CallType = 'sme_discovery'): PlaybookBundle => ({
  callId: null,
  label: 'No booking matched',
  callType,
  stage: 'first',
  prospectPlaybook: null,
  prospectContext: '',
  sector: null,
  warnings: ['No booking matched this call - cues use the generic framework only. Pick the booking on the page.'],
});

/**
 * Owns every live coaching session and fans its events out to the coach page(s).
 * One Zoom stream = one session. The page follows the most recent session.
 */
export class Hub {
  private sessions = new Map<string, Live>();
  private listeners = new Set<Listener>();
  private currentId: string | null = null;
  /**
   * Choices made on the page before the call starts: booking (null = none), call type, stage.
   * Used by the next session that starts within 3 hours.
   */
  private prep: Prep | null = null;
  /**
   * Which pre-call choices each Zoom meeting started with. Zoom often opens two streams for one
   * meeting, and both must get the same booking, not just the first to start.
   */
  private prepByMeeting = new Map<string, Prep>();

  preselectCall(callId: string) {
    this.setPrep({ callId });
  }

  setPrep(p: { callId?: string | null; callType?: CallType; stage?: CallStage }) {
    this.prep = { ...(this.prep ?? {}), ...p, at: Date.now() };
    if (p.callId !== undefined && this.prep) {
      // A new booking resets the type and stage to that booking's own guess unless set again.
      if (p.callType === undefined) delete this.prep.callType;
      if (p.stage === undefined) delete this.prep.stage;
    }
    this.broadcast('snapshot', this.snapshot());
  }

  /** True when a call is live right now (an ended call stays on screen but takes no changes). */
  hasLiveCall() {
    const s = this.current();
    return !!s && !s.ended;
  }

  private freshPrep() {
    return this.prep && Date.now() - this.prep.at < 3 * 60 * 60_000 ? this.prep : null;
  }

  constructor(
    private cfg: Config,
    private models: { cue: CueModel; state: CueModel },
    private playbooks: PlaybookSource | null,
    private store: Store | null = null,
  ) {}

  get activeCount() {
    return [...this.sessions.values()].filter((s) => !s.ended).length;
  }

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn('snapshot', this.snapshot());
    return () => this.listeners.delete(fn);
  }

  private broadcast(event: string, data: unknown) {
    for (const fn of this.listeners) fn(event, data);
  }

  current(): Live | null {
    return this.currentId ? (this.sessions.get(this.currentId) ?? null) : null;
  }

  snapshot() {
    const s = this.current();
    const prep = this.freshPrep();
    const prepOut = prep ? { callId: prep.callId, callType: prep.callType, stage: prep.stage } : null;
    if (!s) return { session: null, cueRate: this.cfg.cueRate, prep: prepOut };
    return {
      session: {
        streamId: s.streamId,
        startedAt: s.startedAt,
        ended: s.ended,
        bundle: summary(s.session.bundle),
        candidates: s.candidates,
        turns: s.session.turns.slice(-40),
        cues: s.session.cues.slice(-10),
        state: s.session.state,
        feedback: s.feedback,
        cueModel: this.models.cue.id,
      },
      cueRate: s.session.cueRate,
      prep: s.ended ? prepOut : null,
    };
  }

  /** Called from the Zoom source. Sets up the session on session_start, feeds it afterwards. */
  handle(streamId: string, e: CoachEvent) {
    if (e.kind === 'session_start') return; // the webhook handler starts the session
    const live = this.sessions.get(streamId);
    if (!live) return;
    live.log.write(e);
    if (e.kind === 'transcript') {
      // Zoom sometimes opens two streams for one meeting. The page follows whichever one is
      // actually carrying the transcript.
      if (this.currentId !== streamId) {
        this.currentId = streamId;
        this.broadcast('snapshot', this.snapshot());
      }
      // The pre-call choices are used up only once someone actually speaks, so a test call or
      // an empty stream doesn't swallow the booking picked for the real call.
      if (!live.heardSpeech) {
        live.heardSpeech = true;
        if (live.fromPrep && this.prep === live.fromPrep) {
          this.prep = null;
          this.broadcast('snapshot', this.snapshot());
        }
      }
      live.session.addUtterance(e.speaker, e.text);
    }
    if (e.kind === 'active_speaker') live.session.noteActiveSpeaker(e.speaker);
    if (e.kind === 'session_stop' || e.kind === 'leave') this.end(streamId);
  }

  async start(streamId: string, meetingUuid: string, bundleOverride?: PlaybookBundle) {
    if (this.sessions.has(streamId)) return;
    const startedAt = Date.now();
    const log = openSessionLog(this.cfg.dataDir, meetingUuid);
    // The session exists straight away so no early utterance is lost; the playbook loads in behind it.
    const bundle =
      bundleOverride ??
      (this.playbooks
        ? { ...EMPTY_BUNDLE(), warnings: ['Loading the playbook for this booking...'] }
        : { ...EMPTY_BUNDLE(), warnings: ['Playbook database not connected (HOURSBACK_DB_URL not set) - generic framework only.'] });

    // What the coach has learned from past reviews applies from the start of each call.
    let learned;
    try {
      learned = this.store?.learned();
    } catch (err) {
      console.error('learned rules unavailable', String(err).slice(0, 200));
    }
    const live: Live = {
      streamId,
      meetingUuid,
      startedAt,
      candidates: [],
      log,
      feedback: {},
      stats: {},
      ended: false,
      fromPrep: null,
      heardSpeech: false,
      session: new CoachSession(bundle, {
        cueModel: this.models.cue,
        stateModel: this.models.state,
        hostName: this.cfg.hostName,
        cueRate: this.cfg.cueRate,
        learned,
        onEvent: (ev) => this.onSessionEvent(streamId, ev),
      }),
    };
    this.sessions.set(streamId, live);
    this.currentId = streamId;
    log.write({ kind: 'coach_start', cueRate: this.cfg.cueRate, cueModel: this.models.cue.id, stateModel: this.models.state.id, rulesVersion: learned?.version ?? 0, learnedRules: learned?.text ? learned.text.split('\n## ').length : 0 });
    this.broadcast('snapshot', this.snapshot());

    if (!bundleOverride && this.playbooks) {
      let loaded: PlaybookBundle;
      try {
        live.candidates = await this.playbooks.candidatesNear(new Date(startedAt));
        const prep = this.prepByMeeting.get(meetingUuid) ?? this.freshPrep();
        if (prep) {
          this.prepByMeeting.set(meetingUuid, prep);
          live.fromPrep = prep;
        }
        // No pick and no booking near the call time: if exactly one booking had a playbook added
        // today, that's almost certainly this call (a follow-up booked outside Cal).
        if (!(prep && prep.callId !== undefined) && live.candidates.length === 0 && this.playbooks.playbooksToday) {
          const today = await this.playbooks.playbooksToday();
          if (today.length === 1) live.candidates = today;
        }
        const chosen = prep && prep.callId !== undefined ? prep.callId : live.candidates[0]?.id;
        loaded = chosen ? await this.playbooks.load(chosen) : EMPTY_BUNDLE();
        if (prep?.callType) loaded = { ...loaded, callType: prep.callType };
        if (prep?.stage) loaded = { ...loaded, stage: prep.stage };
      } catch (err) {
        loaded = { ...EMPTY_BUNDLE(), warnings: [`Could not load playbooks: ${String(err).slice(0, 140)}`] };
      }
      live.session.setBundle(loaded);
      log.write({ kind: 'coach_bundle', bundle: summary(loaded), candidates: live.candidates });
      this.broadcast('snapshot', this.snapshot());
    }
  }

  private onSessionEvent(streamId: string, ev: SessionEvent) {
    const live = this.sessions.get(streamId);
    if (!live) return;
    if (ev.kind !== 'turn') live.log.write({ ...ev, kind: `coach_${ev.kind}` });
    live.stats[ev.kind === 'eval' ? `eval_${ev.outcome}` : ev.kind] = (live.stats[ev.kind === 'eval' ? `eval_${ev.outcome}` : ev.kind] ?? 0) + 1;
    // Operational trace for the Railway logs: outcomes and timings only, never what anyone said.
    if (ev.kind === 'eval') console.log(JSON.stringify({ msg: 'COACH EVAL', streamId, outcome: ev.outcome, trigger: ev.triggeredBy, latencyMs: ev.latencyMs, detail: ev.outcome === 'error' || ev.outcome === 'invalid' ? ev.detail?.slice(0, 200) : undefined }));
    if (streamId === this.currentId) this.broadcast(ev.kind, ev);
  }

  end(streamId: string) {
    const live = this.sessions.get(streamId);
    if (!live || live.ended) return;
    live.ended = true;
    void live.session.settle().finally(() => {
      live.log.write({ kind: 'coach_end', cues: live.session.cues.length, feedback: live.feedback });
      console.log(JSON.stringify({ msg: 'COACH SESSION END', streamId, minutes: +((Date.now() - live.startedAt) / 60000).toFixed(1), stats: live.stats, feedback: Object.values(live.feedback), bundle: live.session.bundle.callId ? 'booking' : 'none' }));
      // File the call for review once the log is on disk. A stream where nobody spoke is skipped.
      return live.log.close().then(() => {
        if (!this.store) return;
        try {
          this.store.importLog(live.log.file);
        } catch (err) {
          console.error('review import failed', String(err).slice(0, 200));
        }
      });
    });
    if (streamId === this.currentId) this.broadcast('ended', { streamId });
    // Keep ended sessions for an hour so the page can still show the last call.
    setTimeout(() => {
      this.sessions.delete(streamId);
      if (![...this.sessions.values()].some((s) => s.meetingUuid === live.meetingUuid)) this.prepByMeeting.delete(live.meetingUuid);
    }, 60 * 60_000).unref();
  }

  feedback(cueId: string, label: string) {
    const live = this.current();
    if (!live) return false;
    live.feedback[cueId] = label;
    live.log.write({ kind: 'cue_feedback', cueId, label });
    // After the call the log is closed, so a late rating goes straight to the review record.
    if (live.ended) this.store?.setFeedback(this.sessionIdOf(live), cueId, label as Feedback);
    this.broadcast('feedback', { cueId, label });
    return true;
  }

  setCueRate(rate: CueRate) {
    const live = this.current();
    if (!live) return false;
    live.session.setCueRate(rate);
    live.log.write({ kind: 'cue_rate', rate });
    this.broadcast('snapshot', this.snapshot());
    return true;
  }

  /** callId undefined = keep the booking; null = "None" picked (generic framework only). */
  async pickCall(callId: string | null | undefined, callType?: CallType, stage?: CallStage) {
    const live = this.current();
    if (!live) return false;
    let bundle = live.session.bundle;
    if (callId === null) bundle = EMPTY_BUNDLE(callType ?? bundle.callType);
    else if (callId && this.playbooks) bundle = await this.playbooks.load(callId);
    if (callType) bundle = { ...bundle, callType };
    if (stage) bundle = { ...bundle, stage };
    // Every live stream of this meeting, in case Zoom moves the transcript to the other one.
    for (const s of this.sessions.values()) if (s.meetingUuid === live.meetingUuid && !s.ended) s.session.setBundle(bundle);
    live.log.write({ kind: 'call_picked', callId, callType: bundle.callType, stage: bundle.stage });
    this.broadcast('snapshot', this.snapshot());
    return true;
  }

  sessionIdOf(live: Live) {
    return path.basename(live.log.file, '.jsonl');
  }

  /** Log files of calls still running, so the boot import leaves them alone. */
  openLogs() {
    return new Set([...this.sessions.values()].filter((s) => !s.ended).map((s) => s.log.file));
  }

  async recentCalls(): Promise<CallCandidate[]> {
    const src = this.playbooks as (PlaybookSource & { recent?: () => Promise<CallCandidate[]> }) | null;
    return src?.recent ? src.recent() : [];
  }
}
