"""Select on validation, then run the locked test as a separate operation."""
import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from data import ROOT, SPLITS, verify

SEED = 20261223
HERE = Path(__file__).resolve().parent


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def wilson(k,n):
    if not n:
        return None
    z=1.95996398454
    center=(k+z*z/2)/(n+z*z)
    radius=z*math.sqrt(k*(n-k)/n+z*z/4)/(n+z*z)
    return [max(0,center-radius),min(1,center+radius)]


def metrics(y,pred,prob=None):
    counts = [sum(int(t==a and p==b) for t,p in zip(y,pred,strict=True))
              for a,b in [(1,1),(0,0),(0,1),(1,0)]]
    tp,tn,fp,fn=counts
    def ratio(a,b):
        return a/b if b else None
    result=dict(tp=tp,tn=tn,fp=fp,fn=fn,evaluated=sum(counts),abstained=len(y)-sum(counts),
                f1=ratio(2*tp,2*tp+fp+fn),f2=ratio(5*tp,5*tp+4*fn+fp),wilson95={})
    for key,a,b in [('precision',tp,tp+fp),('recall',tp,tp+fn),('specificity',tn,tn+fp)]:
        result[key]=ratio(a,b)
        result['wilson95'][key]=wilson(a,b)
    if prob is not None:
        pairs=[(t,p) for t,p in zip(y,prob,strict=True) if p is not None]
        result['averagePrecision']=float(average_precision_score(*zip(*pairs))) if pairs and any(t for t,_ in pairs) else None
    return result


def decision(scores,threshold):
    return [None if p is None else int(p>=threshold) for p in scores]


def choose(y,probs):
    options=[]
    for name,scores in probs.items():
        for step in range(20,81,5):
            t=step/100
            m=metrics(y,decision(scores,t))
            if (m['specificity'] or 0)>=0.8:
                options.append(((m['f2'] or 0,m['specificity'],-abs(step-50)),name,t))
    if not options:
        raise ValueError('No validation threshold met the specificity floor')
    return max(options,key=lambda x:x[0])[1:]


def partition(rows):
    verify(rows)
    parts={k:[r for r in rows if r['split']==k] for k in SPLITS}
    for key,part in parts.items():
        if {r['subject'] for r in part}!=set(SPLITS[key]):
            raise ValueError('Unexpected subjects')
    return parts


def fit(train):
    from xgboost import XGBClassifier
    keep=[r for r in train if r['x'] is not None]
    x=np.array([r['x'] for r in keep],dtype=np.float32)
    y=np.array([r['label'] for r in keep])
    if len(set(y))!=2:
        raise ValueError('Missing training class')
    models={
        'logistic':make_pipeline(StandardScaler(), LogisticRegression(class_weight='balanced',C=1,
                                   max_iter=2000,random_state=SEED)),
        'forest':RandomForestClassifier(n_estimators=200,max_depth=5,min_samples_leaf=2,
                       class_weight='balanced',random_state=SEED,n_jobs=1),
        'xgboost':XGBClassifier(n_estimators=80,max_depth=2,learning_rate=.05,n_jobs=1,
                       scale_pos_weight=float((y==0).sum()/y.sum()),random_state=SEED),
    }
    imputer=SimpleImputer(strategy='median',keep_empty_features=True)
    x=imputer.fit_transform(x)
    for model in models.values():
        model.fit(x,y)
    return imputer,models


def score(part,imputer,models):
    valid=[r for r in part if r['x'] is not None]
    x=imputer.transform(np.array([r['x'] for r in valid],dtype=np.float32))
    probs={}
    for k,m in models.items():
        it=iter(m.predict_proba(x)[:,1].tolist())
        probs[k]=[next(it) if r['x'] is not None else None for r in part]
    return probs,x


def union(a,b):
    return [1 if x or y else (None if x is None and y is None else 0) for x,y in zip(a,b,strict=True)]


def evaluate(part,probs,lock):
    y=[r['label'] for r in part]
    predictions={k:[r[k] for r in part] for k in ('original','temporal')}
    for k,scores in probs.items():
        predictions[k]=decision(scores,lock['thresholds'][k])
    if lock['hybrid']:
        predictions['hybrid']=union(predictions[lock['model']],predictions['temporal'])
    return {k:metrics(y,p,probs.get(k)) for k,p in predictions.items()},predictions


def main(stage):
    source=ROOT/'features.json'
    dataset=json.loads(source.read_text())
    parts=partition(dataset['rows'])
    imputer,models=fit(parts['train'])
    validation=parts['validation']
    probs,x=score(validation,imputer,models)
    y=[r['label'] for r in validation]
    name,_=choose(y,probs)
    thresholds={k:choose(y,{k:v})[1] for k,v in probs.items()}
    base=decision(probs[name],thresholds[name])
    a=metrics(y,base)
    b=metrics(y,union(base,[r['temporal'] for r in validation]))
    hybrid=b['recall']>a['recall'] and b['specificity']>=.8 and b['f2']>a['f2']
    lock=dict(seed=SEED,model=name,thresholds=thresholds,hybrid=hybrid,
              featuresHash=digest(source),trainerHash=digest(Path(__file__)))
    path=ROOT/'lock.json'
    if stage=='select':
        report,_=evaluate(validation,probs,lock)
        path.write_text(json.dumps(lock,indent=2))
        (ROOT/'validation.json').write_text(json.dumps(dict(lock=lock,metrics=report,unionCheck=b),indent=2))
        print(lock)
        print({k:(m['tp'],m['tn'],m['fp'],m['fn'],m['f1']) for k,m in report.items()})
        from export_model import export
        export(models[name],name,x,dataset['names'],imputer.statistics_)
    elif stage=='test':
        if lock!=json.loads(path.read_text()):
            raise ValueError('Selection changed since validation')
        part=parts['test']
        test_scores,_=score(part,imputer,models)
        report,predictions=evaluate(part,test_scores,lock)
        errors={}
        for k,p in predictions.items():
            errors[k]={action:sum(int(r['action']==action and guess!=r['label']) for r,guess in zip(part,p))
                       for action in sorted({r['action'] for r in part})}
        (ROOT/'test.json').write_text(json.dumps(dict(metrics=report,errors=errors),indent=2))
        print({k:(m['tp'],m['tn'],m['fp'],m['fn'],m['f1']) for k,m in report.items()})
    else:
        raise ValueError('Use select or test')


if __name__=='__main__':
    main(sys.argv[1])
