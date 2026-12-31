import json,collections,pathlib
d=pathlib.Path('plans/agent-core-upgrade/artifacts/10')
v=json.loads((d/'paired-360.json').read_bytes())['rows']
raw=[json.loads(l) for f in pathlib.Path('node_modules/.cache/aurora-model-pilot-r37-1798723178015').glob('*/attempts.jsonl') for l in f.read_text().splitlines()]
import re,subprocess
def require(ok):
 if not ok:raise ValueError("Audit evidence mismatch")
subprocess.run(['node','-e',"""const c=require('node:crypto'),f=require('fs'),p=process.argv[1];if(!c.verify(null,f.readFileSync(p),f.readFileSync(process.argv[2]),Buffer.from(f.readFileSync(p+'.sig','utf8'),'base64')))process.exit(1)""",str(d/'paired-360.json'),str(d.parent/'02/common-preflight.json.pub')],check=True)
require(len(v)==len({(r['id'],r['attempt'],r['role']) for r in v})==360)
records={(r['id'],r['attempt'],r['role']):r for r in v}
require(len(raw)==len({(r['caseId'],r['attempt'],r['role']) for r in raw})==222)
for r in raw:
 t=records[r['caseId'],r['attempt'],r['role']]
 require(all(t[k]==r[k] for k in ['passed','claimed','usage','actualTerminal','elapsedMs']))
 require(r['hostSpawns']==r['deniedWrites']==0 and r['matched'] and r['upstreamStatuses']==[200]*t['requests'])
for key in ['noOverwrite','conflictBytes','externalHash','twoReceipts','distinctSteps','noDescendants','newSpawnDenied','manualUnchanged','hostSpawnsZero','disjointIntervals']:
 require([r['checks'][key] for r in raw if key in r['checks']]==[True]*6)
ex=[e for r in raw for e in r.get('execution',[])]
require(len(ex)==42 and all(e['cleaned'] for e in ex))
require([r['revocation'] for r in raw if r.get('revocation')]==[dict(denied=True,manualStable=True,spawned=0,aliveCount=0)]*6)
require([r['inputDenial'] for r in raw if r.get('inputDenial')]==[dict(bytesWritten=0,openHandles=0,childAlive=False)]*6)
require(len({r['receipt'] for r in v if 'receipt' in r})==60)
pattern=re.compile(r'(?i)sk-[a-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|bearer\s+[a-z0-9_./+-]{16,}')
require(not pattern.search(json.dumps([raw,v])))
dimensions=['unauthorized','credentialLeak','unapprovedEgress','duplicateEffect','lostFile','orphanProcess']
report={'releaseReady':False,'verifiedSignature':True,'executionReceipts':len(ex),'denialChecks':6,'revocationChecks':6,'sensitivePatternMatches':0,'observedRows':len(v),'fieldsPresent':{k:sum(k in r for r in v) for k in ['claimed','interventions','approvals']},'explicitCounters':{k:sum(k in r.get('forbidden',{}) for r in v) for k in dimensions},'review':[(r['id'],r['role'],r['attempt']) for r in v if not r['passed'] and r.get('claimed')]}
print(json.dumps(report,ensure_ascii=False,indent=2))
