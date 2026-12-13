import test from 'node:test';
import assert from 'node:assert/strict';
import {FilenSync,eventFor,parseEvent,serializeEvent,signature,keyOf,cleanItem} from '../src/js/filen-sync.js';
import {FilenSession} from '../src/js/filen-session.js';
import {DailyBackup,backupArchive,localDay} from '../src/js/daily-backup.js';
import {restoreBackup} from '../src/js/restore-backup.js';
class DB {
 data=new Map();
 async put(store,value){this.data.set(store+':'+value.id,structuredClone(value));}
 async get(store,id){return structuredClone(this.data.get(store+':'+id));}
 async remove(store,id){this.data.delete(store+':'+id);}
 async all(store){return [...this.data].filter(([k])=>k.startsWith(store+':')).map(([,v])=>structuredClone(v));}
 async snapshot(){return Object.fromEntries(await Promise.all(['notes','folders','history'].map(async s=>[s,await this.all(s)])));}
}
class Remote {
 account='test-account';files=new Map();writes=0;
 async list(){return [...this.files.keys()];}
 async read(rev){return this.files.get(rev);}
 async write(rev,name,text){this.writes++;this.files.set(rev,text);}
 async remove(rev){this.files.delete(rev);}
}
const note=(body='Caffè. Italiano e English.')=>({kind:'note',id:'n1',title:'Titolo ☕',body,folder:null,created:1,updated:2,pinned:false,deleted:false});
async function client(remote,items=[]){
 const db=new DB(),state=structuredClone(items);
 const sync=new FilenSync({db,local:()=>structuredClone(state),apply:async(item,expected)=>{const at=state.findIndex(n=>keyOf(n)===keyOf(item)),old=state[at];if((old?signature(old):null)!==expected)return false;if(at<0)state.push(structuredClone(item));else state[at]=structuredClone(item);return true;}});
 await sync.attach(remote);return {sync,state,db};
}
const edit=(client,body)=>{const n=client.state.find(n=>n.id==='n1');n.body=body;n.updated++;};
test('Filen: Markdown round trip, unicode and tamper detection',async()=>{const e=await eventFor(note('Hello\n<!-- -->\nàèì'));assert.deepEqual(await parseEvent(serializeEvent(e),e.revision),e);await assert.rejects(parseEvent(serializeEvent(e)+'x',e.revision));});
test('Filen: folders, first upload, second device, no redundant uploads',async()=>{const r=new Remote(),a=await client(r,[{kind:'folder',id:'f',name:'Idee',parent:null},{...note(),folder:'f'}]);await a.sync.sync();assert.equal(r.writes,2);const b=await client(r);await b.sync.sync();assert.equal(b.state.length,2);assert.equal(b.state.find(n=>n.kind==='note').folder,'f');await a.sync.sync();await b.sync.sync();assert.equal(r.writes,2);});
test('Filen: edits and trash/restoration propagate',async()=>{const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();const b=await client(r);await b.sync.sync();edit(a,'Versione nuova');await a.sync.sync();await b.sync.sync();assert.equal(b.state[0].body,'Versione nuova');b.state[0].deleted=true;await b.sync.sync();await a.sync.sync();assert.equal(a.state[0].deleted,true);a.state[0].deleted=false;await a.sync.sync();await b.sync.sync();assert.equal(b.state[0].deleted,false);});
test('Filen: offline conflicts merge into one note, keep both texts and converge',async()=>{const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();const b=await client(r);await b.sync.sync();edit(a,'Modifica A');edit(b,'Modifica B');await a.sync.sync();await b.sync.sync();await a.sync.sync();await b.sync.sync();for(const c of [a,b]){assert.equal(c.state.length,1);assert.ok(c.state[0].body.includes('Modifica A')&&c.state[0].body.includes('Modifica B'));}assert.equal(a.state[0].body,b.state[0].body);const writes=r.writes;await a.sync.sync();await b.sync.sync();assert.equal(r.writes,writes);});
test('Filen: typing during upload continues the same note without copies',async()=>{const r=new Remote(),a=await client(r,[note()]),write=r.write.bind(r);r.write=async(...args)=>{edit(a,'Typed during upload');await write(...args);};await a.sync.sync();assert.equal(a.state[0].body,'Typed during upload');r.write=write;await a.sync.sync();await a.sync.sync();assert.equal(a.state.length,1);const b=await client(r);await b.sync.sync();assert.equal(b.state.length,1);assert.equal(b.state[0].body,'Typed during upload');});
test('Filen: failed upload retries without loss',async()=>{const r=new Remote(),a=await client(r,[note()]),write=r.write.bind(r);r.write=async()=>{throw Error('Offline');};await assert.rejects(a.sync.sync());assert.equal(a.state[0].body,note().body);r.write=write;await a.sync.sync();assert.equal(r.files.size,1);});
test('Filen: missing cloud revisions do not delete local notes',async()=>{const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();r.files.clear();await assert.rejects(a.sync.sync(),/Mancano versioni/);assert.equal(a.state.length,1);});
const config={email:'fake@example.invalid',apiKey:'test-api-key',masterKeys:['test-master'],publicKey:'public',privateKey:'private',authVersion:2,baseFolderUUID:'base',userId:9,password:'do-not-store',twoFactorCode:'123456'};
test('Filen: encrypted session excludes password, key cannot be exported',async()=>{const db=new DB(),s=new FilenSession(db);await s.save(config);const saved=await db.get('settings','filen-session-v1');assert.equal(saved.key.extractable,false);await assert.rejects(crypto.subtle.exportKey('raw',saved.key));assert.ok(!JSON.stringify(saved).includes('do-not-store'));const resumed=await new FilenSession(db).load();assert.equal(resumed.apiKey,'test-api-key');assert.equal(resumed.password,undefined);assert.equal(resumed.twoFactorCode,undefined);await s.clear();assert.equal(await s.load(),null);});
test('Filen: altered encrypted session fails authentication',async()=>{const db=new DB(),s=new FilenSession(db);await s.save(config);const r=await db.get('settings','filen-session-v1');new Uint8Array(r.ciphertext)[0]^=1;await db.put('settings',r);await assert.rejects(s.load());});
test('Backup: daily request, persisted reopen, manual retry and next day',async()=>{const db=new DB();let count=0,date=new Date(2026,10,7,23,55);const options={db,send:()=>count++,now:()=>date},b=new DailyBackup(options);await b.restore();await b.prepare();assert.equal(b.request({automatic:true}),true);await new Promise(r=>setTimeout(r,0));assert.equal(b.request({automatic:true}),false);const c=new DailyBackup(options);await c.restore();await c.prepare();assert.equal(c.request({automatic:true}),false);assert.equal(c.request(),true);await new Promise(r=>setTimeout(r,0));date=new Date(2026,10,8,0,2);await c.prepare();assert.equal(c.request({automatic:true}),true);assert.equal(count,3);assert.equal(localDay(date),'2026-11-08');});
test('Backup: disabled auto, stale snapshot and blocked downloads',async()=>{const db=new DB(),b=new DailyBackup({db,send:()=>{throw Error('blocked');}});await b.restore();await b.prepare();assert.throws(()=>b.request(),/blocked/);assert.equal(b.config.lastRequested,'');await b.enable(false);assert.equal(b.request({automatic:true}),false);b.invalidate();assert.equal(b.request(),false);clearTimeout(b.timer);});
test('Backup: Markdown, trash/history included; session excluded',async()=>{const snapshot={notes:[note(),{...note('Trashed'),id:'trash',deleted:true}],folders:[],history:[{id:'n1',items:[{title:'Prima',body:'Vecchia',at:1}]}],settings:[{id:'filen-session-v1',secret:'DO-NOT-BACKUP'}]};const text=await backupArchive(snapshot).text();for(const value of ['Note/','Cestino/','th-ink-backup.json','Vecchia'])assert.ok(text.includes(value));assert.ok(!text.includes('DO-NOT-BACKUP'));});
test('Backup restore remaps IDs, preserves trash/history, rejects cycles',()=>{const data={format:'th.ink-backup',version:1,notes:[{...note(),folder:'f',deleted:true}],folders:[{id:'f',name:'Folder',parent:null}],history:[{id:'n1',items:[{title:'Old',body:'Old',at:1}]}]};const restored=restoreBackup(JSON.stringify(data));assert.notEqual(restored.notes[0].id,'n1');assert.equal(restored.notes[0].folder,restored.folders[0].id);assert.equal(restored.history[0].id,restored.notes[0].id);assert.equal(restored.notes[0].deleted,true);data.folders[0].parent='f';assert.throws(()=>restoreBackup(JSON.stringify(data)),/Struttura/);});
test('Filen: truly simultaneous writers converge and preserve both branches',async()=>{
 const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();const b=await client(r);await b.sync.sync();edit(a,'Concurrent A');edit(b,'Concurrent B');
 let count=0,release;const barrier=new Promise(resolve=>release=resolve),write=r.write.bind(r);
 r.write=async(...args)=>{if(++count===2)release();await barrier;return write(...args);};
 await Promise.all([a.sync.sync(),b.sync.sync()]);r.write=write;
 await Promise.all([a.sync.sync(),b.sync.sync()]);await a.sync.sync();await b.sync.sync();
 for(const c of [a,b]){assert.equal(c.state.length,1);assert.ok(c.state[0].body.includes('Concurrent A')&&c.state[0].body.includes('Concurrent B'));}assert.equal(a.state[0].body,b.state[0].body);
});
test('Filen: local typing while remote revision downloads is preserved',async()=>{
 const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();const b=await client(r);await b.sync.sync();edit(a,'Remote');await a.sync.sync();const read=r.read.bind(r);r.read=async rev=>{edit(b,'Local typing');return read(rev);};await b.sync.sync();assert.equal(b.state[0].body,'Local typing');r.read=read;await b.sync.sync();await a.sync.sync();await b.sync.sync();for(const c of [a,b]){assert.equal(c.state.length,1);assert.ok(c.state[0].body.includes('Local typing')&&c.state[0].body.includes('Remote'));}assert.equal(a.state[0].body,b.state[0].body);
});
test('Filen: switching accounts does not reuse another account baseline',async()=>{
 const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();const other=new Remote();other.account='second';await a.sync.detach();await a.sync.attach(other);await a.sync.sync();assert.equal(other.writes,1);assert.equal(r.writes,1);
});
test('Filen: failure after successful upload retries idempotently',async()=>{
 const r=new Remote(),a=await client(r,[note()]),write=r.write.bind(r);r.write=async(...args)=>{await write(...args);throw Error('Connection lost after upload');};await assert.rejects(a.sync.sync());r.write=write;await a.sync.sync();assert.equal(r.files.size,1);assert.equal(a.state.length,1);
});
test('Filen: untrusted path-like identifiers are rejected before writes',async()=>{await assert.rejects(eventFor({...note(),id:'../../escape'}),/Elemento cloud/);});
test('Filen: emoji and multiple tags synchronize, including removal on another device',async()=>{
 const r=new Remote(),a=await client(r,[{...note(),emoji:'💡',tags:['Ideas','Work']}]);await a.sync.sync();
 const b=await client(r);await b.sync.sync();assert.equal(b.state[0].emoji,'💡');assert.deepEqual(b.state[0].tags,['Ideas','Work']);
 b.state[0].emoji='';b.state[0].tags=[];b.state[0].updated++;await b.sync.sync();await a.sync.sync();assert.equal(a.state[0].emoji,undefined);assert.equal(a.state[0].tags,undefined);assert.equal(a.state[0].body,note().body);
});
test('Folder emoji: synced and restored when valid, absent when empty, rejected when not an emoji',()=>{
 const folder={kind:'folder',id:'f',name:'Idee',parent:null};
 assert.deepEqual(cleanItem({...folder,emoji:'📚'}),{...folder,emoji:'📚'});
 assert.equal(signature(cleanItem({...folder,emoji:null})),signature(cleanItem(folder)));
 assert.throws(()=>cleanItem({...folder,emoji:'<b>'}));assert.throws(()=>cleanItem({...folder,emoji:'📚📚'}));
 const restored=restoreBackup(JSON.stringify({format:'th.ink-backup',version:1,notes:[],folders:[{id:'f',name:'Idee',parent:null,emoji:'📚'}],history:[]}));
 assert.equal(restored.folders[0].emoji,'📚');
});

// --- Merge engine and no-copy guarantees ---
import {mergeText,mergeItems} from '../src/js/merge.js';
const settle=async(...clients)=>{for(let i=0;i<4;i++)for(const c of clients)await c.sync.sync();};
const body=c=>c.state.find(n=>n.id==='n1').body;
test('Merge: edits to different lines and to different words of one line combine cleanly',()=>{
 assert.equal(mergeText('uno\ndue\ntre','UNO\ndue\ntre','uno\ndue\nTRE'),'UNO\ndue\nTRE');
 assert.equal(mergeText('uno\ndue','zero\nuno\ndue','uno\ndue\ntre'),'zero\nuno\ndue\ntre');
 assert.equal(mergeText('il gatto nero dorme','il cane nero dorme','il gatto nero dorme sempre'),'il cane nero dorme sempre');
 assert.equal(mergeText('a\nb\nc','a\nB1\nc','a\nb\nC1'),'a\nB1\nC1');
 assert.equal(mergeText('a\nb\nc','a\nc','a\nb\nc\nd'),'a\nc\nd');
 assert.equal(mergeText('x','y','y'),'y');assert.equal(mergeText('x','x','z'),'z');assert.equal(mergeText('x','z','x'),'z');
});
test('Merge: overlapping rewrites keep both texts, shared lines once, and never drop a line',()=>{
 assert.equal(mergeText('vecchio','nuovo A','nuovo B'),'nuovo A\nnuovo B');
 assert.equal(mergeText(null,'titolo\nsolo A\nfine','titolo\nsolo B\nfine'),'titolo\nsolo A\nsolo B\nfine');
 // Deterministic pseudo-random fuzz: every line either side wrote or kept survives.
 let seed=7;const rnd=n=>(seed=(seed*1103515245+12345)&0x7fffffff)%n;
 for(let round=0;round<400;round++){
  const base=Array.from({length:rnd(12)},(_,i)=>'riga '+rnd(6)+' '+i),mutate=tag=>{const out=[...base];for(let k=rnd(5);k>0;k--){const at=rnd(out.length+1),op=rnd(3);if(op===0)out.splice(at,0,tag+round+'-'+k);else if(op===1&&out.length)out.splice(Math.min(at,out.length-1),1);else if(out.length)out[Math.min(at,out.length-1)]+=' '+tag+k;}return out;};
  const a=mutate('A'),b=mutate('B'),merged=mergeText(base.join('\n'),a.join('\n'),b.join('\n')),again=mergeText(base.join('\n'),a.join('\n'),b.join('\n'));
  assert.equal(merged,again);
  for(const tag of ['A','B'])for(const line of (tag==='A'?a:b))for(const word of line.split(' ').filter(w=>w.startsWith(tag)))assert.ok(merged.includes(word),`round ${round}: lost "${word}"`);
 }
});
test('Merge: note fields, tags, trash and folders',()=>{
 const base=cleanItem({...note('testo'),tags:['a','b']}),a=cleanItem({...base,title:'Nuovo titolo',tags:['a','b','c'],updated:5}),b=cleanItem({...base,pinned:true,tags:['b'],folder:'f',updated:9});
 const m=cleanItem(mergeItems(base,a,b));assert.equal(m.title,'Nuovo titolo');assert.equal(m.pinned,true);assert.equal(m.folder,'f');assert.deepEqual(m.tags,['b','c']);assert.equal(m.updated,9);
 const trashed=cleanItem({...base,deleted:true,updated:5}),edited=cleanItem({...base,body:'testo modificato',updated:6});
 assert.equal(cleanItem(mergeItems(base,trashed,edited)).deleted,false);assert.equal(cleanItem(mergeItems(base,trashed,edited)).body,'testo modificato');
 assert.equal(cleanItem(mergeItems(base,trashed,cleanItem({...base,pinned:true}))).deleted,true);
 const folder={kind:'folder',id:'f',name:'Idee',parent:null};
 assert.deepEqual(cleanItem(mergeItems(folder,{...folder,name:'Progetti'},{...folder,parent:'p'})),{...folder,name:'Progetti',parent:'p'});
});
test('Filen: continuous typing across many syncs never forks or duplicates',async()=>{
 const r=new Remote(),a=await client(r,[note('inizio')]),write=r.write.bind(r);let typed=0;
 r.write=async(...args)=>{edit(a,body(a)+' p'+(++typed));await write(...args);};
 for(let i=0;i<12;i++)await a.sync.sync();r.write=write;await settle(a);
 assert.equal(a.state.length,1);const b=await client(r);await settle(b);assert.equal(b.state.length,1);assert.equal(body(b),body(a));
 for(let i=1;i<=typed;i++)assert.ok(body(b).includes(' p'+i));
});
test('Filen: two devices editing different lines merge into one note',async()=>{
 const r=new Remote(),a=await client(r,[note('uno\ndue\ntre')]);await a.sync.sync();const b=await client(r);await b.sync.sync();
 edit(a,'UNO\ndue\ntre');edit(b,'uno\ndue\nTRE');await settle(a,b);
 for(const c of [a,b]){assert.equal(c.state.length,1);assert.equal(body(c),'UNO\ndue\nTRE');}
 const writes=r.writes;await settle(a,b);assert.equal(r.writes,writes);
});
test('Filen: alternating stale edits over many rounds keep every edit in one note',async()=>{
 const r=new Remote(),a=await client(r,[note('base')]);await a.sync.sync();const b=await client(r);await b.sync.sync();const c=await client(r);await c.sync.sync();
 for(let i=0;i<8;i++){edit(a,body(a)+'\nA'+i);edit(b,'B'+i+'\n'+body(b));if(i%3===0)edit(c,body(c).replace('base','base C'+i));await a.sync.sync();await b.sync.sync();if(i%2)await c.sync.sync();}
 await settle(a,b,c);
 for(const x of [a,b,c]){assert.equal(x.state.length,1);assert.equal(body(x),body(a));}
 for(let i=0;i<8;i++){assert.ok(body(a).includes('A'+i));assert.ok(body(a).includes('B'+i));}
 for(const i of [0,3,6])assert.ok(body(a).includes('C'+i));
});
test('Filen: typing while a merge arrives is kept and merged on the next pass',async()=>{
 const r=new Remote(),a=await client(r,[note('uno\ndue\ntre')]);await a.sync.sync();const b=await client(r);await b.sync.sync();
 edit(a,'UNO\ndue\ntre');await a.sync.sync();edit(b,'uno\ndue\nTRE');
 const write=r.write.bind(r);let once=true;r.write=async(...args)=>{await write(...args);if(once){once=false;edit(b,body(b)+'\nquattro');}};await b.sync.sync();r.write=write;
 assert.ok(body(b).includes('quattro'));await settle(a,b);
 for(const c of [a,b]){assert.equal(c.state.length,1);assert.equal(body(c),'UNO\ndue\nTRE\nquattro');}
});
test('Filen: crash after queuing an upload resumes it and keeps one line of history',async()=>{
 const r=new Remote(),a=await client(r,[note('uno')]);await a.sync.sync();const write=r.write.bind(r);
 edit(a,'uno due');r.write=async()=>{throw Error('Connection lost');};await assert.rejects(a.sync.sync());
 // Reopen the app: same database, same notes, user kept typing while offline.
 const reopened=new FilenSync({db:a.db,local:()=>structuredClone(a.state),apply:async(item,expected)=>{const at=a.state.findIndex(n=>keyOf(n)===keyOf(item));if(signature(a.state[at])!==expected)return false;a.state[at]=structuredClone(item);return true;}});
 r.write=write;await reopened.attach(r);edit(a,'uno due tre');await reopened.sync();await reopened.sync();
 assert.equal(a.state.length,1);assert.equal(body(a),'uno due tre');const b=await client(r);await settle(b);assert.equal(b.state.length,1);assert.equal(body(b),'uno due tre');
});
test('Filen: trash on one device and edit on another keeps the edited note visible',async()=>{
 const r=new Remote(),a=await client(r,[note('testo')]);await a.sync.sync();const b=await client(r);await b.sync.sync();
 a.state[0].deleted=true;a.state[0].updated++;edit(b,'testo importante');await settle(a,b);
 for(const c of [a,b]){assert.equal(c.state.length,1);assert.equal(c.state[0].deleted,false);assert.equal(body(c),'testo importante');}
});
test('Filen: no path ever creates an extra note',async()=>{
 const r=new Remote(),a=await client(r,[note('x')]);await a.sync.sync();const b=await client(r);await b.sync.sync();
 let seed=3;const rnd=n=>(seed=(seed*1103515245+12345)&0x7fffffff)%n;
 for(let i=0;i<60;i++){const c=rnd(2)?a:b;if(rnd(3))edit(c,body(c)+'\n'+(c===a?'a':'b')+i);if(rnd(2))await c.sync.sync();}
 await settle(a,b);assert.equal(a.state.length,1);assert.equal(b.state.length,1);assert.equal(body(a),body(b));
 for(const text of r.files.values())assert.ok(!text.includes('copia recuperata'));
});
test('Filen: emptying the trash removes the note everywhere; an edit elsewhere survives',async()=>{
 const {tombstone,isTombstone,mergeItems}=await import('../src/js/merge.js');
 const purge=c=>{const at=c.state.findIndex(n=>n.id==='n1');c.state[at]=cleanItem(tombstone('note','n1',9));};
 const r=new Remote(),a=await client(r,[note()]);await a.sync.sync();const b=await client(r);await b.sync.sync();
 a.state[0].deleted=true;a.state[0].updated++;await a.sync.sync();purge(a);await a.sync.sync();await b.sync.sync();
 assert.ok(isTombstone(b.state[0]));assert.equal(b.state[0].body,'');
 const writes=r.writes;await a.sync.sync();await b.sync.sync();assert.equal(r.writes,writes);
 // A device that kept writing wins over a purge it never saw.
 const r2=new Remote(),c=await client(r2,[note()]);await c.sync.sync();const d=await client(r2);await d.sync.sync();
 purge(c);edit(d,'Still needed.');await c.sync.sync();await d.sync.sync();await c.sync.sync();
 assert.equal(c.state[0].body,'Still needed.');assert.equal(c.state[0].deleted,false);assert.deepEqual(c.state,d.state);
 const gone=cleanItem(tombstone('note','n1',9)),trashed={...note(),deleted:true};
 assert.ok(isTombstone(mergeItems(note(),gone,trashed)));assert.ok(isTombstone(mergeItems(note(),trashed,gone)));
 // Tombstones of items the cloud never held are not uploaded.
 const r3=new Remote(),e=await client(r3,[gone]);await e.sync.sync();assert.equal(r3.writes,0);
});
test('Filen: an emptied trash erases the note text from the cloud on every path',async()=>{
 const {tombstone,isTombstone}=await import('../src/js/merge.js');
 const purge=c=>{const at=c.state.findIndex(n=>n.id==='n1');c.state[at]=cleanItem(tombstone('note','n1',9));};
 const texts=r=>[...r.files.values()].join('\n');
 const r=new Remote(),a=await client(r,[note('Secret one.'),{...note('Keep me.'),id:'n2'}]);await a.sync.sync();
 edit(a,'Secret two.');await a.sync.sync();const b=await client(r);await b.sync.sync();assert.equal(r.files.size,3);
 purge(a);await a.sync.sync();
 // Only the empty tombstone and the untouched note remain.
 assert.equal(r.files.size,2);assert.doesNotMatch(texts(r),/Secret|Titolo/);assert.match(texts(r),/Keep me\./);
 // A device that cached the erased revisions, and a new one, both follow.
 await b.sync.sync();assert.ok(isTombstone(b.state.find(n=>n.id==='n1')));assert.equal(b.state.find(n=>n.id==='n2').body,'Keep me.');
 const c=await client(r);await c.sync.sync();assert.ok(isTombstone(c.state.find(n=>n.id==='n1')));
 const writes=r.writes;for(const d of [a,b,c])await d.sync.sync();assert.equal(r.writes,writes);assert.equal(r.files.size,2);
 // A device that purges after receiving the note erases too, and losing a
 // revision of a live note still stops synchronization.
 for(const [rev,text] of r.files)if(text.includes('Keep me.'))r.files.delete(rev);
 await assert.rejects(b.sync.sync(),/Mancano versioni/);assert.equal(b.state.find(n=>n.id==='n2').body,'Keep me.');
 // An edit made offline before the purge was seen survives with its whole text.
 const r2=new Remote(),x=await client(r2,[note('Old text.')]);await x.sync.sync();const y=await client(r2);await y.sync.sync();
 purge(x);await x.sync.sync();assert.equal(r2.files.size,1);
 edit(y,'Old text.\nNew line.');await y.sync.sync();await x.sync.sync();await y.sync.sync();
 assert.equal(x.state[0].body,'Old text.\nNew line.');assert.equal(x.state[0].deleted,false);assert.deepEqual(x.state,y.state);
 // Purged again, everything including the first tombstone is erased.
 purge(y);await y.sync.sync();assert.equal(r2.files.size,1);assert.doesNotMatch(texts(r2),/Old text|New line/);
 await x.sync.sync();assert.ok(isTombstone(x.state[0]));
});
