import unittest
from data import ACTIONS, SPLITS, identity, guard, frame_number
from train import partition,metrics,choose,union


def fixture():
    rows=[]
    for split,subjects in SPLITS.items():
        for s in subjects:
            for a in ACTIONS:
                name=f'{a}S{s}.avi'
                rows.append(dict(name=name,sha=name,subject=s,action=a,label=int(a.startswith('Fall')),split=split))
    return rows


class Protocol(unittest.TestCase):
    def test_partitions(self):
        parts=partition(fixture())
        self.assertEqual([len(v) for v in parts.values()],[60,20,20])
        for key,rows in parts.items():
            self.assertEqual({r['subject'] for r in rows},set(SPLITS[key]))

    def test_leaks(self):
        for key,value in [('split','test'),('subject',10),('label',0),('sha',fixture()[-1]['sha'])]:
            rows=fixture()
            rows[0][key]=value
            with self.assertRaises(ValueError):
                partition(rows)

    def test_labels(self):
        self.assertEqual(identity('FallSittingS10.avi'),(10,'FallSitting',1))
        self.assertEqual(identity('SitDownS1.avi'),(1,'SitDown',0))
        with self.assertRaises(ValueError):
            identity('SitDownS11.avi')

    def test_duplicate_content_and_index(self):
        owners={}
        guard(owners,'hash',1)
        guard(owners,'hash',1)
        with self.assertRaises(ValueError):
            guard(owners,'hash',9)
        self.assertEqual(frame_number('sample00091 - copia.png'),91)
        self.assertEqual(frame_number('sample00236.png'),236)

    def test_metrics(self):
        m=metrics([1,1,0,0,1],[True,False,False,False,None],[.8,.2,.4,.1,None])
        self.assertEqual((m['recall'],m['specificity'],m['abstained']),(.5,1,1))
        self.assertAlmostEqual(m['averagePrecision'],5/6)
        self.assertAlmostEqual(m['f2'],5/9)
        self.assertEqual(union([1,0,None],[0,1,None]),[1,1,None])

    def test_validation_only(self):
        self.assertEqual(choose([1,0],{'a':[.8,.1],'b':[.9,.1]}),('a',.5))
        with self.assertRaises(ValueError):
            choose([1,0],{'a':[.8,.95]})


if __name__=='__main__':
    unittest.main()
