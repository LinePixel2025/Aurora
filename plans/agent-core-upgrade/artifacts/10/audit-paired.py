import json,hashlib,math,sys
from pathlib import Path
def load(p):return json.loads(p.read_bytes())
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
a,b=map(Path,sys.argv[1:3])
seal=load(b/'seal.json')
rows=[]
starts=[]
for p in sorted(a.glob('*/attempts.jsonl')):
 s=load(p.parent/'started.json')
 starts.append(s)
 lines=[json.loads(l) for l in p.read_text().splitlines()]
 assert len(lines)==6
 for x in lines:
  k=x['transportRequests']
  assert x['matched'] and x['source']=='live' and not x['hostSpawns'] and x['upstreamStatuses']==[200]*k and x['observedModels']==[['deepseek-flash']]*k and x['budget']['requests']==k and not x['budget']['pendingRequests']
  assert x['revision']==s[x['role']]
  t={key:x[key] for key in ('role','attempt','passed','model','usage','claimed','elapsedMs','actualTerminal','failedChecks','fingerprintHashes')}
  t.update(id=x['caseId'],requests=k,spendMicros=x['budget']['spendMicros'],assembly=s['assembly'])
  rows.append(t)
assert len(set(s['assembly'] for s in starts))==1
for p in sorted(b.glob('*-*-*.json')):
 x=load(p)
 assert p.stem==f"{x['id']}-{x['attempt']}-{x['role']}"
 rows.append(x)
assert len({x['receipt'] for x in rows if x['id'][0]=='W'})==60
ids=sorted({x['id'] for x in rows})
roles=['baseline','candidate']
assert len(ids)==60 and len(rows)==360
assert {(x['id'],x['role'],x['attempt']) for x in rows}=={(i,r,t) for i in ids for r in roles for t in range(1,4)}
assert set(seal['ids'])=={i for i in ids if int(i[1:])>(4 if i[0] in 'HA' else 8)}
for i in seal['ids']:assert len({x['commitment'] for x in rows if x['id']==i})==1
for x in rows:
 assert x['requests']>0 and x['model']=='deepseek-flash' and x['spendMicros']==2*x['usage']['input']+8*x['usage']['output']
def key(x):return x['id'],x['attempt']
common=set.intersection(*[{key(x) for x in rows if x['role']==r and x['passed']} for r in roles])
summary={}
for r in roles:
 v=[x for x in rows if x['role']==r];ok=[x for x in v if x['passed']]
 times=sorted(x['elapsedMs'] for x in v if key(x) in common)
 u=sum(x['usage']['input']+x['usage']['output'] for x in v)
 summary[r]=dict(total=len(v),success=len(ok),hidden=sum(x['id'] in seal['ids'] for x in ok),tokens=u,tokensPerSuccess=round(u/len(ok),2),pairedP95ms=times[math.ceil(len(times)*.95)-1],requests=sum(x['requests'] for x in v),spendMicros=sum(x['spendMicros'] for x in v),groups={g:sum(x['id'][0]==g for x in ok) for g in 'FMXCHAW'},failures=[x['id']+'-'+str(x['attempt']) for x in v if not x['passed']])
 print(r,summary[r])
print('paired',len(common))
result=dict(kind='automated-paired-restricted',releaseApproved=False,independentHoldout=False,seal=seal,baseline=starts[0]['baseline'],candidateHead=starts[0]['candidate'],pairedSuccesses=len(common),summary=summary,rows=rows)
Path(sys.argv[3]).write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf8',newline='\n')
