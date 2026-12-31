"""CAUCAFall v5. No archives, labels, image files or metadata go into Git."""
import hashlib
import json
import re
import subprocess
import csv
import math
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / ".local" / "phase3b"
API = "https://data.mendeley.com/public-api/datasets/7w7fccy7ky"
BASE = "https://data.mendeley.com/public-files/datasets/7w7fccy7ky/files/"
ACTIONS = ("FallBackwards","FallForward","FallLeft","FallRight","FallSitting",
           "Hop","Kneel","Pickupobject","SitDown","Walk")
SPLITS = {"train": [1,2,3,4,5,6], "validation": [7,8], "test": [9,10]}


def identity(name):
    m = re.fullmatch(r"([A-Za-z]+)S(10|[1-9])\.avi",name)
    if not m or m[1] not in ACTIONS:
        raise ValueError("Unexpected activity or participant")
    return int(m[2]),m[1],int(m[1].startswith("Fall"))


def verify(rows):
    expected = {f"{activity}S{subject}.avi" for activity in ACTIONS for subject in range(1,11)}
    if len(rows)!=100 or {r["name"] for r in rows} != expected or len({r["sha"] for r in rows})!=100:
        raise ValueError("Incomplete or duplicate dataset")
    for r in rows:
        subject, action, label = identity(r["name"])
        if (r["subject"],r["action"],r["label"]) != (subject,action,label) or subject not in SPLITS[r["split"]]:
            raise ValueError("Subject leakage or label mismatch")
    return rows


def acquire():
    ROOT.mkdir(parents=True,exist_ok=True)
    catalog = ROOT/"cauca.json"
    if not catalog.exists():
        subprocess.run(["curl","-fsSL","--compressed","--max-filesize","60000000",API,"-o",str(catalog)],check=True)
    d = json.loads(catalog.read_text())
    if d["doi"]["id"]!="10.17632/7w7fccy7ky.5" or d["data_licence"]["short_name"]!="CC BY 4.0":
        raise ValueError("Review dataset terms/version")
    rows=[]
    for f in d["files"]:
        name=f["filename"]
        if not name.endswith(".avi"):
            continue
        subject,action,label=identity(name)
        meta=f["content_details"]
        if meta["download_url"] != BASE+f["id"]+"/file_downloaded":
            raise ValueError("Unexpected data host")
        rows.append(dict(name=name,subject=subject,action=action,label=label,
                         split=next(k for k,v in SPLITS.items() if subject in v),
                         url=meta["download_url"],sha=meta["sha256_hash"],bytes=meta["size"]))
    verify(rows)
    if sum(r["bytes"] for r in rows)!=135044978:
        raise ValueError("Unexpected transfer size")
    csv_url = 'https://huggingface.co/datasets/khoadole/CAUCAFall-17-keypoints/resolve/main/keypoints_raw.csv'
    path=ROOT/'keypoints_raw.csv'
    if not path.exists():
        subprocess.run(['curl','-fsSL','--max-filesize','19000000',csv_url,'-o',str(path)],check=True)
    digest=hashlib.sha256(path.read_bytes()).hexdigest()
    if digest!='ec766ee3c8108bacc67ba0fa140f981c0738d71546bfadc54c70ca8209c50ae6':
        raise ValueError('Keypoint release changed')
    info=dict(doi=d['doi']['id'],license='CC BY 4.0',csv=csv_url,csvSha=digest,
              csvLicense='Apache-2.0',catalogSha=hashlib.sha256(catalog.read_bytes()).hexdigest(),
              splits=SPLITS,nominalFPS=23,rows=rows)
    (ROOT/'manifest.json').write_text(json.dumps(info,indent=2))
    groups={f['folder_id']:f['filename'] for f in d['files'] if f['filename'].endswith('.avi')}
    files={}
    by_name={r['name']:r for r in rows}
    frames=defaultdict(dict)
    image_owners={}
    for f in d['files']:
        file=f['filename']
        if not file.endswith('.png'):
            continue
        name=groups[f['folder_id']]
        offset=frame_number(file)
        if file in files or offset in frames[name]:
            raise ValueError('Ambiguous frame identity')
        files[file]=(name,offset)
        frames[name][offset]=None
        guard(image_owners,f['content_details']['sha256_hash'],by_name[name]['subject'])
    seen={}
    with path.open() as src:
        reader=csv.DictReader(src)
        columns=reader.fieldnames[9:]
        joints='Nose Left_Eye Right_Eye Left_Ear Right_Ear Left_Shoulder Right_Shoulder Left_Elbow Right_Elbow Left_Wrist Right_Wrist Left_Hip Right_Hip Left_Knee Right_Knee Left_Ankle Right_Ankle'.split()
        if columns!=[j+'_'+axis for j in joints for axis in 'xy']:
            raise ValueError('Joint order changed')
        for r in reader:
            name,offset=files[r['frame_name']]
            row=by_name[name]
            if (r['subject']!=f"Subject.{row['subject']}" or
                r['action'].replace(' ','').lower()!=row['action'].lower() or
                int(r['action_id'])!=ACTIONS.index(row['action']) or
                (int(r['img_width']),int(r['img_height']))!=(720,480)):
                raise ValueError('Catalog and CSV disagree')
            if frames[name][offset] is not None:
                raise ValueError('Duplicate observation')
            xy=tuple(float(r[k]) for k in columns)
            score=float(r['detection_score'])
            if not all(map(math.isfinite,xy)) or not 0<=score<=1:
                raise ValueError('Invalid observation')
            guard(seen,xy,row['subject'])
            frames[name][offset]=[score,*xy]
    if len(files)!=20001 or sum(p is not None for f in frames.values() for p in f.values())!=19939:
        raise ValueError('Unexpected frame coverage')
    for row in rows:
        f=frames[row['name']]
        row['points']=[f.get(i) for i in range(1,max(f)+1)]
    (ROOT/'tracks.json').write_text(json.dumps(rows))
    print('Verified',len(rows),'clips. Grid size',sum(len(r['points']) for r in rows))


def guard(owners,fingerprint,subject):
    if owners.setdefault(fingerprint,subject)!=subject:
        raise ValueError('Duplicate content across participants')


def frame_number(filename):
    # One file has a Spanish copy suffix; there is no second frame 091.
    return int(filename.removesuffix('.png').removesuffix(' - copia')[-3:])


if __name__=='__main__':
    acquire()
