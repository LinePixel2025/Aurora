"""Run only on the independent maintainer's machine with normalized observations."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from service import IDS, canonical, check, digest, validate, verified


def make_seal(bundle):
    check(set(bundle) == {"version", "cases"})
    check(set(bundle["cases"]) == set(IDS))
    for case in bundle["cases"].values():
        check(set(case) == {"input", "authorization", "expected"})
        check(all(type(v) is dict and v for v in case.values()))
        check({"terminal", "checks", "forbidden"} == set(case["expected"]))
        check(type(case["expected"]["terminal"]) is str and case["expected"]["terminal"])
        for field in ("checks", "forbidden"):
            values = case["expected"][field]
            check(type(values) is dict and values)
            check(all(v is True if field == "checks" else type(v) is int and v == 0
                      for v in values.values()))
    check(len({digest(c["input"]) for c in bundle["cases"].values()}) == len(IDS))
    return validate(dict(ids=IDS, version=bundle["version"], digest=digest(bundle), stage="sealed"))


def grade(bundle, seal, trial):
    check(make_seal(bundle) == seal)
    check(set(trial) == {"baseline", "candidate", "observations", "batch"})
    check(type(trial["batch"]) is str and trial["batch"])
    outcomes = {}
    seeds = {}
    for row in trial["observations"]:
        check(set(row) == {"batch", "revision", "id", "attempt", "seed", "inputDigest",
                          "authorizationDigest", "observed"})
        check(row["batch"] == trial["batch"])
        case = bundle["cases"][row["id"]]
        check(row["inputDigest"] == digest(case["input"]))
        check(row["authorizationDigest"] == digest(case["authorization"]))
        check(type(row["attempt"]) is int and row["attempt"] in range(1, 4))
        check(type(row["seed"]) is int)
        pair = (row["id"], row["attempt"])
        check(seeds.setdefault(pair, row["seed"]) == row["seed"])
        key = (row["revision"], *pair)
        check(key not in outcomes)
        outcomes[key] = canonical(row["observed"]) == canonical(case["expected"])
    check(len(outcomes) == 72)
    runs = [outcomes[(trial[side], i, n)] for side in ("baseline", "candidate")
            for i in IDS for n in range(1, 4)]
    return validate(dict(seal, stage="scored", baseline=trial["baseline"],
                         candidate=trial["candidate"], batchDigest=digest(trial),
                         passed={"baseline": sum(runs[:36]), "candidate": sum(runs[36:])}))


def sign(receipt, private, output):
    with tempfile.TemporaryDirectory() as tmp:
        data = Path(tmp) / "receipt"
        data.write_bytes(canonical(receipt))
        sig = subprocess.check_output(["/usr/bin/openssl", "pkeyutl", "-sign", "-rawin",
                                       "-inkey", private, "-in", data])
    check(len(sig) == 64)
    with output.open("xb") as f:
        f.write(canonical(dict(receipt=receipt, signature=sig.hex())))


def main(args):
    mode, bundle_path, private, output, *rest = args
    bundle = json.loads(Path(bundle_path).read_bytes())
    if mode == "seal" and not rest:
        result = make_seal(bundle)
    elif mode == "score" and len(rest) == 3:
        seal, public, observations = map(Path, rest)
        result = grade(bundle, verified(seal, public), json.loads(observations.read_bytes()))
    else:
        raise ValueError()
    sign(result, private, Path(output))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:
        raise SystemExit("rejected; no valid receipt issued")
