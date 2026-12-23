"""Local only. Emit aggregate metrics, never tracks or individual predictions."""
import csv
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from collections import defaultdict

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'phase3b'))
from data import ROOT, verify, frame_number


def transition(flags):
    edges = [i for i in flags if flags[i] == 1 and flags.get(i-1) == 0]
    if len(edges) != 1 or edges[0] != min(i for i in flags if flags[i]):
        return None
    return edges[0]


def target(flags, edge, fall, t):
    index = t * 23 // 1000 + 1
    if not fall:
        return 0 if flags.get(index) == 0 else None
    if edge and flags.get(index) == 1 and 0 <= t*23 - (edge-1)*1000 < 500*23:
        return 1
    return None


def ratio(a, b):
    return a/b if b else None


def metrics(rows):
    tp, tn, fp, fn, falls, daily, early = [0]*7
    for label, scored, event, edge in rows:
        if not scored:
            falls += label
            daily += 1-label
        elif event is not None:
            tp += label
            fp += 1-label
            early += int(edge is not None and event*23 < (edge-1)*1000)
        else:
            fn += label
            tn += 1-label
    return dict(tp=tp, tn=tn, fp=fp, fn=fn, fallAbstain=falls, adlAbstain=daily,
                conditionalRecall=ratio(tp,tp+fn), specificity=ratio(tn,tn+fp),
                precision=ratio(tp,tp+fp), f1=ratio(2*tp,2*tp+fp+fn),
                overallFallCoverage=ratio(tp,tp+fn+falls), beforeFlag=early)


def replay(scores=None):
    return json.loads(subprocess.check_output(['node', HERE/'windows.js'],
                                              input=json.dumps(scores).encode()))


def main():
    import numpy as np
    import onnxruntime as ort
    from sklearn.linear_model import LogisticRegression
    from sklearn.preprocessing import StandardScaler

    clips = verify(json.loads((ROOT/'tracks.json').read_text()))
    source = ROOT/'keypoints_raw.csv'
    if hashlib.sha256(source.read_bytes()).hexdigest() != 'ec766ee3c8108bacc67ba0fa140f981c0738d71546bfadc54c70ca8209c50ae6':
        raise ValueError('Unexpected CSV')
    labels = defaultdict(dict)
    with source.open() as f:
        for r in csv.DictReader(f):
            key = (int(r['subject'].split('.')[1]), r['action'].replace(' ','').lower())
            idx = frame_number(r['frame_name'])
            if idx in labels[key] or r['is_fall'] not in ('0','1'):
                raise ValueError('Invalid flag')
            labels[key][idx] = int(r['is_fall'])
    bags = replay()
    groups = [[], []]
    info = []
    for clip, bag in zip(clips,bags[:100],strict=True):
        flags = labels[clip['subject'],clip['action'].lower()]
        if set(flags) != {i for i,p in enumerate(clip['points'],1) if p} or max(flags.values()) != clip['label']:
            raise ValueError('Unaligned frame labels')
        edge = transition(flags)
        info.append((clip['split'],clip['label'],edge))
        if clip['split'] == 'train':
            selected = [w['x'] for w in bag if target(flags,edge,clip['label'],w['t']) is not None]
            if selected:
                groups[clip['label']].append(selected)
    ur = json.loads((ROOT.parent/'phase3c/replay.json').read_text())['report']
    info.extend(('URFD',int(c['id'].startswith('fall-')),None) for c in ur)
    if len(info) != 170 or len(bags) != len(info):
        raise ValueError('Incomplete replay')
    count = sum(map(len,groups))
    x,y,weights = [],[],[]
    for label,group in enumerate(groups):
        for batch in group:
            x.extend(batch)
            y.extend([label]*len(batch))
            weights.extend([count/(2*len(group)*len(batch))]*len(batch))
    # Constant imputed columns can yield tiny negative weighted variances.
    varying = np.ptp(x, axis=0) > 0
    x = np.asarray(x)[:, varying]
    scaler = StandardScaler().fit(x,sample_weight=weights)
    model = LogisticRegression(C=1,max_iter=2000).fit(scaler.transform(x),y,sample_weight=weights)
    frozen = (ROOT/'model.onnx').read_bytes()
    reference = json.loads((HERE.parent/'phase3c/results.json').read_text())
    if hashlib.sha256(frozen).hexdigest() != reference['modelDigest']:
        raise ValueError('Unexpected ONNX')
    session = ort.InferenceSession(frozen,providers=['CPUExecutionProvider'])
    scores = []
    for bag in bags:
        if not bag:
            scores.append([[],[]])
            continue
        a = np.asarray([w['x'] for w in bag],dtype=np.float32)
        baseline = session.run(None,{session.get_inputs()[0].name:a})[1][:,1]
        candidate = model.predict_proba(scaler.transform(a[:, varying].astype(float)))[:,1]
        scores.append([baseline.tolist(),candidate.tolist()])
    events = replay(scores)
    report = dict(training=[dict(label=i,clips=len(g),windows=sum(map(len,g))) for i,g in enumerate(groups)],
                  adjacentTransitions=sum(e is not None for _,_,e in info))
    for split in ('validation','test','URFD'):
        report[split] = {}
        for j,name in enumerate(('phase3c','phase3d')):
            rows = [(label,bool(bag),event[j],edge) for (s,label,edge),bag,event in
                    zip(info,bags,events,strict=True) if s == split]
            result = metrics(rows)
            if split == 'URFD':
                result.pop('beforeFlag')
                if not j and any(result[k]!=reference['metrics'][k] for k in ('tp','tn','fp','fn','fallAbstain','adlAbstain')):
                    raise ValueError('Phase 3C replay mismatch')
            report[split][name] = result
    print(json.dumps(report,indent=2,allow_nan=False))


if __name__ == '__main__':
    main()
