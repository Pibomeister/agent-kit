"""Correlate exhaustive model traces with completed production fixture checks."""
from collections import Counter
import hashlib
import json
from pathlib import Path
import platform
import subprocess
import sys


def score(rows, field):
    counts = Counter()
    for row in rows:
        observed = row[field]
        expected = row["model_allows"]
        if observed is None:
            counts["inconclusive"] += 1
        elif observed and not expected:
            counts["false_accept"] += 1
        elif expected and not observed:
            counts["false_block"] += 1
        else:
            counts["correct"] += 1
    return {name: counts[name] for name in ("correct", "false_accept", "false_block", "inconclusive")}


def main():
    directory = Path(sys.argv[1])
    data = json.loads((directory / "model.json").read_bytes())
    observed = {}
    for line in (directory / "production.jsonl").read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        if row["fixture"] in observed:
            raise SystemExit(f'duplicate production row {row["fixture"]}')
        observed[row["fixture"]] = row
    rows = []
    for name, model in data["replay_plan"].items():
        received = observed.get(name)
        if received is None:
            raise SystemExit(f"missing production fixture {name}")
        exit_status = received.get("candidate_exit")
        rows.append({**received, **model, "exit_zero_control": None if exit_status is None else exit_status == 0})
    def sha(path):
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()
    files = [
        "src/lifecycle/gate.ts",
        "src/lifecycle/behavior-policy.ts",
        "src/runner/lifecycle-verify.ts",
        "src/runner/structured-result.ts",
        "tests/lifecycle/behavior-policy.test.ts",
        "tools/evidence/record_replay.py",
        "src/runner/core.ts",
        "tools/evidence/admission_pilot.sh",
        "src/runner/observation-oracle.ts",
        "src/lifecycle/protected-command.ts",
        "src/lifecycle/protected-export.ts",
        "src/runner/cli.ts",
        "src/runner/wire.ts",
    ]
    data["implementation_replay"] = {
        "completed": True,
        "matches_model": all(
            row["ship_allowed"] == row["model_allows"]
            and row.get("preflight_allowed", row["model_allows"]) == row["model_allows"]
            for row in rows
        ),
        "fixture": files[4],
        "runner": subprocess.check_output(["bun", "--version"], text=True).strip(),
        "platform": platform.system(),
        "head": subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip() or None,
        "source_sha256": {path: sha(path) for path in files},
        "observations_sha256": sha(directory / "production.jsonl"),
        "replays": rows,
        "unmapped": [
            "The model's round cap and late receipt across rounds have no production witness in this suite.",
            "Wrong-check replay mutates a check binding. It does not run a general policy replacement workflow.",
            "Cancellation is injected at the runner spawn boundary. It does not test host process-tree cancellation.",
        ],
        "corpus": {
            "scope": "Paired deterministic fixtures scored against the model's expected ship eligibility.",
            "control": "Counterfactual exit-zero candidate rule over the same runner observations.",
            "treatment": "Actual interactive or unattended ship result.",
            "exit_zero_control": score(rows, "exit_zero_control"),
            "production_treatment": score(rows, "ship_allowed"),
        },
    }
    ground_truth = {"paired-pass": True, "paired-setup-fail": False}
    matched = [
        {
            "fixture": name,
            "model_allows": expected,
            "legacy_ship": observed[f"observe-{name}"]["ship_allowed"],
            "observe_eligible": observed[f"observe-{name}"]["observed_eligible"],
            "enforce_ship": observed[name]["ship_allowed"],
            "observe_ms": observed[f"observe-{name}"]["elapsed_ms"],
            "enforce_ms": observed[name]["elapsed_ms"],
        }
        for name, expected in ground_truth.items()
    ]
    data["observe_evaluation"] = {
        "scope": "Two deterministic paired fixtures with predeclared expected behavior. Timings cover fixture verification and record handling.",
        "runs": matched,
        "legacy": score(matched, "legacy_ship"),
        "observe": score(matched, "observe_eligible"),
        "enforce": score(matched, "enforce_ship"),
    }
    (directory / "proof.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return 0 if data["completed"] and data["implementation_replay"]["matches_model"] else 1


if __name__ == "__main__":
    sys.exit(main())
