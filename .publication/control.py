"""Offline review only. No posting, release, email, upload or live override."""
import hashlib,json,re,sys,unicodedata,subprocess
from pathlib import Path
CHANNELS=('website','headline','rss','sitemap','social','email','notification','report','pdf','download','application','api','automation','research','syndication','preview','print','audio','video','advertisement','correction')
RULES=[
 ('allegation',r'\b(?:fraud\w*|liar|lied|deceptive|misconduct|negligen\w*|incompet\w*|corrupt\w*|criminal|stole|theft|scam\w*|brib\w*|crook|dishonest\w*|malpractice|falsif\w*|fabricat\w*|rigged|quack|unethical|guilty|cover[ -]?up)\b','An assertion may harm an identifiable party. Attribution does not clear it.','Remove the accusation. Describe the documented event and limits of the evidence.'),
 ('insinuation',r'\b(?:what (?:are|is) .{1,60}? hiding|follow the money|connect the dots|draw your own conclusions|makes you wonder|something to hide|where there.s smoke|just asking questions|who benefits|what did .{1,40}? know|why (?:won.t|wouldn.t|didn.t) .{1,60}? (?:say|answer|explain)|looks suspicious|raises eyebrows|coincidence\?)','A question or juxtaposition may imply wrongdoing.','State what the cited record establishes and what remains unknown.'),
 ('republication',r'\b(?:allegedly|reportedly|according to|claims? that|sources? (?:say|said)|rumou?r\w*|accused of|quoted as|reposted from|people are saying|critics say)\b','Repeating a claim can carry the same allegation. Check the underlying record and context.','Use a verified primary record. Omit unverified allegations.'),
 ('headline',r'\b(?:exposed|shocking|bombshell|scandal|caught|coverup|secret truth|finally admits?|proves? once and for all|breaking|miracle|you won.t believe)\b','A headline or preview may overstate the underlying material.','Use the narrowest factual description supported by the full record.'),
 ('identification',r'\b(?:the only|sole|unnamed|identifiable|lives? (?:at|on)|next door to|one of only|whose (?:child|daughter|son)|\d{1,3}[- ]year[- ]old)\b','Combined details may identify someone without a name.','Remove unique combinations of role, age, family, date and location.'),
 ('personal criticism',r'\b(?:terrible|awful|worst|idiot\w*|reckless|inexcusable|disgrace\w*|botched|unfit|unprofessional|should be fired|cannot be trusted|careless|irresponsible|dangerous doctor|should lose)\b','Personal attacks and professional disparagement are prohibited.','Omit judgments about people or institutions. Discuss only documented methods.'),
 ('privacy',r'\b(?:patient(?:.s)? (?:name|id|number|address|record)|my patient|medical record|dob|mrn|ssn|date of birth|home address|password|access token|api key)\b|[\w.+-]{1,75}@[\w.-]+\.[a-z]{2,}|\b\d{3}[-. ](?:\d\d|\d{3})[-. ]\d{4}\b','Private identifiers or credentials may be present.','Remove personal records and secrets. Use authorized aggregate information only.'),
 ('rights',r'\b(?:all rights reserved|unlicensed|copyright\w*|without permission|photo credit|reprinted|copied|full article|excerpt|republished|reproduced|image courtesy)\b|[“"][^”"\n]{70,}[”"]','Reuse and quotation rights require evidence for each item.','Link to the original and use an independently written summary.'),
 ('endorsement',r'\b(?:endors\w*|official partner|affiliated with|in (?:partnership|association|collaboration) with|approved by|sponsored by|backed by|on behalf of|our partners?)\b','Authorization for affiliation or sponsorship is unverified.','Cite the source without implying authorization.'),
 ('science',r'\b(?:breakthrough|clinically proven|guarantee\w*|will cure|cures? cancer|risk[- ]free|miracle cure|stop taking|patients should|proves? (?:that|causation)|100% safe|proven cure|statistically equivalent|you should take)\b','This may exaggerate evidence or direct individual care.','Report the population, measured outcome, uncertainty and limitations.'),
 ('research hold',r'\b(?:private research|internal only|unpublished|experimental conclusions?|confidential|embargoed|unresolved|discrepanc\w*|inconsistenc\w*|preliminary findings?|our discovery)\b','Private or unresolved findings must remain confidential.','Withhold pending independent verification. Do not assign motives.')]
def review(fields):
    if not isinstance(fields,dict) or not fields or set(fields)-{'title','body','caption','subject','quote','transcript','description','attribution','alt','preview','source','rights'}:raise ValueError()
    if not all(type(v)==str and 0<len(v.strip())<=50000 for v in fields.values()):raise ValueError()
    hits=[]
    def flag(k,phrase,kind,reason,alternative):
        if len(hits)>=100:raise ValueError()
        hits.append(dict(field=k,language=phrase,category=kind,reason=reason,replacement=alternative))
    for k,v in fields.items():
        # Map compatibility expansion and invisible characters back to exact source spans.
        norm=[];ix=[]
        for i,ch in enumerate(v):
            if unicodedata.category(ch)=='Cf':continue
            for x in unicodedata.normalize('NFKC',ch):
                norm.append(' ' if x.isspace() else x);ix.append(i)
        value=''.join(norm)
        for kind,pattern,reason,alternative in RULES:
            for m in re.finditer(pattern,value,re.I):
                flag(k,v[ix[m.start()]:ix[m.end()-1]+1],kind,reason,alternative)
        if k in ('title','subject','preview'):
            if 'body' not in fields or '?' in value or set(re.findall(r'\d+%?',value))-set(re.findall(r'\d+%?',fields['body'])):
                flag(k,v,'headline','Question, unsupported number or missing context.','Align the headline and its qualifiers with the source and body.')
    return hits

def inventory():
    # Never execute content from data files or follow symlinks.
    def git(*args):return subprocess.check_output(['git',*args],stderr=subprocess.DEVNULL)
    if git('status','--porcelain','--ignored','--untracked-files=all'):raise ValueError()
    files={}
    for entry in git('ls-files','--stage','-z').split(b'\0'):
        if not entry:continue
        mode,oid,stagepath=entry.split(b' ',2)
        stage,path=stagepath.split(b'\t',1)
        if mode not in (b'100644',b'100755') or stage!=b'0':raise ValueError()
        files[path.decode()]=[mode.decode(),oid.decode()]
    return files

def checksum(files):
    return hashlib.sha256(json.dumps(files,sort_keys=True,separators=(",",":")).encode()).hexdigest()

def verify(files,lock):
    if not files or checksum(files)!=lock:raise ValueError()
    return len(files)

def main():
    try:
        if sys.argv[1:]==['audit']:
            locked=json.loads(Path('.publication/lock.json').read_text())
            actual=inventory()
            own=actual.pop('.publication/lock.json')
            if own[0]!='100644':raise ValueError()
            print('Frozen inventory verified:',verify(actual,locked),'files. Distribution remains disabled.')
            return 0
        if sys.argv[1:]==['review'] and sys.stdin.isatty() and sys.stdout.isatty():
            hits=review({'body':input('Proposed public text only > ')})
            for x in hits:print('\033[97;41m RED ALERT • WITHHOLD \033[0m',ascii(x))
        raise ValueError()
    except Exception:
        print('\033[97;41m DISTRIBUTION SUSPENDED • independent review required \033[0m',file=sys.stderr)
        return 1
if __name__=='__main__':sys.exit(main())
