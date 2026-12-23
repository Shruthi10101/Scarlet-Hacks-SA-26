"""Aggregate-only output. Never publish parity data, the model or per-clip records."""
import hashlib
import json
from data import ROOT, SPLITS


def read(name):
    return json.loads((ROOT / (name + ".json")).read_text())


def report():
    selection = read("validation")
    lock = selection["lock"]
    if lock != read("lock") or lock["model"] != read("edge")["model"]:
        raise ValueError("Inconsistent runs")
    features = read("features")
    availability = {}
    for part in SPLITS:
        clips = [r for r in features["rows"] if r["split"] == part]
        availability[part] = {
            "clips": len(clips),
            "frames": sum(r["frames"] for r in clips),
            "detected": sum(r["valid"] for r in clips),
            "temporalAccepted": sum(r["accepted"] for r in clips),
        }
    return {
        "study": "CAUCAFall keypoints, internal participant holdout only",
        "source": read("manifest")["csv"],
        "csvSha256": read("manifest")["csvSha"],
        "seed": lock["seed"],
        "features": features["names"],
        "availability": availability,
        "selected": lock["model"],
        "thresholds": lock["thresholds"],
        "validation": selection["metrics"],
        "validationUnion": selection["unionCheck"],
        "hybridSelected": lock["hybrid"],
        "test": read("test"),
        "browser": read("edge"),
        "modelSha256": hashlib.sha256((ROOT / "model.onnx").read_bytes()).hexdigest(),
    }


if __name__ == "__main__":
    print(json.dumps(report(), indent=2, allow_nan=False))
