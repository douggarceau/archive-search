import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import control as c
class Guard(unittest.TestCase):
 def test_language(self):
  for word in ['fraud','fr\u200baud','connect the dots','according to','unlicensed','the only','unfit','clinically proven','MRN','affiliated with','unresolved']:
   with self.subTest(word=word):
    a=c.review({'body':word})
    self.assertTrue(a and a[0]['language']==word and a[0]['replacement'])
 def test_heading(self):
  self.assertTrue(c.review({'title':'90%','body':'9%'}))
  self.assertTrue(c.review({'title':'What happened?','body':'Report'}))
 def test_unsupported(self):
  for f in [{},{'owner_approved':True},{'body':''},{'body':None}]:
   with self.assertRaises(ValueError):c.review(f)
 def test_inventory(self):
  base={'index.html':['100644','1']}
  self.assertEqual(c.verify(base,c.checksum(base)),1)
  for path in ['feed.xml','data/news.json','.github/workflows/other.yml','deep/page.html','sw.js','export.pdf','images/a.webp','api','video.mp4']:
   with self.assertRaises(ValueError):c.verify(dict(base,**{path:1}),c.checksum(base))
  for changed in [{},{'index.html':['100644','2']},{'index.html':['120000','1']}]:
   with self.assertRaises(ValueError):c.verify(changed,c.checksum(base))
if __name__=='__main__':unittest.main()
