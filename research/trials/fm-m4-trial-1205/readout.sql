-- FM-M4-TRIAL-1205 fixed readout. Frozen by research/trials/fm-m4-trial-1205/record-v1.md
-- before trial start (2026-12-06T06:00:00Z). Any change to this file after the freeze
-- requires a record-v2.md and marks the affected comparison as a deviation.
--
-- Input: the SQLite database written by normalize.ts (canonical schema there).
-- Run:   sqlite3 -header -column <db> < research/trials/fm-m4-trial-1205/readout.sql
--
-- Trial window (half-open, UTC): [2026-12-06T06:00:00Z, 2026-12-13T06:00:00Z)
--   = Sat Dec 6 00:00:00 CST through Fri Dec 12 23:59:59 CST (CST = UTC-6).
-- Event membership: decisions by asked_at, merges by merged_at, reverts by reverted_at,
-- reopens by answered_at. On a human decision, asked_at is the actual human escalation;
-- council_asked_at preserves earlier council time and never enters human-wait hours.
-- Settled council and unattended-policy decisions also use asked_at for window membership.
-- A settled decision or reopen with answered_at earlier than asked_at is excluded from measures.
-- Wait hours truncate at the window end for asks still unanswered there and round only at output.
-- The public export inventory omits the private source path retained in ledger_exports.
-- Arm is fixed per host for the whole trial; a row whose machine is
-- not on the roster, or whose arm disagrees with the roster, drops out of the measures
-- and appears in the integrity block only.

-- One row per machine-local event id (global repo#number for merges): a later ts replaces the earlier
-- one; ties break on the later rowid (import order). Duplicates never multiply counts.
CREATE TEMP VIEW v_decisions AS
SELECT d.* FROM (SELECT decisions.*, ROW_NUMBER() OVER (PARTITION BY machine, decision_id ORDER BY julianday(ts) DESC, rowid DESC) AS rn FROM decisions) d WHERE d.rn = 1;

CREATE TEMP VIEW v_merges AS
SELECT p.* FROM (SELECT pr_merges.*, ROW_NUMBER() OVER (PARTITION BY pr_id ORDER BY julianday(ts) DESC, rowid DESC) AS rn FROM pr_merges) p WHERE p.rn = 1;

CREATE TEMP VIEW v_reverts AS
SELECT v.* FROM (SELECT reverts.*, ROW_NUMBER() OVER (PARTITION BY machine, revert_id ORDER BY julianday(ts) DESC, rowid DESC) AS rn FROM reverts) v WHERE v.rn = 1;

CREATE TEMP VIEW v_reopens AS
SELECT n.* FROM (SELECT reopens.*, ROW_NUMBER() OVER (PARTITION BY machine, reopen_id ORDER BY julianday(ts) DESC, rowid DESC) AS rn FROM reopens) n WHERE n.rn = 1;

-- Roster-matched populations: machine on the roster and the row's arm equal to the
-- roster's arm for that machine. Everything else stays visible only in the integrity
-- block, so an exclusion is always explainable from the readout itself.
CREATE TEMP VIEW k_decisions AS
SELECT d.* FROM v_decisions d JOIN hosts h ON h.machine = d.machine AND h.arm = d.arm
WHERE d.answered_at IS NULL OR julianday(d.answered_at) >= julianday(d.asked_at);

CREATE TEMP VIEW k_merges AS
SELECT p.* FROM v_merges p JOIN hosts h ON h.machine = p.machine AND h.arm = p.arm;

CREATE TEMP VIEW k_reverts AS
SELECT v.* FROM v_reverts v JOIN hosts h ON h.machine = v.machine AND h.arm = v.arm;

CREATE TEMP VIEW k_reopens AS
SELECT n.* FROM v_reopens n JOIN hosts h ON h.machine = n.machine AND h.arm = n.arm
WHERE n.answered_at IS NULL OR julianday(n.answered_at) >= julianday(n.asked_at);

-- Per-host measures. The roster drives the rows: an enrolled host with no events, or
-- with no ledger export at all, still appears, with zero counts and NULL per-PR rates.
-- human_wait_hours starts at the human escalation in asked_at and truncates an unanswered
-- ask at the window end (the ask still counts in human_asks and unresolved_asks_at_bound).
CREATE TEMP VIEW host_measures AS
SELECT
  h.machine AS machine,
  h.arm AS arm,
  COALESCE(m.merged_prs, 0) AS merged_prs,
  COALESCE(a.human_asks, 0) AS human_asks,
  CASE WHEN COALESCE(m.merged_prs, 0) > 0 THEN ROUND(COALESCE(a.human_asks, 0) * 1.0 / m.merged_prs, 3) END AS asks_per_merged_pr,
  COALESCE(a.human_wait_hours, 0) AS human_wait_hours,
  CASE WHEN COALESCE(m.merged_prs, 0) > 0 THEN COALESCE(a.human_wait_hours, 0) / m.merged_prs END AS wait_hours_per_merged_pr,
  COALESCE(r.reverts, 0) AS reverts,
  CASE WHEN COALESCE(m.merged_prs, 0) > 0 THEN ROUND(COALESCE(r.reverts, 0) * 1.0 / m.merged_prs, 3) END AS reverts_per_merged_pr,
  COALESCE(o.owner_overturns, 0) AS owner_overturns,
  CASE WHEN COALESCE(m.merged_prs, 0) > 0 THEN ROUND(COALESCE(o.owner_overturns, 0) * 1.0 / m.merged_prs, 3) END AS overturns_per_merged_pr,
  COALESCE(c.council_decisions, 0) AS council_decisions,
  COALESCE(u.unattended_decisions, 0) AS unattended_decisions,
  COALESCE(a.unresolved_asks, 0) AS unresolved_asks_at_bound
FROM hosts h
LEFT JOIN (
  SELECT machine, COUNT(*) AS merged_prs FROM k_merges
  WHERE julianday(merged_at) >= julianday('2026-12-06T06:00:00Z') AND julianday(merged_at) < julianday('2026-12-13T06:00:00Z') GROUP BY machine
) m ON m.machine = h.machine
LEFT JOIN (
  SELECT machine, COUNT(*) AS human_asks,
    SUM((MIN(COALESCE(julianday(answered_at), julianday('2026-12-13T06:00:00Z')), julianday('2026-12-13T06:00:00Z')) - julianday(asked_at)) * 24.0) AS human_wait_hours,
    SUM(CASE WHEN answered_at IS NULL OR julianday(answered_at) >= julianday('2026-12-13T06:00:00Z') THEN 1 ELSE 0 END) AS unresolved_asks
  FROM k_decisions
  WHERE chooser = 'human' AND julianday(asked_at) >= julianday('2026-12-06T06:00:00Z') AND julianday(asked_at) < julianday('2026-12-13T06:00:00Z') GROUP BY machine
) a ON a.machine = h.machine
LEFT JOIN (
  SELECT machine, COUNT(*) AS reverts FROM k_reverts
  WHERE julianday(reverted_at) >= julianday('2026-12-06T06:00:00Z') AND julianday(reverted_at) < julianday('2026-12-13T06:00:00Z') GROUP BY machine
) r ON r.machine = h.machine
LEFT JOIN (
  SELECT machine, COUNT(*) AS owner_overturns FROM k_reopens
  WHERE changed_outcome = 1 AND chooser = 'human'
    AND julianday(answered_at) >= julianday('2026-12-06T06:00:00Z') AND julianday(answered_at) < julianday('2026-12-13T06:00:00Z') GROUP BY machine
) o ON o.machine = h.machine
LEFT JOIN (
  SELECT machine, COUNT(*) AS council_decisions FROM k_decisions
  WHERE chooser = 'council' AND answered_at IS NOT NULL
    AND julianday(asked_at) >= julianday('2026-12-06T06:00:00Z') AND julianday(asked_at) < julianday('2026-12-13T06:00:00Z') GROUP BY machine
) c ON c.machine = h.machine
LEFT JOIN (
  SELECT machine, COUNT(*) AS unattended_decisions FROM k_decisions
  WHERE chooser = 'unattended-policy' AND answered_at IS NOT NULL
    AND julianday(asked_at) >= julianday('2026-12-06T06:00:00Z') AND julianday(asked_at) < julianday('2026-12-13T06:00:00Z') GROUP BY machine
) u ON u.machine = h.machine;

SELECT
  machine, arm, merged_prs, human_asks, asks_per_merged_pr,
  ROUND(human_wait_hours, 2) AS human_wait_hours,
  CASE WHEN merged_prs > 0 THEN ROUND(wait_hours_per_merged_pr, 2) END AS wait_hours_per_merged_pr,
  reverts, reverts_per_merged_pr, owner_overturns, overturns_per_merged_pr,
  council_decisions, unattended_decisions, unresolved_asks_at_bound
FROM host_measures ORDER BY arm, machine;

-- Per-arm rollup over the same per-host figures. Pooled rates divide summed numerators
-- by summed denominators; a zero-merge arm keeps raw counts and NULL rates.
SELECT
  arm,
  SUM(merged_prs) AS merged_prs,
  SUM(human_asks) AS human_asks,
  CASE WHEN SUM(merged_prs) > 0 THEN ROUND(SUM(human_asks) * 1.0 / SUM(merged_prs), 3) END AS asks_per_merged_pr,
  ROUND(SUM(human_wait_hours), 2) AS human_wait_hours,
  CASE WHEN SUM(merged_prs) > 0 THEN ROUND(SUM(human_wait_hours) / SUM(merged_prs), 2) END AS wait_hours_per_merged_pr,
  SUM(reverts) AS reverts,
  CASE WHEN SUM(merged_prs) > 0 THEN ROUND(SUM(reverts) * 1.0 / SUM(merged_prs), 3) END AS reverts_per_merged_pr,
  SUM(owner_overturns) AS owner_overturns,
  CASE WHEN SUM(merged_prs) > 0 THEN ROUND(SUM(owner_overturns) * 1.0 / SUM(merged_prs), 3) END AS overturns_per_merged_pr,
  SUM(council_decisions) AS council_decisions,
  SUM(unattended_decisions) AS unattended_decisions,
  SUM(unresolved_asks_at_bound) AS unresolved_asks_at_bound
FROM host_measures GROUP BY arm ORDER BY arm;

-- Integrity block. Read this before trusting the measures above: every count here is a
-- row the measures excluded or collapsed, named by kind. A trustworthy readout shows
-- zeros here apart from duplicates and any genuine protocol deviation.
SELECT
  (SELECT COUNT(*) FROM decisions) - (SELECT COUNT(*) FROM v_decisions) AS duplicate_decision_rows,
  (SELECT COUNT(*) FROM pr_merges) - (SELECT COUNT(*) FROM v_merges) AS duplicate_merge_rows,
  (SELECT COUNT(*) FROM reverts) - (SELECT COUNT(*) FROM v_reverts) AS duplicate_revert_rows,
  (SELECT COUNT(*) FROM reopens) - (SELECT COUNT(*) FROM v_reopens) AS duplicate_reopen_rows,
  (SELECT COUNT(*) FROM v_decisions d JOIN hosts h ON h.machine = d.machine WHERE h.arm <> d.arm)
  + (SELECT COUNT(*) FROM v_merges p JOIN hosts h ON h.machine = p.machine WHERE h.arm <> p.arm)
  + (SELECT COUNT(*) FROM v_reverts v JOIN hosts h ON h.machine = v.machine WHERE h.arm <> v.arm)
  + (SELECT COUNT(*) FROM v_reopens n JOIN hosts h ON h.machine = n.machine WHERE h.arm <> n.arm) AS arm_mismatch_rows,
  (SELECT COUNT(*) FROM v_decisions d LEFT JOIN hosts h ON h.machine = d.machine WHERE h.machine IS NULL)
  + (SELECT COUNT(*) FROM v_merges p LEFT JOIN hosts h ON h.machine = p.machine WHERE h.machine IS NULL)
  + (SELECT COUNT(*) FROM v_reverts v LEFT JOIN hosts h ON h.machine = v.machine WHERE v.machine IS NULL)
  + (SELECT COUNT(*) FROM v_reopens n LEFT JOIN hosts h ON h.machine = n.machine WHERE n.machine IS NULL) AS unknown_machine_rows,
  (SELECT COUNT(*) FROM v_decisions d JOIN hosts h ON h.machine = d.machine AND h.arm = d.arm WHERE julianday(d.asked_at) < julianday('2026-12-06T06:00:00Z') OR julianday(d.asked_at) >= julianday('2026-12-13T06:00:00Z'))
  + (SELECT COUNT(*) FROM v_merges p JOIN hosts h ON h.machine = p.machine AND h.arm = p.arm WHERE julianday(p.merged_at) < julianday('2026-12-06T06:00:00Z') OR julianday(p.merged_at) >= julianday('2026-12-13T06:00:00Z'))
  + (SELECT COUNT(*) FROM v_reverts v JOIN hosts h ON h.machine = v.machine AND h.arm = v.arm WHERE julianday(v.reverted_at) < julianday('2026-12-06T06:00:00Z') OR julianday(v.reverted_at) >= julianday('2026-12-13T06:00:00Z'))
  + (SELECT COUNT(*) FROM v_reopens n JOIN hosts h ON h.machine = n.machine AND h.arm = n.arm WHERE julianday(n.answered_at) < julianday('2026-12-06T06:00:00Z') OR julianday(n.answered_at) >= julianday('2026-12-13T06:00:00Z')) AS outside_window_rows,
  (SELECT COUNT(*) FROM v_decisions WHERE answered_at IS NOT NULL AND julianday(answered_at) < julianday(asked_at))
  + (SELECT COUNT(*) FROM v_reopens WHERE answered_at IS NOT NULL AND julianday(answered_at) < julianday(asked_at)) AS negative_latency_rows,
  (SELECT COUNT(*) FROM v_reopens WHERE answered_at IS NULL) AS unresolved_reopen_rows,
  (SELECT COUNT(*) FROM v_decisions WHERE julianday(asked_at) IS NULL OR (answered_at IS NOT NULL AND julianday(answered_at) IS NULL))
  + (SELECT COUNT(*) FROM v_merges WHERE julianday(merged_at) IS NULL)
  + (SELECT COUNT(*) FROM v_reverts WHERE julianday(reverted_at) IS NULL)
  + (SELECT COUNT(*) FROM v_reopens WHERE answered_at IS NOT NULL AND julianday(answered_at) IS NULL) AS bad_timestamp_rows;

-- Which homes exported a ledger, and how many rows each export carried. A host absent
-- from the --ledger invocation, or whose file was missing, reads present = 0 here.
SELECT machine, rows_imported, present FROM ledger_exports ORDER BY machine;
