"""Fetch only the 70 official cam0 MP4 previews for local academic evaluation."""
import concurrent.futures
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1] / ".local"
BASE = "https://fenix.ur.edu.pl/mkepski/ds/"
MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task"
CAP = 200_000_000


def curl(*args):
    return subprocess.check_output(["curl", "-fsS", "--retry", "2", "--max-time", "60", *args])


def inspect(entry):
    headers = curl("-I", entry["url"]).decode("latin1")
    entry["bytes"] = int(re.findall(r"(?im)^content-length: *(\d+)", headers)[-1])
    return entry


def fetch(entry):
    path = ROOT / entry["file"]
    if not path.exists():
        tmp = path.with_suffix(".part")
        curl("--max-filesize", str(entry["bytes"]), "-o", str(tmp), entry["url"])
        if tmp.stat().st_size != entry["bytes"]:
            raise ValueError(path.name)
        tmp.replace(path)
    if path.stat().st_size != entry["bytes"]:
        raise ValueError(path.name)
    entry["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
    return entry


def main():
    ROOT.mkdir(exist_ok=True)
    manifest = ROOT / "manifest.json"
    if manifest.exists():
        raise SystemExit("Existing manifest preserved. Move .local aside for a new acquisition.")
    url = BASE + "uf.html"
    index = curl(url)
    (ROOT / "index.html").write_bytes(index)
    ids = sorted(set(re.findall(r'"\./data/((?:fall|adl)-\d\d)-cam0\.mp4"', index.decode("latin1"))))
    expected = [f"{kind}-{i:02}" for kind, n in [("adl", 40), ("fall", 30)] for i in range(1, n+1)]
    if ids != expected:
        raise ValueError("Official cam0 index changed")
    clips = [dict(id=i, label=i.split("-")[0], participant=None, file=i+"-cam0.mp4",
                  url=BASE+"data/"+i+"-cam0.mp4") for i in ids]
    model = dict(file="lite.task", url=MODEL)
    entries = [model, *clips]
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        list(pool.map(inspect, entries))
        size = sum(e["bytes"] for e in entries)
        print(len(clips), "cam0 sequences, total bytes including model", size, flush=True)
        if size > CAP or sys.argv[1:] != ["--download"]:
            return
        list(pool.map(fetch, entries))
    manifest.write_text(json.dumps(dict(schema=1, source=url, license="CC BY-NC-SA 4.0",
        indexSha256=hashlib.sha256(index).hexdigest(), model=model, clips=clips), indent=2))
    print("Model SHA-256", model["sha256"])


if __name__ == "__main__":
    main()
