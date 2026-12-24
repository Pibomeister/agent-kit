#!/bin/sh
# Read-only host preflight for an isolated ZFlow pilot. Run in its Linux execution host.
set -eu
deny() { printf 'ZFlow readiness unavailable: %s\n' "$*" >&2; exit 1; }
[ "$#" -eq 4 ] || deny "usage: $0 <checkout> <private-state> <supervisor-pid> <worker-pid>"
[ "$(id -u)" = 0 ] || deny "the account probe requires a privileged Linux operator to drop to the observed worker identity"
[ -x /usr/bin/setpriv ] || deny "missing /usr/bin/setpriv"
[ -x /usr/bin/bwrap ] || deny "missing /usr/bin/bwrap"
checkout=$(realpath -e "$1") || deny "checkout is unavailable"
state=$(realpath -e "$2") || deny "private state is unavailable"
case "$3:$4" in *[!0-9:]* | :* | *:) deny "provide two live Linux process IDs";; esac
supervisor="/proc/$3/status"
worker="/proc/$4/status"
[ -r "$supervisor" ] && [ -r "$worker" ] || deny "both processes must be visible in this PID namespace"
field() { awk -v k="$2:" '$1 == k {print $3}' "$1"; }
supervisor_uid=$(field "$supervisor" Uid)
worker_uid=$(field "$worker" Uid)
worker_gid=$(field "$worker" Gid)
[ -n "$supervisor_uid" ] && [ -n "$worker_gid" ] && [ -n "$worker_uid" ] ||
  deny "could not read live Linux credentials"
[ "$worker_uid" != 0 ] && [ "$worker_uid" != "$supervisor_uid" ] ||
  deny "the worker needs a separate unprivileged Linux account"
awk '$1 == "NoNewPrivs:" && $2 == 1 {safe=1} END {exit !safe}' "$worker" ||
  deny "the observed worker launch must disable privilege gain"
awk -v uid="$worker_uid" '$1 == "Uid:" && $2 == uid && $3 == uid && $4 == uid && $5 == uid {safe=1} END {exit !safe}' "$worker" ||
  deny "worker real, effective, saved and filesystem identities differ"
worker_pid="$4"
start=$(sed 's/^[^(]*(.*) //' "/proc/$worker_pid/stat" | awk '{print $20}')
[ -n "$start" ] || deny "worker start time is unavailable"
for capability in CapEff CapPrm CapAmb; do
  awk -v k="$capability:" '$1 == k && $2 ~ /^0+$/ {safe=1} END {exit !safe}' "$worker" ||
    deny "the observed worker has a privileged capability set"
done
[ "$(stat -c %u "$checkout")" = "$worker_uid" ] || deny "checkout ownership differs from the live worker"
[ "$(stat -c '%u:%a' "$state")" = "$supervisor_uid:700" ] ||
  deny "state must be owned by that supervisor with mode 0700"
[ "$(stat -Lc %u /usr/bin/bwrap)" = 0 ] || deny "Bubblewrap must be root-owned"
mode=$(stat -Lc %a /usr/bin/bwrap)
[ "$((0$mode & 06022))" = 0 ] || deny "Bubblewrap is privileged or writable by other users"
groups=$(awk '$1 == "Groups:" {for (i=2;i<=NF;i++) printf "%s%s", i==2 ? "" : ",", $i}' "$worker")
if [ -n "$groups" ]; then
  set -- --groups "$groups"
else
  set -- --clear-groups
fi
/usr/bin/setpriv --reuid "$worker_uid" --regid "$worker_gid" "$@" /usr/bin/sh -c '
  test -r "$1" && test -x "$1" && ! test -r "$2" && ! test -w "$2" && ! test -x "$2"
' probe "$checkout" "$state" || deny "worker DAC access does not match the isolated layout"
/usr/bin/setpriv --reuid "$supervisor_uid" --regid "$(field "$supervisor" Gid)" --clear-groups /usr/bin/bwrap \
  --unshare-all --unshare-user --disable-userns --die-with-parent --new-session --cap-drop ALL \
  --clearenv --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --dev /dev --proc /proc --tmpfs /tmp -- /usr/bin/sh -c 'test ! -e "$1" && test ! -e "$2"' probe "$state" "$checkout" ||
  deny "supervisor cannot create the required isolated namespaces"
printf 'ZFlow isolated readiness probe passed for worker uid %s and supervisor uid %s\n' "$worker_uid" "$supervisor_uid" >&2
printf '%s %s\n' "$worker_pid" "$start"
