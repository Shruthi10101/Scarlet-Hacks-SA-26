"""Verify the browser against native ONNX on independently sliced offline windows."""
import hashlib
import json
from pathlib import Path

import numpy as np
import onnxruntime as ort

base = Path(__file__).resolve().parents[1] / '.local'
root = base / 'phase3c'
model = (base / 'phase3b/model.onnx').read_bytes()
report = json.loads((root / 'aggregate.json').read_text())
if hashlib.sha256(model).hexdigest() != report['modelDigest']:
    raise ValueError('Unexpected classifier')
data = json.loads((root / 'parity.json').read_text())
x = np.asarray([r['x'] for r in data], dtype=np.float32)
scores = np.asarray([r['score'] for r in data])
session = ort.InferenceSession(model, providers=['CPUExecutionProvider'])
reference = session.run(None, {session.get_inputs()[0].name: x})[1][:, 1]
np.testing.assert_allclose(reference, scores, rtol=0, atol=1e-5)
threshold = report['policy']['enter']
report['parity'] = {
    'windows': len(data),
    'maxAbsoluteError': float(np.max(np.abs(reference - scores))),
    'thresholdDisagreements': int(np.sum((reference >= threshold) != (scores >= threshold))),
}
print(json.dumps(report, indent=2, allow_nan=False))
