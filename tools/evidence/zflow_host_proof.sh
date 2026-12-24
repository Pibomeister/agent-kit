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
# python3, git, and locked dependencies installed. Choose <new-output-directory>
# under root-owned, world-traversable, non-writable (or sticky) ancestors on a
# disk-backed filesystem outside /usr (for example /var/tmp/zflow-host-proof).
#
# Disposable worker and supervisor fixture processes block on FIFOs and exit
# naturally on EOF in the EXIT trap (no process signals are sent). All raw logs
# and receipts are retained under <new-output-directory>, summarized in
# summary.json, and indexed in receipts.sha256.
set -euo pipefail
umask 022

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
while [ "$OUT_ARG" != "/" ] && [ "${OUT_ARG%/}" != "$OUT_ARG" ]; do
  OUT_ARG=${OUT_ARG%/}
done

case "$OUT_ARG" in
  / | /usr | /usr/*) fail_usage 'output directory must sit outside /usr' ;;
esac

if [ -e "$OUT_ARG" ] || [ -L "$OUT_ARG" ]; then
  fail_usage "output directory already exists: $OUT_ARG"
fi

case "$SUPERVISOR_UID" in
  '' | *[!0-9]*) fail_usage "--supervisor-uid must be a non-negative integer, got: $SUPERVISOR_UID" ;;
esac
SUPERVISOR_UID=$((10#$SUPERVISOR_UID))
[ "$SUPERVISOR_UID" -ne 65534 ] || fail_usage '--supervisor-uid must differ from worker UID 65534'

if [ -n "$RESTRICTED_BUN" ]; then
  case "$RESTRICTED_BUN" in
    /*) ;;
    *) fail_usage '--restricted-bun must be an absolute path' ;;
  esac
  [ -f "$RESTRICTED_BUN" ] && [ -x "$RESTRICTED_BUN" ] ||
    fail_usage "--restricted-bun must be an executable regular file: $RESTRICTED_BUN"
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

# Resolve supervisor GID before creating any directories.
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

# Canonicalize, validate every ancestor, and atomically create OUT_CANON
# component-by-component without exist_ok so no raced intermediate directory or
# symlink under a sticky parent (such as /var/tmp) can hijack ownership or /usr.
OUT_CANON=$(realpath -m -- "$OUT_ARG")
case "$OUT_CANON" in
  / | /usr | /usr/*) fail_usage 'output directory must sit outside /usr' ;;
esac
if [ -e "$OUT_CANON" ] || [ -L "$OUT_CANON" ]; then
  fail_usage "output directory already exists: $OUT_CANON"
fi

python3 - "$OUT_CANON" <<'PY' || fail_usage "cannot safely create output directory with root-owned, world-traversable, non-writable (or sticky) ancestors outside /usr: $OUT_CANON"
from __future__ import annotations

import os
import stat
import sys

out_canon = sys.argv[1]
if not os.path.isabs(out_canon) or out_canon in ("/", "/usr") or out_canon.startswith("/usr/"):
    sys.exit(1)


def check_ancestor(path: str, allow_sticky: bool = True) -> None:
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode):
        sys.exit(1)
    if st.st_uid != 0:
        sys.exit(1)
    if (st.st_mode & 0o001) == 0:
        sys.exit(1)
    if (st.st_mode & 0o022) != 0 and not (allow_sticky and (st.st_mode & 0o1000) != 0):
        sys.exit(1)


parts = [p for p in out_canon.split("/") if p]
cur = "/"
check_ancestor(cur, allow_sticky=True)
creating = False
for idx, part in enumerate(parts):
    cur = f"/{part}" if cur == "/" else f"{cur}/{part}"
    is_leaf = idx == len(parts) - 1
    if not creating and os.path.lexists(cur):
        if is_leaf:
            sys.exit(1)
        check_ancestor(cur, allow_sticky=True)
    else:
        creating = True
        try:
            os.mkdir(cur, 0o755)
        except OSError:
            sys.exit(1)
        os.chmod(cur, 0o755)

real = os.path.realpath(out_canon)
if real != out_canon or real in ("/", "/usr") or real.startswith("/usr/"):
    sys.exit(1)

check_ancestor(out_canon, allow_sticky=False)
cur = os.path.dirname(out_canon)
while True:
    check_ancestor(cur, allow_sticky=True)
    parent = os.path.dirname(cur)
    if parent == cur:
        break
    cur = parent
PY

OUT_DIR=$(cd -P -- "$OUT_CANON" && pwd -P)

RUNTIME_BIN="$OUT_DIR/runtime/bin"
TMP_ROOT="$OUT_DIR/tmp"
LOG_DIR="$OUT_DIR/logs"
PROBE_DIR="$OUT_DIR/probe"
PILOT_DIR="$OUT_DIR/admission-pilot"

mkdir -p -- "$RUNTIME_BIN" "$TMP_ROOT" "$LOG_DIR" "$PROBE_DIR"
chmod 00755 -- "$OUT_DIR" "$OUT_DIR/runtime" "$RUNTIME_BIN" "$TMP_ROOT" "$LOG_DIR" "$PROBE_DIR"
chown 0:0 -- "$OUT_DIR" "$OUT_DIR/runtime" "$RUNTIME_BIN" "$TMP_ROOT" "$LOG_DIR" "$PROBE_DIR"

ORIG_BUN=$(command -v bun)
ORIG_BUN_REAL=$(realpath -e -- "$ORIG_BUN")
ORIG_NODE=$(command -v node)
ORIG_NODE_REAL=$(realpath -e -- "$ORIG_NODE")

# Stage root-owned 0755 copies so Bubblewrap can bind /runtime even when the
# caller's bun/node binaries live under a 0750 home directory.
cp -L -- "$ORIG_BUN_REAL" "$RUNTIME_BIN/bun"
chmod 00755 -- "$RUNTIME_BIN/bun"
cp -L -- "$ORIG_NODE_REAL" "$RUNTIME_BIN/node"
chmod 00755 -- "$RUNTIME_BIN/node"
chown -R 0:0 -- "$OUT_DIR/runtime"

# Auto-detect whether Bubblewrap fails to bind the caller's original bun binary
# (for example when it sits under a non-root 0750 home directory).
if [ -z "$RESTRICTED_BUN" ]; then
  if /usr/bin/bwrap \
    --unshare-all --unshare-user --disable-userns --die-with-parent --new-session \
    --cap-drop ALL --clearenv \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --dev /dev --proc /proc --tmpfs /tmp \
    -- /usr/bin/sh -c ':' >/dev/null 2>&1; then
    if ! /usr/bin/bwrap \
      --unshare-all --unshare-user --disable-userns --die-with-parent --new-session \
      --cap-drop ALL --clearenv \
      --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
      --dev /dev --proc /proc --tmpfs /tmp \
      --ro-bind "$ORIG_BUN_REAL" /runtime \
      -- /usr/bin/sh -c ':' >/dev/null 2>&1; then
      RESTRICTED_BUN=$ORIG_BUN
    fi
  fi
fi

export TMPDIR="$TMP_ROOT"
unset FORCE_COLOR CLICOLOR_FORCE
export NO_COLOR=1
ORIG_PATH=$PATH
export PATH="$RUNTIME_BIN:$ORIG_PATH"

FIFO_W65534="$TMP_ROOT/fifo-worker-65534"
FIFO_WNONNP="$TMP_ROOT/fifo-worker-nonnp"
FIFO_S0="$TMP_ROOT/fifo-sup-0"
FIFO_SEXTRA="$TMP_ROOT/fifo-sup-extra"

WORKER_PID=
WORKER_NONNP_PID=
SUP0_PID=
SUP_EXTRA_PID=
FD3_OPEN=false
FD4_OPEN=false
FD5_OPEN=false
FD6_OPEN=false

# shellcheck disable=SC2329 # Invoked indirectly by EXIT trap.
cleanup_fixtures() {
  # Signal natural EOF exit over FIFOs; never send process termination signals.
  exec 7<&- 2>/dev/null || true
  if [ "$FD3_OPEN" = true ]; then
    printf 'done\n' >&3 2>/dev/null || true
    exec 3>&- 2>/dev/null || true
    FD3_OPEN=false
  fi
  if [ "$FD4_OPEN" = true ]; then
    printf 'done\n' >&4 2>/dev/null || true
    exec 4>&- 2>/dev/null || true
    FD4_OPEN=false
  fi
  if [ "$FD5_OPEN" = true ]; then
    printf 'done\n' >&5 2>/dev/null || true
    exec 5>&- 2>/dev/null || true
    FD5_OPEN=false
  fi
  if [ "$FD6_OPEN" = true ]; then
    printf 'done\n' >&6 2>/dev/null || true
    exec 6>&- 2>/dev/null || true
    FD6_OPEN=false
  fi
  if [ -n "$WORKER_PID$WORKER_NONNP_PID$SUP0_PID$SUP_EXTRA_PID" ]; then
    wait \
      ${WORKER_PID:+"$WORKER_PID"} \
      ${WORKER_NONNP_PID:+"$WORKER_NONNP_PID"} \
      ${SUP0_PID:+"$SUP0_PID"} \
      ${SUP_EXTRA_PID:+"$SUP_EXTRA_PID"} 2>/dev/null || true
  fi
  rm -f -- "$FIFO_W65534" "$FIFO_WNONNP" "$FIFO_S0" "$FIFO_SEXTRA" 2>/dev/null || true
}
trap cleanup_fixtures EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkfifo -m 0600 -- "$FIFO_W65534" "$FIFO_WNONNP" "$FIFO_S0"
exec 3<>"$FIFO_W65534"
FD3_OPEN=true
exec 4<>"$FIFO_WNONNP"
FD4_OPEN=true
exec 5<>"$FIFO_S0"
FD5_OPEN=true

if [ "$SUPERVISOR_UID" -ne 0 ]; then
  mkfifo -m 0600 -- "$FIFO_SEXTRA"
  exec 6<>"$FIFO_SEXTRA"
  FD6_OPEN=true
fi

# Open each FIFO's read-only end in the parent before fork so O_RDONLY cannot
# block if cleanup closes write ends early, and close parent control FDs (3..6)
# in every fixture so only the parent holds write ends for natural EOF teardown.
exec 7<"$FIFO_W65534"
/usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs \
  /usr/bin/sh -c 'read _done' <&7 7<&- 3>&- 4>&- 5>&- 6>&- &
WORKER_PID=$!
exec 7<&-

exec 7<"$FIFO_WNONNP"
/usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups \
  /usr/bin/sh -c 'read _done' <&7 7<&- 3>&- 4>&- 5>&- 6>&- &
WORKER_NONNP_PID=$!
exec 7<&-

exec 7<"$FIFO_S0"
/usr/bin/sh -c 'read _done' <&7 7<&- 3>&- 4>&- 5>&- 6>&- &
SUP0_PID=$!
exec 7<&-

if [ "$SUPERVISOR_UID" -ne 0 ]; then
  exec 7<"$FIFO_SEXTRA"
  /usr/bin/setpriv --reuid="$SUPERVISOR_UID" --regid="$SUPERVISOR_GID" --clear-groups \
    /usr/bin/sh -c 'read _done' <&7 7<&- 3>&- 4>&- 5>&- 6>&- &
  SUP_EXTRA_PID=$!
  exec 7<&-
fi

# Wait with a bounded timeout until every fixture finishes setpriv exec.
python3 - "$WORKER_PID" "$WORKER_NONNP_PID" "$SUP0_PID" "$SUP_EXTRA_PID" "$SUPERVISOR_UID" 3>&- 4>&- 5>&- 6>&- <<'PY'
from __future__ import annotations

import sys
import time
from pathlib import Path

worker_pid, nonnp_pid, sup0_pid, sup_extra_pid, sup_uid = sys.argv[1:6]
targets = [
    (worker_pid, "65534", "1"),
    (nonnp_pid, "65534", "0"),
    (sup0_pid, "0", None),
]
if sup_extra_pid:
    targets.append((sup_extra_pid, sup_uid, None))

def ready(pid: str, want_uid: str, want_nnp: str | None) -> bool:
    p = Path(f"/proc/{pid}/status")
    if not p.is_file():
        return False
    fields = {}
    try:
        for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                fields[k.strip()] = v.strip().split()
    except OSError:
        return False
    state = (fields.get("State") or [""])[0]
    if state in ("", "Z", "X"):
        return False
    if fields.get("Uid") != [want_uid, want_uid, want_uid, want_uid]:
        return False
    if want_nnp is not None and fields.get("NoNewPrivs") != [want_nnp]:
        return False
    return True

deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    if all(ready(pid, uid, nnp) for pid, uid, nnp in targets):
        sys.exit(0)
    time.sleep(0.02)

print("zflow_host_proof: fixture processes did not reach expected credentials in time", file=sys.stderr)
sys.exit(1)
PY

grep -E '^(Name|Uid|Gid|NoNewPrivs|CapEff|CapPrm|CapAmb):' "/proc/${WORKER_PID}/status" \
  >"$LOG_DIR/worker-proc-status.log" 3>&- 4>&- 5>&- 6>&-

# 1. Readiness probe positive cases + negative controls
mkdir -m 00755 -- "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid0" "$PROBE_DIR/state-badperm"
chown 65534:65534 -- "$PROBE_DIR/checkout"
chmod 00555 -- "$PROBE_DIR/checkout"
chown 0:0 -- "$PROBE_DIR/state-uid0"
chmod 00700 -- "$PROBE_DIR/state-uid0"
chown 0:0 -- "$PROBE_DIR/state-badperm"
chmod 00755 -- "$PROBE_DIR/state-badperm"

PROBE_UID0_RC=0
sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
  "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid0" "$SUP0_PID" "$WORKER_PID" \
  >"$PROBE_DIR/worker-process-uid0.txt" 2>"$LOG_DIR/probe-uid0.stderr.log" 3>&- 4>&- 5>&- 6>&- || PROBE_UID0_RC=$?
chmod 00600 -- "$PROBE_DIR/worker-process-uid0.txt"

PROBE_EXTRA_RC=-1
if [ "$SUPERVISOR_UID" -ne 0 ]; then
  mkdir -m 00700 -- "$PROBE_DIR/state-uid${SUPERVISOR_UID}"
  chown "${SUPERVISOR_UID}:${SUPERVISOR_GID}" -- "$PROBE_DIR/state-uid${SUPERVISOR_UID}"
  chmod 00700 -- "$PROBE_DIR/state-uid${SUPERVISOR_UID}"
  PROBE_EXTRA_RC=0
  sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
    "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid${SUPERVISOR_UID}" "$SUP_EXTRA_PID" "$WORKER_PID" \
    >"$PROBE_DIR/worker-process-uid${SUPERVISOR_UID}.txt" 2>"$LOG_DIR/probe-uid${SUPERVISOR_UID}.stderr.log" \
    3>&- 4>&- 5>&- 6>&- || PROBE_EXTRA_RC=$?
  chmod 00600 -- "$PROBE_DIR/worker-process-uid${SUPERVISOR_UID}.txt"
fi

PROBE_BADPERM_RC=0
sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
  "$PROBE_DIR/checkout" "$PROBE_DIR/state-badperm" "$SUP0_PID" "$WORKER_PID" \
  >"$LOG_DIR/probe-neg-badperm.stdout.log" 2>"$LOG_DIR/probe-neg-badperm.stderr.log" \
  3>&- 4>&- 5>&- 6>&- || PROBE_BADPERM_RC=$?

PROBE_NONNP_RC=0
sh "$REPO_ROOT/tools/evidence/zflow_readiness_probe.sh" \
  "$PROBE_DIR/checkout" "$PROBE_DIR/state-uid0" "$SUP0_PID" "$WORKER_NONNP_PID" \
  >"$LOG_DIR/probe-neg-nonnp.stdout.log" 2>"$LOG_DIR/probe-neg-nonnp.stderr.log" \
  3>&- 4>&- 5>&- 6>&- || PROBE_NONNP_RC=$?

# 2. Protected command unit/isolation test
PROTECTED_CMD_RC=0
(cd -- "$REPO_ROOT" && SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
  bun test tests/lifecycle/protected-command.test.ts) \
  >"$LOG_DIR/protected-command.log" 2>&1 3>&- 4>&- 5>&- 6>&- || PROTECTED_CMD_RC=$?

# 3. Protected structured obligation matrix (bwrap-readable bun)
BEHAVIOR_POS_RC=0
(cd -- "$REPO_ROOT" && SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
  bun test tests/lifecycle/behavior-policy.test.ts -t "protected structured obligation") \
  >"$LOG_DIR/behavior-policy-protected-positive.log" 2>&1 3>&- 4>&- 5>&- 6>&- || BEHAVIOR_POS_RC=$?

# Optional negative control: restricted-path bun (e.g. under 0750 home directory)
BEHAVIOR_RESTRICTED_RC=-1
if [ -n "$RESTRICTED_BUN" ]; then
  BEHAVIOR_RESTRICTED_RC=0
  (cd -- "$REPO_ROOT" && PATH="$(dirname -- "$RESTRICTED_BUN"):$ORIG_PATH" \
    SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
    "$RESTRICTED_BUN" test tests/lifecycle/behavior-policy.test.ts -t "protected structured obligation") \
    >"$LOG_DIR/behavior-policy-protected-restricted-bun.log" 2>&1 3>&- 4>&- 5>&- 6>&- || BEHAVIOR_RESTRICTED_RC=$?
fi

# 4. Formal admission pilot
PILOT_RC=-1
if [ "$SKIP_PILOT" = false ]; then
  PILOT_RC=0
  (cd -- "$REPO_ROOT" && SUDO_UID=65534 AK_TEST_PROTECTED_WORKER_PID="$WORKER_PID" \
    sh tools/evidence/admission_pilot.sh "$PILOT_DIR") \
    >"$LOG_DIR/admission-pilot.stdout.log" 2>"$LOG_DIR/admission-pilot.stderr.log" \
    3>&- 4>&- 5>&- 6>&- || PILOT_RC=$?
fi

# 5. Write summary.json and receipts.sha256
OVERALL_RC=0
python3 - \
  "$OUT_DIR" "$REPO_ROOT" "$SUPERVISOR_UID" "$RESTRICTED_BUN" "$SKIP_PILOT" \
  "$PROBE_UID0_RC" "$PROBE_EXTRA_RC" "$PROBE_BADPERM_RC" "$PROBE_NONNP_RC" \
  "$PROTECTED_CMD_RC" "$BEHAVIOR_POS_RC" "$BEHAVIOR_RESTRICTED_RC" "$PILOT_RC" \
  3>&- 4>&- 5>&- 6>&- <<'PY' || OVERALL_RC=$?
from __future__ import annotations

import datetime
import hashlib
import json
import platform
import re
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


ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def parse_bun_counts(text: str) -> dict[str, int | None]:
    clean = ANSI_RE.sub("", text)
    counts: dict[str, int | None] = {"pass": None, "fail": None, "skip": 0}
    for num, kind in re.findall(r"^\s*(\d+)\s+(pass|fail|skip)\b", clean, flags=re.MULTILINE):
        counts[kind] = int(num)
    return counts


head = subprocess.run(
    ["git", "-c", f"safe.directory={repo_root}", "-C", str(repo_root), "rev-parse", "HEAD"],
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

badperm_stderr = (out_dir / "logs" / "probe-neg-badperm.stderr.log").read_text(
    encoding="utf-8", errors="replace"
)
nonnp_stderr = (out_dir / "logs" / "probe-neg-nonnp.stderr.log").read_text(
    encoding="utf-8", errors="replace"
)
badperm_reason_ok = "state must be owned by that supervisor with mode 0700" in badperm_stderr
nonnp_reason_ok = "the observed worker launch must disable privilege gain" in nonnp_stderr

protected_cmd_log = (out_dir / "logs" / "protected-command.log").read_text(
    encoding="utf-8", errors="replace"
)
protected_cmd_counts = parse_bun_counts(protected_cmd_log)
protected_cmd_counts_ok = (
    (protected_cmd_counts["pass"] or 0) > 0
    and protected_cmd_counts["fail"] == 0
    and protected_cmd_counts["skip"] == 0
)

pos_log = (out_dir / "logs" / "behavior-policy-protected-positive.log").read_text(
    encoding="utf-8", errors="replace"
)
pos_counts = parse_bun_counts(pos_log)
pos_counts_ok = (
    (pos_counts["pass"] or 0) > 0
    and pos_counts["fail"] == 0
    and pos_counts["skip"] == 0
)

restricted_log_path = out_dir / "logs" / "behavior-policy-protected-restricted-bun.log"
restricted_probe_fail_mentions = 0
restricted_counts = None
restricted_ok = True
if restricted_bun:
    if restricted_log_path.is_file():
        restricted_text = restricted_log_path.read_text(encoding="utf-8", errors="replace")
        restricted_counts = parse_bun_counts(restricted_text)
        restricted_probe_fail_mentions = restricted_text.count(
            "protected command unavailable: Bubblewrap isolation probe failed"
        )
        fail_count = restricted_counts["fail"] or 0
        restricted_ok = (
            behavior_restricted_rc != 0
            and fail_count > 0
            and restricted_counts["skip"] == 0
            and restricted_probe_fail_mentions >= fail_count
        )
    else:
        restricted_ok = False

proof_summary = None
proof_ok = True
if not skip_pilot:
    proof_path = out_dir / "admission-pilot" / "proof.json"
    if proof_path.is_file():
        try:
            proof = json.loads(proof_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            proof = None
        if isinstance(proof, dict):
            impl = proof.get("implementation_replay")
            impl = impl if isinstance(impl, dict) else {}
            replays = impl.get("replays")
            replays_list = replays if isinstance(replays, list) else []
            proof_summary = {
                "completed": proof.get("completed"),
                "implementation_matches_model": impl.get("matches_model"),
                "replays_count": len(replays_list),
                "corpus": impl.get("corpus"),
                "observe_evaluation": proof.get("observe_evaluation"),
            }
            proof_ok = (
                proof.get("completed") is True
                and impl.get("matches_model") is True
                and len(replays_list) > 0
            )
        else:
            proof_ok = False
    else:
        proof_ok = False

ok = (
    probe_uid0_rc == 0
    and (extra_uid == 0 or probe_extra_rc == 0)
    and probe_badperm_rc != 0
    and badperm_reason_ok
    and probe_nonnp_rc != 0
    and nonnp_reason_ok
    and protected_cmd_rc == 0
    and protected_cmd_counts_ok
    and behavior_pos_rc == 0
    and pos_counts_ok
    and restricted_ok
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
        "neg_bad_state_perm_0755_reason_matched": badperm_reason_ok,
        "neg_worker_without_no_new_privs_rc": probe_nonnp_rc,
        "neg_worker_without_no_new_privs_reason_matched": nonnp_reason_ok,
    },
    "protected_isolation": {
        "protected_command_rc": protected_cmd_rc,
        "protected_command_counts": protected_cmd_counts,
        "behavior_policy_bwrap_bun_rc": behavior_pos_rc,
        "behavior_policy_bwrap_bun_counts": pos_counts,
        "bwrap_bun_tail": [
            line for line in pos_log.splitlines() if " pass" in line or " fail" in line
        ][-4:],
        "restricted_bun_path": restricted_bun or None,
        "restricted_bun_rc": behavior_restricted_rc if restricted_bun else None,
        "restricted_bun_counts": restricted_counts,
        "restricted_bun_probe_fail_mentions": restricted_probe_fail_mentions if restricted_bun else None,
    },
    "admission_pilot": {
        "skipped": skip_pilot,
        "rc": None if skip_pilot else pilot_rc,
        "proof_summary": proof_summary,
    },
}

(out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

# Hash only explicit receipt paths (never probe/checkout, runtime, or tmp).
receipt_files: list[Path] = []
summary_path = out_dir / "summary.json"
if summary_path.is_file() and not summary_path.is_symlink():
    receipt_files.append(summary_path)
for root_name in ("logs", "admission-pilot"):
    root = out_dir / root_name
    if root.is_dir() and not root.is_symlink():
        for path in root.rglob("*"):
            if path.is_file() and not path.is_symlink():
                receipt_files.append(path)
probe_root = out_dir / "probe"
if probe_root.is_dir() and not probe_root.is_symlink():
    for path in probe_root.glob("worker-process-*.txt"):
        if path.is_file() and not path.is_symlink():
            receipt_files.append(path)

manifest = []
for path in sorted(receipt_files, key=lambda p: p.relative_to(out_dir).as_posix()):
    rel = path.relative_to(out_dir).as_posix()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    manifest.append(f"{digest}  {rel}")

(out_dir / "receipts.sha256").write_text("\n".join(manifest) + "\n", encoding="utf-8")
print(str(out_dir / "summary.json"))
print(str(out_dir / "receipts.sha256"))
sys.exit(0 if ok else 1)
PY

exit "$OVERALL_RC"
