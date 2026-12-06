#!/usr/bin/env bash
# Repeatable ZFlow Linux host proof check for protected Bubblewrap isolation,
# live readiness probing, and the formal admission pilot.
#
# Usage:
#   bash tools/evidence/zflow_host_proof.sh [--supervisor-uid <uid>] [--restricted-bun <path>] [--skip-pilot] <new-output-directory>
#   bash tools/evidence/zflow_host_proof.sh -h | --help
#
# Run from the AgentKit repository root as root (UID 0) on a Linux host with
# /usr/bin/bwrap (root-owned, non-setuid), /usr/bin/setpriv, bun, node,
# python3, git, and locked dependencies installed.
#
# Disposable worker and supervisor fixture processes block on FIFOs and exit
# naturally on EOF in the EXIT trap (no process signals are sent). All raw logs
# and receipts are retained under <new-output-directory>, summarized in
# summary.json, and indexed in receipts.sha256.
set -euo pipefail

usage() {
  sed -n '2,${/^#/!q;p;}' "$0" | sed 's/^# \{0,1\}//'
}

fail_usage() {
  printf 'zflow_host_proof: %s\n' "$1" >&2
  exit 2
}

SUPERVISOR_UID=0
RESTRICTED_BUN=
SKIP_PILOT=false
OUT_ARG=

while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --supervisor-uid)
      [ $# -ge 2 ] || fail_usage '--supervisor-uid requires a numeric UID'
      SUPERVISOR_UID=$2
      shift 2
      ;;
    --restricted-bun)
      [ $# -ge 2 ] || fail_usage '--restricted-bun requires a file path'
      RESTRICTED_BUN=$2
      shift 2
      ;;
    --skip-pilot)
      SKIP_PILOT=true
      shift
      ;;
    --)
      shift
      break
      ;;
    -*)
      fail_usage "unknown option: $1"
      ;;
    *)
      [ -z "$OUT_ARG" ] || fail_usage 'provide exactly one output directory'
      OUT_ARG=$1
      shift
      ;;
  esac
done

if [ $# -gt 0 ]; then
  [ -z "$OUT_ARG" ] && [ $# -eq 1 ] || fail_usage 'provide exactly one output directory'
  OUT_ARG=$1
fi

[ -n "$OUT_ARG" ] || fail_usage 'missing <new-output-directory>'
case "$SUPERVISOR_UID" in
  '' | *[!0-9]*) fail_usage "--supervisor-uid must be a non-negative integer, got: $SUPERVISOR_UID" ;;
esac
[ "$SUPERVISOR_UID" -ne 65534 ] || fail_usage '--supervisor-uid must differ from worker UID 65534'

if [ -n "$RESTRICTED_BUN" ]; then
  case "$RESTRICTED_BUN" in
    /*) ;;
    *) fail_usage '--restricted-bun must be an absolute path' ;;
  esac
  [ -x "$RESTRICTED_BUN" ] || fail_usage "--restricted-bun is not executable: $RESTRICTED_BUN"
fi

[ "$(uname -s)" = Linux ] || fail_usage 'Linux host is required'
[ "$(id -u)" -eq 0 ] || fail_usage 'UID 0 (root) is required to provision disposable UID 65534 fixtures'
[ -x /usr/bin/bwrap ] || fail_usage 'missing /usr/bin/bwrap'
[ -x /usr/bin/setpriv ] || fail_usage 'missing /usr/bin/setpriv'

for tool in bun node python3 git realpath stat; do
  command -v "$tool" >/dev/null 2>&1 || fail_usage "missing required tool on PATH: $tool"
done

REPO_ROOT=$(pwd -P)
for required in \
  tools/evidence/zflow_readiness_probe.sh \
  tools/evidence/admission_pilot.sh \
  tests/lifecycle/protected-command.test.ts \
  tests/lifecycle/behavior-policy.test.ts; do
  [ -f "$REPO_ROOT/$required" ] || fail_usage "run from the AgentKit repository root (missing $required)"
done

if [ -e "$OUT_ARG" ] || [ -L "$OUT_ARG" ]; then
  fail_usage "output directory already exists: $OUT_ARG"
fi

mkdir -p "$(dirname "$OUT_ARG")"
mkdir "$OUT_ARG"
OUT_DIR=$(cd -P "$OUT_ARG" && pwd -P)
case "$OUT_DIR" in
  /usr | /usr/*) fail_usage 'output directory must sit outside /usr' ;;
esac

RUNTIME_BIN="$OUT_DIR/runtime/bin"
TMP_ROOT="$OUT_DIR/tmp"
LOG_DIR="$OUT_DIR/logs"
PROBE_DIR="$OUT_DIR/probe"
PILOT_DIR="$OUT_DIR/admission-pilot"

mkdir -p "$RUNTIME_BIN" "$TMP_ROOT" "$LOG_DIR" "$PROBE_DIR"
chmod 0755 "$OUT_DIR" "$OUT_DIR/runtime" "$RUNTIME_BIN" "$TMP_ROOT" "$LOG_DIR" "$PROBE_DIR"
chown 0:0 "$OUT_DIR" "$OUT_DIR/runtime" "$RUNTIME_BIN" "$TMP_ROOT" "$LOG_DIR" "$PROBE_DIR"

# Resolve supervisor GID if an extra non-root supervisor UID was requested.
SUPERVISOR_GID=0
if [ "$SUPERVISOR_UID" -ne 0 ]; then
  SUPERVISOR_GID=$(python3 - "$SUPERVISOR_UID" <<'PY'
import pwd, sys
try:
    print(pwd.getpwuid(int(sys.argv[1])).pw_gid)
except KeyError:
    sys.exit(1)
PY
  ) || fail_usage "unknown --supervisor-uid: $SUPERVISOR_UID"
fi

ORIG_BUN=$(command -v bun)
ORIG_BUN_REAL=$(realpath -e "$ORIG_BUN")
ORIG_NODE=$(command -v node)
ORIG_NODE_REAL=$(realpath -e "$ORIG_NODE")

# Stage root-owned 0755 copies so Bubblewrap can bind /runtime even when the
# caller's bun/node binaries live under a 0750 home directory.
cp -L "$ORIG_BUN_REAL" "$RUNTIME_BIN/bun"
chmod 0755 "$RUNTIME_BIN/bun"
cp -L "$ORIG_NODE_REAL" "$RUNTIME_BIN/node"
chmod 0755 "$RUNTIME_BIN/node"
chown -R 0:0 "$OUT_DIR/runtime"

# Auto-detect whether the caller's original bun sits behind a non-world-traversable
# ancestor directory (such as a 0750 home directory) for the negative control.
if [ -z "$RESTRICTED_BUN" ]; then
  if python3 - "$ORIG_BUN_REAL" <<'PY'
import os, stat, sys
p = sys.argv[1]
cur = os.path.dirname(p)
restricted = False
while True:
    st = os.stat(cur)
    if (st.st_mode & 0o005) != 0o005:
        restricted = True
        break
    parent = os.path.dirname(cur)
    if parent == cur:
        break
    cur = parent
sys.exit(0 if restricted else 1)
PY
  then
    RESTRICTED_BUN=$ORIG_BUN
  fi
fi

export TMPDIR="$TMP_ROOT"
ORIG_PATH=$PATH
export PATH="$RUNTIME_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

FIFO_W65534="$TMP_ROOT/fifo-worker-65534"
FIFO_WNONNP="$TMP_ROOT/fifo-worker-nonnp"
FIFO_S0="$TMP_ROOT/fifo-sup-0"
FIFO_SEXTRA="$TMP_ROOT/fifo-sup-extra"

mkfifo -m 0644 "$FIFO_W65534" "$FIFO_WNONNP" "$FIFO_S0"
exec 3<>"$FIFO_W65534"
exec 4<>"$FIFO_WNONNP"
exec 5<>"$FIFO_S0"

/usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
  /usr/bin/sh -c 'read _done' <"$FIFO_W65534" &
WORKER_PID=$!

/usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups \
  /usr/bin/sh -c 'read _done' <"$FIFO_WNONNP" &
WORKER_NONNP_PID=$!

/usr/bin/sh -c 'read _done' <"$FIFO_S0" &
SUP0_PID=$!

SUP_EXTRA_PID=
if [ "$SUPERVISOR_UID" -ne 0 ]; then
  mkfifo -m 0644 "$FIFO_SEXTRA"
  exec 6<>"$FIFO_SEXTRA"
  /usr/bin/setpriv --reuid="$SUPERVISOR_UID" --regid="$SUPERVISOR_GID" --clear-groups \
    /usr/bin/sh -c 'read _done' <"$FIFO_SEXTRA" &
  SUP_EXTRA_PID=$!
fi

# shellcheck disable=SC2329 # Invoked indirectly by EXIT trap.
cleanup_fixtures() {
  # Signal natural EOF exit over FIFOs; never send process termination signals.
  printf 'done\n' >&3 2>/dev/null || true
  printf 'done\n' >&4 2>/dev/null || true
  printf 'done\n' >&5 2>/dev/null || true
  if [ -n "$SUP_EXTRA_PID" ]; then
    printf 'done\n' >&6 2>/dev/null || true
    exec 6>&- 2>/dev/null || true
  fi
  exec 3>&- 4>&- 5>&- 2>/dev/null || true
  wait "$WORKER_PID" "$WORKER_NONNP_PID" "$SUP0_PID" ${SUP_EXTRA_PID:+"$SUP_EXTRA_PID"} 2>/dev/null || true
  rm -f "$FIFO_W65534" "$FIFO_WNONNP" "$FIFO_S0" "$FIFO_SEXTRA" 2>/dev/null || true
}
trap cleanup_fixtures EXIT

sleep 0.2
grep -E '^(Name|Uid|Gid|NoNewPrivs|CapEff|CapPrm|CapAmb):' "/proc/${WORKER_PID}/status" \
  >"$LOG_DIR/worker-proc-status.log"

# 1. Readiness probe positive cases + negative controls
mkdir -p "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid0" "$PROBE_DIR/state-badperm"
chown 65534:65534 "$PROBE_DIR/checkout"
chmod 0755 "$PROBE_DIR/checkout"
chown 0:0 "$PROBE_DIR/state-uid0"
chmod 0700 "$PROBE_DIR/state-uid0"
chown 0:0 "$PROBE_DIR/state-badperm"
chmod 0755 "$PROBE_DIR/state-badperm"

PROBE_UID0_RC=0
sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
  "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid0" "$SUP0_PID" "$WORKER_PID" \
  >"$PROBE_DIR/worker-process-uid0.txt" 2>"$LOG_DIR/probe-uid0.stderr.log" || PROBE_UID0_RC=$?
chmod 0600 "$PROBE_DIR/worker-process-uid0.txt"

PROBE_EXTRA_RC=-1
if [ "$SUPERVISOR_UID" -ne 0 ]; then
  mkdir -p "$PROBE_DIR/state-uid${SUPERVISOR_UID}"
  chown "${SUPERVISOR_UID}:${SUPERVISOR_GID}" "$PROBE_DIR/state-uid${SUPERVISOR_UID}"
  chmod 0700 "$PROBE_DIR/state-uid${SUPERVISOR_UID}"
  PROBE_EXTRA_RC=0
  sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
    "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid${SUPERVISOR_UID}" "$SUP_EXTRA_PID" "$WORKER_PID" \
    >"$PROBE_DIR/worker-process-uid${SUPERVISOR_UID}.txt" 2>"$LOG_DIR/probe-uid${SUPERVISOR_UID}.stderr.log" || PROBE_EXTRA_RC=$?
  chmod 0600 "$PROBE_DIR/worker-process-uid${SUPERVISOR_UID}.txt"
fi

PROBE_BADPERM_RC=0
sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
  "$PROBE_DIR/checkout" "$PROBE_DIR/state-badperm" "$SUP0_PID" "$WORKER_PID" \
  >"$LOG_DIR/probe-neg-badperm.stdout.log" 2>"$LOG_DIR/probe-neg-badperm.stderr.log" || PROBE_BADPERM_RC=$?

PROBE_NONNP_RC=0
sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
  "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid0" "$SUP0_PID" "$WORKER_NONNP_PID" \
  >"$LOG_DIR/probe-neg-nonnp.stdout.log" 2>"$LOG_DIR/probe-neg-nonnp.stderr.log" || PROBE_NONNP_RC=$?

# 2. Protected command unit/isolation test
PROTECTED_CMD_RC=0
(cd "$REPO_ROOT" && SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
  bun test tests/lifecycle/protected-command.test.ts) >"$LOG_DIR/protected-command.log" 2>&1 || PROTECTED_CMD_RC=$?

# 3. Protected structured obligation matrix (28/28 bwrap-readable bun)
BEHAVIOR_POS_RC=0
(cd "$REPO_ROOT" && SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
  bun test tests/lifecycle/behavior-policy.test.ts -t "protected structured obligation") \
  >"$LOG_DIR/behavior-policy-protected-positive.log" 2>&1 || BEHAVIOR_POS_RC=$?

# Optional negative control: restricted-path bun (e.g. under 0750 home directory)
BEHAVIOR_RESTRICTED_RC=-1
if [ -n "$RESTRICTED_BUN" ]; then
  BEHAVIOR_RESTRICTED_RC=0
  (cd "$REPO_ROOT" && PATH="$(dirname "$RESTRICTED_BUN"):$ORIG_PATH" \
    SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
    "$RESTRICTED_BUN" test tests/lifecycle/behavior-policy.test.ts -t "protected structured obligation") \
    >"$LOG_DIR/behavior-policy-protected-restricted-bun.log" 2>&1 || BEHAVIOR_RESTRICTED_RC=$?
fi

# 4. Formal admission pilot
PILOT_RC=-1
if [ "$SKIP_PILOT" = false ]; then
  PILOT_RC=0
  (cd "$REPO_ROOT" && SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
    sh tools/evidence/admission_pilot.sh "$PILOT_DIR") \
    >"$LOG_DIR/admission-pilot.stdout.log" 2>"$LOG_DIR/admission-pilot.stderr.log" || PILOT_RC=$?
fi

# 5. Write summary.json and receipts.sha256
OVERALL_RC=0
python3 - \
  "$OUT_DIR" "$REPO_ROOT" "$SUPERVISOR_UID" "$RESTRICTED_BUN" "$SKIP_PILOT" \
  "$PROBE_UID0_RC" "$PROBE_EXTRA_RC" "$PROBE_BADPERM_RC" "$PROBE_NONNP_RC" \
  "$PROTECTED_CMD_RC" "$BEHAVIOR_POS_RC" "$BEHAVIOR_RESTRICTED_RC" "$PILOT_RC" <<'PY' || OVERALL_RC=$?
import datetime
import hashlib
import json
import platform
import subprocess
import sys
from pathlib import Path

out_dir = Path(sys.argv[1])
repo_root = Path(sys.argv[2])
extra_uid = int(sys.argv[3])
restricted_bun = sys.argv[4]
skip_pilot = sys.argv[5] == "true"
(
    probe_uid0_rc,
    probe_extra_rc,
    probe_badperm_rc,
    probe_nonnp_rc,
    protected_cmd_rc,
    behavior_pos_rc,
    behavior_restricted_rc,
    pilot_rc,
) = [int(x) for x in sys.argv[6:14]]

head = subprocess.run(
    ["git", "-C", str(repo_root), "rev-parse", "HEAD"],
    capture_output=True,
    text=True,
    check=False,
).stdout.strip() or None
bwrap_ver = subprocess.run(
    ["/usr/bin/bwrap", "--version"],
    capture_output=True,
    text=True,
    check=False,
).stdout.strip()
bun_ver = subprocess.run(
    [str(out_dir / "runtime" / "bin" / "bun"), "--version"],
    capture_output=True,
    text=True,
    check=False,
).stdout.strip()

pos_log = (out_dir / "logs" / "behavior-policy-protected-positive.log").read_text(
    encoding="utf-8", errors="replace"
)
restricted_log_path = out_dir / "logs" / "behavior-policy-protected-restricted-bun.log"
restricted_unavailable = 0
if restricted_log_path.exists():
    restricted_unavailable = restricted_log_path.read_text(
        encoding="utf-8", errors="replace"
    ).count("protected command unavailable")

proof_summary = None
proof_ok = True
if not skip_pilot:
    proof_path = out_dir / "admission-pilot" / "proof.json"
    if proof_path.exists():
        proof = json.loads(proof_path.read_text(encoding="utf-8"))
        impl = proof.get("implementation_replay", {})
        proof_summary = {
            "completed": proof.get("completed"),
            "implementation_matches_model": impl.get("matches_model"),
            "replays_count": len(impl.get("replays", [])),
            "corpus": impl.get("corpus"),
            "observe_evaluation": proof.get("observe_evaluation"),
        }
        proof_ok = bool(proof.get("completed")) and bool(impl.get("matches_model"))
    else:
        proof_ok = False

ok = (
    probe_uid0_rc == 0
    and (extra_uid == 0 or probe_extra_rc == 0)
    and probe_badperm_rc != 0
    and probe_nonnp_rc != 0
    and protected_cmd_rc == 0
    and behavior_pos_rc == 0
    and (not restricted_bun or (behavior_restricted_rc != 0 and restricted_unavailable > 0))
    and (skip_pilot or (pilot_rc == 0 and proof_ok))
)

summary = {
    "schema": "zflow-host-proof.v1",
    "timestamp_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "ok": ok,
    "head": head,
    "host": {
        "system": platform.system(),
        "release": platform.release(),
        "machine": platform.machine(),
        "bwrap": bwrap_ver,
        "bun": bun_ver,
        "python": platform.python_version(),
    },
    "readiness_probe": {
        "uid0_supervisor_rc": probe_uid0_rc,
        "extra_supervisor_uid": extra_uid if extra_uid != 0 else None,
        "extra_supervisor_rc": probe_extra_rc if extra_uid != 0 else None,
        "neg_bad_state_perm_0755_rc": probe_badperm_rc,
        "neg_worker_without_no_new_privs_rc": probe_nonnp_rc,
    },
    "protected_isolation": {
        "protected_command_rc": protected_cmd_rc,
        "behavior_policy_bwrap_bun_rc": behavior_pos_rc,
        "bwrap_bun_tail": [
            line for line in pos_log.splitlines() if " pass" in line or " fail" in line
        ][-4:],
        "restricted_bun_path": restricted_bun or None,
        "restricted_bun_rc": behavior_restricted_rc if restricted_bun else None,
        "restricted_bun_unavailable_mentions": restricted_unavailable if restricted_bun else None,
    },
    "admission_pilot": {
        "skipped": skip_pilot,
        "rc": None if skip_pilot else pilot_rc,
        "proof_summary": proof_summary,
    },
}

(out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

manifest = []
skip_roots = {"runtime", "tmp"}
for path in sorted(out_dir.rglob("*")):
    if not path.is_file() or path.is_symlink():
        continue
    rel = path.relative_to(out_dir)
    if rel.as_posix() == "receipts.sha256" or rel.parts[0] in skip_roots:
        continue
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    manifest.append(f"{digest}  {rel.as_posix()}")

(out_dir / "receipts.sha256").write_text("\n".join(manifest) + "\n", encoding="utf-8")
print(str(out_dir / "summary.json"))
print(str(out_dir / "receipts.sha256"))
sys.exit(0 if ok else 1)
PY

exit "$OVERALL_RC"
