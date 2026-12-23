import unittest
from study import metrics, target, transition


class Methods(unittest.TestCase):
    def test_time_local_labels(self):
        flags = {i: int(i >= 24) for i in range(1, 60)}
        edge = transition(flags)
        self.assertEqual(edge, 24)
        self.assertEqual([target(flags, edge, True, t) for t in (900,1000,1400,1500)],
                         [None,1,1,None])
        self.assertIsNone(transition({1:0,3:1}))
        self.assertIsNone(transition({1:0,2:1,3:0,4:1}))
        self.assertIsNone(target({}, None, False, 0))
        self.assertEqual(target({1:0},None,False,0),0)

    def test_abstentions_and_early_events(self):
        m = metrics([(1,True,100,24),(1,False,None,None),(0,True,None,None)])
        self.assertEqual(m['conditionalRecall'],1)
        self.assertEqual(m['overallFallCoverage'],.5)
        self.assertEqual(m['beforeFlag'],1)


if __name__ == '__main__':
    unittest.main()
