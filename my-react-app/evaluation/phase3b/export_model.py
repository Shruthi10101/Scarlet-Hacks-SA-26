"""Validation-only conversion. Input is the imputed feature vector."""
import json
import numpy as np
import onnx
import onnxruntime as ort
from data import ROOT


def export(model,name,x,columns,medians):
    if name=='xgboost':
        from onnxmltools import convert_xgboost
        from onnxmltools.convert.common.data_types import FloatTensorType
        graph=convert_xgboost(model,initial_types=[('features',FloatTensorType([None,x.shape[1]]))],target_opset=15)
    else:
        from skl2onnx import to_onnx
        graph=to_onnx(model,x[:1],target_opset=15,options={'zipmap':False})
    onnx.checker.check_model(graph)
    data=graph.SerializeToString()
    session=ort.InferenceSession(data,providers=['CPUExecutionProvider'])
    expected=model.predict_proba(x)[:,1]
    output=session.run(None,{session.get_inputs()[0].name:x})[1][:,1]
    np.testing.assert_allclose(output,expected,atol=1e-5,rtol=0)
    (ROOT/'model.onnx').write_bytes(data)
    (ROOT/'parity.json').write_text(json.dumps(dict(model=name,x=x.tolist(),expected=expected.tolist(),
        offlineError=float(np.max(np.abs(output-expected))),columns=columns,medians=medians.tolist())))
    print('ONNX bytes',len(data))
