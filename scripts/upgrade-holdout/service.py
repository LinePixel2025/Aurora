"""Public receipt service. No prompts, answer keys or candidate outputs are accepted."""
import hashlib
import json
import os
import re
import socket
import socketserver
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
IDS = json.loads((ROOT / "ids.json").read_text())
SOCKET = Path(os.environ.get("XDG_RUNTIME_DIR", "/run/user/" + str(os.getuid()))) / "aurora-holdout" / "status.sock"


def check(condition):
    if not condition:
        raise ValueError("invalid receipt")


def canonical(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def validate(receipt):
    base = {"ids", "version", "digest", "stage"}
    check(type(receipt) is dict and receipt.get("ids") == IDS)
    check(type(receipt.get("version")) is int and 1 <= receipt["version"] <= 2147483647)
    check(re.fullmatch("[0-9a-f]{64}", receipt["digest"]))
    if receipt["stage"] == "sealed":
        check(set(receipt) == base)
    else:
        check(receipt["stage"] == "scored")
        check(set(receipt) == base | {"baseline", "candidate", "passed", "batchDigest"})
        for k in ("baseline", "candidate"):
            check(re.fullmatch("[0-9a-f]{40}", receipt[k]))
        check(receipt["baseline"] != receipt["candidate"])
        check(re.fullmatch("[0-9a-f]{64}", receipt["batchDigest"]))
        check(set(receipt["passed"]) == {"baseline", "candidate"})
        for result in receipt["passed"].values():
            check(type(result) is int and 0 <= result <= 36)
    return receipt


def verified(path, key):
    check(path.stat().st_size <= 4096 and key.is_file())
    packet = json.loads(path.read_bytes())
    check(set(packet) == {"receipt", "signature"})
    raw = canonical(packet["receipt"])
    signature = bytes.fromhex(packet["signature"])
    check(len(signature) == 64)
    with tempfile.TemporaryDirectory() as tmp:
        data, sig = Path(tmp) / "data", Path(tmp) / "sig"
        data.write_bytes(raw)
        sig.write_bytes(signature)
        subprocess.run(["/usr/bin/openssl", "pkeyutl", "-verify", "-pubin", "-inkey", key,
                        "-rawin", "-in", data, "-sigfile", sig], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    return validate(packet["receipt"])


def status(root):
    key = root / "maintainer.pem"
    seal, score = root / "sealed.json", root / "scored.json"
    result = {"service": "aurora-holdout", "ids": IDS, "stage": "unsealed",
              "keyPinned": key.is_file(), "runs": 0}
    if not seal.exists() and not score.exists():
        return result
    a = verified(seal, key)
    check(a["stage"] == "sealed")
    result.update(a)
    if score.exists():
        b = verified(score, key)
        check(b["stage"] == "scored" and all(b[k] == a[k] for k in ("version", "digest")))
        result.update(stage="scored", runs=72, baseline=b["baseline"], candidate=b["candidate"],
                      passed=b["passed"], batchDigest=b["batchDigest"])
    return result


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            reply = status(ROOT)
        except Exception:
            reply = {"stage": "invalid", "runs": 0}
        try:
            self.request.settimeout(2)
            self.request.sendall(canonical(reply) + b"\n")
        except OSError:
            pass


def query():
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(8)
        client.connect(str(SOCKET))
        data = json.loads(client.makefile("rb").readline(4096))
        print(canonical(data).decode())
        if data.get("stage") not in ("unsealed", "sealed", "scored"):
            raise SystemExit(2)


if __name__ == "__main__":
    if sys.argv[1:] == ["status"]:
        query()
    elif sys.argv[1:] == ["serve"]:
        os.umask(0o077)
        with socketserver.UnixStreamServer(str(SOCKET), Handler) as server:
            server.serve_forever()
    else:
        raise SystemExit("use serve or status")
