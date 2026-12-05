import csv,json,pathlib,hashlib,sys,collections
# KUPA-KEYS (Velentzas et al., 2024), CC BY-NC-SA 4.0.
# https://huggingface.co/datasets/ALTACambridge/KUPA-KEYS
# Download TASK-1/2 CSVs to the argument directory first. No raw data committed.
# Uses input timestamps; deletion keydowns are boundary markers. Does not
# reconstruct documents or claim equivalence to DraftTrace recorder capture.
base=pathlib.Path(sys.argv[1] if len(sys.argv)>1 else '.tmp/typing-study-20260922')
old={x['id'] for x in json.load(open('scripts/sim/data/kupa-sessions.json'))}
manifest={'split':'sha256(id) first 8 hex modulo 3 == 0 is evaluation; old 151 always development','known':len(old),'tasks':{}}
for task in [1,2]:
 source=base/f'KUPA-KEYS-TASK-{task}.csv'
 rows=collections.defaultdict(list);counts=collections.Counter()
 with source.open() as f:
  for r in csv.DictReader(f):
   kind=r['type'];counts[kind]+=1
   if kind not in ['insert','input','click','down']:continue
   t=round(float(r['time']));text=r['text'] or ''
   pos=round(float(r['range_start'])) if r['range_start'] else None
   end=round(float(r['range_end'])) if r['range_end'] else pos
   if kind in ['insert','input'] and text:
    # Insert timestamp is the update event. This is a timing adapter, not document replay.
    rows[r['id']].append([t,'input',len(text),text,pos-len(text) if pos is not None else None])
   elif kind=='down' and r['key'] in ['Backspace','Delete']:
    n=max(1,(end or 0)-(pos or 0));rows[r['id']].append([t,'input',-n,'',pos])
   elif kind=='click' or kind=='down' and r['key'] in ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End']:
    rows[r['id']].append([t,'navigation',0,'',pos])
 ndev=neval=0
 with (base/f'kupa-task{task}.jsonl').open('w') as f:
  for ident,events in rows.items():
   h=hashlib.sha256(ident.encode()).hexdigest()
   split='evaluation' if ident not in old and int(h[:8],16)%3==0 else 'development'
   ndev+=split=='development';neval+=split=='evaluation'
   f.write(json.dumps({'id':h,'split':split,'events':events},separators=(',',':'))+'\n')
 manifest['tasks'][str(task)]={'participants':len(rows),'development':ndev,'evaluation':neval,'rawEventCounts':dict(counts),'inputSha256':hashlib.file_digest(source.open('rb'),'sha256').hexdigest()}
 assert sum(any(e[1]=='input' and e[2]>0 for e in es) for es in rows.values()) > 900, 'Unexpected input schema or truncated dataset'
 print(task,manifest['tasks'][str(task)],flush=True)
(base/'kupa-manifest.json').write_text(json.dumps(manifest,indent=2))
