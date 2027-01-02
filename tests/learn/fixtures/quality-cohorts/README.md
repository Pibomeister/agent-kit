# Quality cohort records with known outcomes

Frozen input for `tests/learn/quality-cohorts.test.ts`. Every id, revision, label and amount is invented.
Each directory holds the three files one install would have under `<config dir>/agent-kit/learn/`. The
figures below were worked out by hand from the lines. The code did not produce them.

`control/` is read for workspace `agent-os`, days 2026-11-02 up to 2026-11-30, as of
2026-12-20T00:00:00Z. Times are UTC; Mexico City is six hours behind.

| Task | Class / risk | Assigned | First accepted | Merged | Minutes | Tokens | Judge calls | USD |
|---|---|---|---|---|---|---|---|---|
| Q-1 | feature / low | 11-02 15:00 | 11-02 19:00 | 11-02 21:00 | 10 | 1000 | 2 | 0.5 |
| Q-2 | feature / low | 11-03 14:00 | 11-03 18:00 | 11-04 20:00 | 0 | 2000 | 3 | 1.0 |
| Q-3 | bugfix / medium | 11-05 12:00 | 11-06 16:00 | 11-06 18:00 | 30 | 1500 + 2500 | 1 + 1 | 0.7 + 0.8 |
| Q-4 | feature / high | 11-09 14:00 | failed | | 20 | 4000 | 4 | 2.0 |
| Q-5 | bugfix / medium | 11-11 20:30 | 11-12 04:30 | | 5 | 1000 | 1 | 0.4 |
| Q-6 | bugfix / low | 11-11 13:00 | 11-11 15:00 | 11-11 16:00 | 5 | 500 | 1 | 0.1 |
| Q-7 | feature / low | 11-20 00:00 | claimed only | | 0 | 800 | 0 | 0.2 |
| Q-8 | feature / low | excluded as `duplicate` | | | | | | |

Q-2 has two pull requests and a second check of one of them on 11-05. Q-3 failed its first evaluation,
was sent back and passed on attempt 2; its defect D-1 (P1) appeared on 11-10 and Q-6 repairs it. Q-5 was
sent back once for a change of scope. `other:linear:Q-1` is another workspace's task, with a P0 defect.

| Measure | By hand |
|---|---|
| Verified volume | Q-1, Q-2, Q-3, Q-5, Q-6: 5 over 28 days = 0.1786. Q-5 falls on 11-11, local time. One (Q-6) is corrective |
| Integrated volume | Q-1, Q-2, Q-3, Q-6: 4 / 28 = 0.1429 |
| Verified, not merged | Q-5, from 11-12 04:30 to 12-20 00:00 = 907.5 h |
| Defect incidence | Q-3 of the 4 merged, all mature: 1 / 4 = 0.25, one P1 incident |
| First-pass acceptance | 6 completed first evaluations, all but Q-3 and Q-4 passed: 4 / 6 = 0.6667. Q-7 has none: 1 missing |
| Rework | Q-3 of 7 submitted: 1 / 7 = 0.1429. Q-5 is a scope change, apart |
| Evidence coverage | 7 / 7 = 1 |
| Attention | 70 min / 5 verified = 14. Only Q-1 states decisions (1) and waiting (5 min): lower bounds, 6 missing |
| Efficiency | 13,300 tokens / 5 = 2660; 13 judge calls / 5 = 2.6; 5.70 USD / 5 = 1.14 |
| Latency | 2, 4, 4, 8, 28 h: median 4, p95 28. Q-7 is outstanding for 720 h |
| Reconciliation | 7 tasks, 8 attempts; 6 accepted, 9 submitted and 8 evaluated revisions; no difference |

`defect-day-12.jsonl` (T14) is appended to the control: defect D-2 (P0, in production) of Q-2 appeared on
11-16 20:00, twelve days after the last merge of Q-2. Its first line is there twice, and a later line
names Q-9 as the repair. Until Q-9 is listed, reconciliation flags it, the link is withheld and the two affected tasks among four recorded integrations give no certain rate.

`candidate-easier/` (T11) is seven low-risk features, every one accepted at once. Against the control's
listed mix (feature/low 3, bugfix/medium 2, feature/high 1, bugfix/low 1, of 7), 4 / 7 = 0.5714 of the
work differs; against its verified mix (2, 2, 0, 1, of 5), 3 / 5 = 0.6. Two of the four integrations were low-risk features, so the integrated mix differs by 0.5. The lost-telemetry candidate is
the control with every line about the failed task, Q-4, taken out of the two telemetry files.
