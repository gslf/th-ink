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
 registerFiles=new Map();
 registers(){return [...this.registerFiles.keys()];}
 async readRegister(hash){return this.registerFiles.get(hash);}
 async writeRegister(hash,text){this.registerFiles.set(hash,text);}
 async removeRegister(hash){this.registerFiles.delete(hash);}
}
const note=(body='Caffè. Italiano e English.')=>({kind:'note',id:'n1',title:'Titolo ☕',body,folder:null,created:1,updated:2,pinned:false,deleted:false});
async function client(remote,items=[],clock={now:1e12}){
 const db=new DB(),state=structuredClone(items),purged=new Map();
 const drop=(id,at)=>{const i=state.findIndex(n=>n.id===id),key=keyOf(state[i]);state.splice(i,1);purged.set(key,at);};
 const sync=new FilenSync({db,now:()=>clock.now,local:()=>structuredClone(state),purged:()=>[...purged].map(([key,at])=>({key,at})),
  purge:async(item,expected,at)=>{const old=state.find(n=>keyOf(n)===keyOf(item));if(!old||signature(old)!==expected)return false;drop(old.id,at);return true;},
  register:async({entries,expired})=>{for(const [key,at] of entries)if(!(purged.get(key)>=at))purged.set(key,at);for(const [key,at] of expired)if(purged.get(key)<=at)purged.delete(key);},apply:async(item,expected)=>{const at=state.findIndex(n=>keyOf(n)===keyOf(item)),old=state[at];if((old?signature(old):null)!==expected)return false;if(at<0)state.push(structuredClone(item));else state[at]=structuredClone(item);return true;}});
 await sync.attach(remote);return {sync,state,db,purged,clock,empty:id=>drop(id,clock.now)};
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
test('Filen: an emptied trash erases the note from the cloud and from every device',async()=>{
 const texts=r=>[...r.files.values()].join('\n');
 const r=new Remote(),a=await client(r,[note('Secret one.'),{...note('Keep me.'),id:'n2'}]);await a.sync.sync();
 edit(a,'Secret two.');await a.sync.sync();const b=await client(r);await b.sync.sync();assert.equal(r.files.size,3);
 a.state[0].deleted=true;a.state[0].updated++;a.empty('n1');await a.sync.sync();
 // No placeholder file: only the other note and one register remain.
 assert.equal(r.files.size,1);assert.equal(r.registerFiles.size,1);assert.doesNotMatch(texts(r)+[...r.registerFiles.values()].join(),/Secret|Titolo/);
 // A device that cached the erased revisions drops its unchanged copy; a new one never sees the note.
 await b.sync.sync();assert.deepEqual(b.state.map(n=>n.id),['n2']);assert.equal(b.state[0].body,'Keep me.');
 const c=await client(r);await c.sync.sync();assert.deepEqual(c.state.map(n=>n.id),['n2']);
 const writes=r.writes;for(const d of [a,b,c])await d.sync.sync();assert.equal(r.writes,writes);assert.equal(r.files.size,1);assert.equal(r.registerFiles.size,1);
 // Without a register entry, a missing file still stops synchronization and deletes nothing.
 r.files.clear();await assert.rejects(b.sync.sync(),/Mancano versioni/);assert.equal(b.state[0].body,'Keep me.');
});
test('Filen: an edit made before the purge was seen survives it, and can be purged again',async()=>{
 const r=new Remote(),x=await client(r,[note('Old text.')]);await x.sync.sync();const y=await client(r);await y.sync.sync();
 x.empty('n1');await x.sync.sync();assert.equal(r.files.size,0);
 edit(y,'Old text.\nNew line.');await y.sync.sync();await x.sync.sync();await y.sync.sync();
 assert.equal(x.state[0].body,'Old text.\nNew line.');assert.deepEqual(x.state,y.state);assert.equal(r.files.size,1);
 y.clock.now=x.clock.now+=1000;y.empty('n1');await y.sync.sync();await x.sync.sync();
 assert.equal(r.files.size,0);assert.equal(x.state.length,0);assert.equal(r.registerFiles.size,1);
 // An edit uploaded while the history was being erased is repaired into a single revision.
 const r2=new Remote(),p=await client(r2,[note('One.')]);await p.sync.sync();const q=await client(r2);await q.sync.sync();
 edit(q,'One.\nTwo.');const list=r2.list.bind(r2);let raced=false;
 r2.list=async()=>{const seen=await list();if(!raced){raced=true;p.empty('n1');await p.sync.sync();}return seen;};
 await q.sync.sync();await q.sync.sync();await p.sync.sync();await q.sync.sync();
 assert.equal(p.state[0].body,'One.\nTwo.');assert.deepEqual(p.state,q.state);assert.equal(r2.files.size,1);
 const fresh=await client(r2);await fresh.sync.sync();assert.deepEqual(fresh.state,q.state);
});
test('Filen: simultaneous purges merge into one register; entries expire after twelve months',async()=>{
 const {REGISTER_TTL,serializeRegister,parseRegister,digest}=await import('../src/js/filen-sync.js');
 const clock={now:1e12},items=[note('A'),{...note('B'),id:'n2'},{...note('C'),id:'n3'}];
 const r=new Remote(),a=await client(r,items,clock);await a.sync.sync();const b=await client(r,[],clock);await b.sync.sync();
 a.empty('n1');b.empty('n2');await a.sync.sync();await b.sync.sync();
 // A register written at the same moment by a third device is a second file.
 const other=serializeRegister([['note:n9',clock.now]]);r.registerFiles.set(await digest(other),other);assert.equal(r.registerFiles.size,2);
 await a.sync.sync();await b.sync.sync();await a.sync.sync();
 assert.equal(r.registerFiles.size,1);assert.deepEqual(a.state.map(n=>n.id),['n3']);assert.deepEqual(a.state,b.state);
 assert.deepEqual([...a.purged.keys()].sort(),['note:n1','note:n2','note:n9']);assert.deepEqual([...b.purged.keys()].sort(),[...a.purged.keys()].sort());assert.equal(r.files.size,1);
 await assert.rejects(parseRegister(other+' ',await digest(other)));
 clock.now+=REGISTER_TTL+1;await a.sync.sync();await b.sync.sync();
 assert.equal(r.registerFiles.size,0);assert.equal(a.purged.size,0);assert.equal(b.purged.size,0);assert.equal(a.state[0].body,'C');assert.equal(b.state[0].body,'C');
});
test('Filen: placeholders left by earlier 0.2.2 builds are cleaned up',async()=>{
 const {tombstone}=await import('../src/js/merge.js');
 const r=new Remote(),a=await client(r,[note('Secret.')]);await a.sync.sync();
 // The old build replaced the note with an empty trashed item and uploaded it.
 a.state[0]=cleanItem(tombstone('note','n1',9));await a.sync.sync();assert.equal(r.files.size,2);
 // The new build keeps a register entry instead.
 a.empty('n1');await a.sync.sync();assert.equal(r.files.size,0);assert.equal(r.registerFiles.size,1);
});
