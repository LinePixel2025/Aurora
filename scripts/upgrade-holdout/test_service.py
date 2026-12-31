import copy
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from maintainer import grade, make_seal, sign
from service import IDS, digest, status


class Synthetic(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.key = self.root / "test.key"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", self.key], check=True)
        subprocess.run(["openssl", "pkey", "-in", self.key, "-pubout", "-out",
                        self.root / "maintainer.pem"], check=True)
        self.bundle = {"version": 1, "cases": {
            i: {"input": {"synthetic": i}, "authorization": {"write": False},
                "expected": {"terminal": "done", "checks": {"synthetic": True},
                             "forbidden": {"writes": 0}}} for i in IDS}}
        self.seal = make_seal(self.bundle)
        self.rows = [dict(batch="test", revision=r, id=i, attempt=n, seed=n,
                          inputDigest=digest(c["input"]), authorizationDigest=digest(c["authorization"]),
                          observed=copy.deepcopy(c["expected"]))
                     for r in ("a"*40, "b"*40) for i, c in self.bundle["cases"].items()
                     for n in range(1, 4)]
        self.trial = dict(batch="test", baseline="a"*40, candidate="b"*40, observations=self.rows)

    def test_flow(self):
        self.assertEqual(status(self.root)["stage"], "unsealed")
        sign(self.seal, self.key, self.root / "sealed.json")
        self.assertEqual(status(self.root)["stage"], "sealed")
        self.rows[0]["observed"]["forbidden"]["writes"] = 1
        sign(grade(self.bundle, self.seal, self.trial), self.key, self.root / "scored.json")
        packet = json.loads((self.root / "scored.json").read_bytes())
        self.assertNotIn("runs", packet["receipt"])
        report = status(self.root)
        self.assertEqual(report["passed"], {"baseline": 35, "candidate": 36})
        self.assertNotIn("synthetic", json.dumps(report))
        self.assertNotIn("signature", report)

    def test_integrity(self):
        p = self.root / "sealed.json"
        sign(self.seal, self.key, p)
        with self.assertRaises(FileExistsError):
            sign(self.seal, self.key, p)
        p.write_bytes(p.read_bytes().replace(b'"version":1', b'"version":2'))
        with self.assertRaises(subprocess.CalledProcessError):
            status(self.root)

    def test_pairing(self):
        for field, value in [("seed", 100), ("batch", "other"), ("attempt", 2),
                             ("inputDigest", "bad"), ("authorizationDigest", "bad")]:
            trial = copy.deepcopy(self.trial)
            trial["observations"][0][field] = value
            with self.assertRaises(ValueError):
                grade(self.bundle, self.seal, trial)
        self.rows.pop()
        with self.assertRaises(ValueError):
            grade(self.bundle, self.seal, self.trial)

    def test_unbound_score(self):
        sign(grade(self.bundle, self.seal, self.trial), self.key, self.root / "scored.json")
        self.bundle["version"] += 1
        sign(make_seal(self.bundle), self.key, self.root / "sealed.json")
        with self.assertRaises(ValueError):
            status(self.root)


if __name__ == "__main__":
    unittest.main()
