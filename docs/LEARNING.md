# How the coach learns

The coach improves through a loop David controls. Nothing about how it coaches changes without
his approval, and every change is recorded with when, why and what it did to results.

## The loop

1. **During the call** - tap Used it / Useful / Obvious / Useless on cues. One tap, the main signal.
2. **When the call ends** - the call is filed automatically under **Call reviews**: every cue shown,
   every cue the coach wanted to show but held back (and why), the transcript, final coverage.
   Zoom's silent second stream and test calls where nobody spoke are skipped.
3. **After the call** - open the review, rate any cues not rated live, and write what felt off.
   Notes are the strongest evidence the tuner gets.
4. **Tuning** - the tuner (Sonnet) reads recent reviews, ratings, notes and the HoursBack AI debrief
   for that booking where there is one, and proposes at most four changes. Runs itself on Monday
   mornings when there are new calls, or on demand from the Tuning page.
5. **David decides** - Approve or Reject each proposal on **Tuning**. Approved changes apply from the
   next call, without a deploy. Any active rule can be retired the same way.
6. **Measure** - Tuning shows results grouped by rules version (cues per 10 minutes, share rated
   helpful, share rated obvious or useless), so each change can be judged on what followed it.

## What a change can be

| Kind | What it does | Where it goes |
|---|---|---|
| Coaching rule | When or how to cue, or what to avoid | Added to the prompt grounding as "Learned rule: ..." (citable) |
| Pitfall | A mistake David keeps making, to catch live | Added as "Pitfall: ..." alongside the built-in pitfalls |
| How often it cues | Confidence bar, check frequency, gap between cues, per cue rate | Overrides `CUE_RATES`, within fixed safe ranges |
| Retire | Stops applying a learned rule | Rule marked retired |

Built-in rules (`src/engine/prompt.ts`) and pitfalls (`layer1/pitfalls.md`) stay in git and change by
code review. Learned rules sit on top of them. When a learned rule has proved itself, it can be
folded into the built-in files and retired from the learned layer.

## Where the records live

SQLite at `$DATA_DIR/coach.db` on the Railway volume, beside the raw session logs (`*.jsonl`, the
source the reviews are built from). Tables: `sessions`, `cues`, `notes`, `proposals`, `rules`,
`decisions` (the decision log), `tuning_runs`. It holds what prospects said, so it stays on the
volume: never in git, never copied into the HoursBack database.

Every call is stamped with the rules version it ran on (`rules_version`), which is how before and
after are compared.

## Safety rails

- Proposals apply only after David approves them. Threshold changes outside the allowed ranges
  are refused, even if approved.
- The tuner is told to write patterns only: no prospect names, companies or figures in a rule.
  Prospect speaker names are replaced with PROSPECT before transcripts reach it.
- A rule that makes things worse is one click to retire, and the decision log keeps the history.

## Tests

`npm run -w apps/server learncheck` runs the loop end to end with a fake tuner.
