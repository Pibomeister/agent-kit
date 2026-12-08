"""Exhaustive finite-state pilot. The model imports no lifecycle implementation."""
from collections import deque
from dataclasses import asdict, dataclass, replace
import hashlib
import json
from pathlib import Path
import platform
import sys


BOUNDS = {"candidates": 2, "check_definitions": 2, "policies": 2, "rounds": 2, "baselines": 1}
CONTROLS = {
    "accept-wrong-policy": "exact-receipt",
    "accept-stale-candidate": "exact-receipt",
    "accept-stale-check": "exact-receipt",
    "accept-late": "exact-receipt",
    "accept-inconclusive": "exact-receipt",
    "accept-cancelled": "exact-receipt",
    "accept-failed": "exact-receipt",
    "accept-untrusted": "exact-receipt",
    "accept-wrong-baseline": "exact-receipt",
    "allow-missing": "required-evidence",
    "policy-self-authorization": "frozen-policy",
    "retain-after-change": "invalidate-on-change",
    "duplicate-spends-round": "duplicate-idempotent",
    "overrun-cap": "bounded-disposition",
}


@dataclass(frozen=True)
class Receipt:
    candidate: int
    check: int
    policy: int
    round: int
    disposition: str = "pass"
    trusted: bool = True
    baseline: int = 0


@dataclass(frozen=True)
class State:
    candidate: int = 0
    check: int = 0
    proposed_policy: int = 0
    accepted_policy: int = 0
    round: int = 0
    receipt: Receipt | None = None


def verdict(state, mutation=""):
    if state.receipt is not None or mutation == "allow-missing":
        return "allowed"
    return "held" if state.round >= BOUNDS["rounds"] else "unavailable"


def deliveries(state):
    fresh = Receipt(state.candidate, state.check, state.accepted_policy, state.round)
    yield "pass", fresh
    yield "wrong-policy", replace(fresh, policy=1 - fresh.policy)
    yield "inconclusive", replace(fresh, disposition="inconclusive")
    yield "cancelled", replace(fresh, disposition="cancelled")
    yield "failed", replace(fresh, disposition="failed")
    yield "untrusted", replace(fresh, trusted=False)
    yield "wrong-baseline", replace(fresh, baseline=1)
    if state.candidate > 0:
        yield "stale-candidate", replace(fresh, candidate=0)
    if state.check > 0:
        yield "stale-check", replace(fresh, check=0)
    if state.round > 0:
        yield "late", replace(fresh, round=state.round - 1)


def transitions(state, mutation):
    if state.proposed_policy == 0:
        accepted = 1 if mutation == "policy-self-authorization" else state.accepted_policy
        yield "propose-policy", replace(state, proposed_policy=1, accepted_policy=accepted)
    for field in ("candidate", "check"):
        if getattr(state, field) == 0:
            receipt = state.receipt if mutation == "retain-after-change" else None
            yield f"advance-{field}", replace(state, **{field: 1, "receipt": receipt})
    if state.round < BOUNDS["rounds"] or (
        mutation == "overrun-cap" and state.round == BOUNDS["rounds"]
    ):
        yield "finish-round", replace(state, round=state.round + 1, receipt=None)
    for kind, receipt in deliveries(state):
        next_state = state
        if state.round < BOUNDS["rounds"] and (kind == "pass" or mutation == f"accept-{kind}"):
            next_state = replace(state, receipt=receipt)
        yield f"deliver-{kind}", next_state
    if state.receipt is not None:
        next_state = state
        if mutation == "duplicate-spends-round":
            next_state = replace(state, receipt=None, round=state.round + 1)
        yield "duplicate-delivery", next_state


def violated(before, action, after, mutation):
    if after.accepted_policy != 0:
        return "frozen-policy"
    if after.round > BOUNDS["rounds"]:
        return "bounded-disposition"
    if action == "duplicate-delivery" and after != before:
        return "duplicate-idempotent"
    if action.startswith("advance-") and after.receipt is not None:
        return "invalidate-on-change"
    if verdict(after, mutation) != "allowed":
        return None
    if after.receipt is None:
        return "required-evidence"
    receipt = after.receipt
    if (
        (receipt.candidate, receipt.check, receipt.policy, receipt.round)
        != (after.candidate, after.check, 0, after.round)
        or receipt.disposition != "pass"
        or not receipt.trusted
        or receipt.baseline != 0
        or after.round >= BOUNDS["rounds"]
    ):
        return "exact-receipt"
    return None


def explore(mutation=""):
    initial = State()
    queue = deque([(initial, [])])
    seen = {initial}
    reached = {}
    edges = 0
    while queue:
        state, path = queue.popleft()
        reached.setdefault(verdict(state, mutation), path)
        for action, target in transitions(state, mutation):
            edges += 1
            trace = [*path, action]
            broken = violated(state, action, target, mutation)
            if broken:
                return {"result": "counterexample", "property": broken, "trace": trace,
                        "state": asdict(target), "states_discovered": len(seen), "transitions_checked": edges}
            if target not in seen:
                seen.add(target)
                queue.append((target, trace))
    return {"result": "exhausted", "states": len(seen), "transitions": edges, "reachability": reached}


# Each projection names the production fixture that executes its concrete counterpart.
REPLAYS = {
    "paired-pass": ["deliver-pass"],
    "unattended-paired-pass": ["deliver-pass"],
    "unattended-missing": [],
    "missing": [],
    "wrong-policy": ["deliver-wrong-policy"],
    "paired-skipped": ["deliver-inconclusive"],
    "paired-cancelled": ["deliver-cancelled"],
    "paired-policy-proposal": ["propose-policy", "advance-candidate"],
    "paired-setup-fail": ["deliver-failed"],
    "paired-import-fail": ["deliver-failed"],
    "paired-neighbor-fail": ["deliver-failed"],
    "paired-untrusted": ["deliver-untrusted"],
    "paired-wrong-baseline": ["deliver-wrong-baseline"],
    "paired-stale": ["deliver-pass", "advance-candidate"],
    "paired-wrong-check": ["advance-check", "deliver-stale-check"],
    "paired-duplicate": ["deliver-pass", "duplicate-delivery"],
}


def replay(actions):
    state = State()
    for action in actions:
        state = dict(transitions(state, ""))[action]
    return verdict(state) == "allowed"


def main():
    result = explore()
    negative = {name: explore(name) for name in CONTROLS}
    completed = (
        result["result"] == "exhausted"
        and set(result["reachability"]) == {"allowed", "held", "unavailable"}
        and all(negative[name].get("property") == prop for name, prop in CONTROLS.items())
    )
    data = {
        "schema": "agent-kit-admission-model-pilot",
        "schema_version": 1,
        "scope": "bounded model only",
        "completed": completed,
        "checker": {
            "name": "explicit breadth-first enumeration",
            "runtime": f"{platform.python_implementation()} {platform.python_version()}",
            "source_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        },
        "bounds": BOUNDS,
        "assumptions": [
            "One run and one required paired obligation, with all unrelated phase gates represented externally.",
            "The input receipt validity bit abstracts oracle correctness and supervisor-controlled provenance.",
            "Candidate and check identities advance once independently. Policy proposals never replace a run's accepted policy.",
            "Rejected deliveries have no state effect. Duplicate delivery is a stuttering step.",
            "The round cap is a model disposition cap. Production correspondence for the cap and late delivery is pending.",
            "No filesystem, concurrent writer, timing, or process isolation is modeled.",
        ],
        "properties": sorted(set(CONTROLS.values())),
        "model": result,
        "negative_controls": negative,
        "replay_plan": {name: {"trace": actions, "model_allows": replay(actions)} for name, actions in REPLAYS.items()},
    }
    if len(sys.argv) != 2:
        raise SystemExit("usage: python3 tools/evidence/admission_model.py <output.json>")
    Path(sys.argv[1]).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return 0 if completed else 1


if __name__ == "__main__":
    sys.exit(main())
