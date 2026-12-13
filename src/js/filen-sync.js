import {optionalProperties,normalizeEmoji} from './note-properties.js';
import {safeName} from './core.js';
import {mergeItems} from './merge.js';
const encode=new TextEncoder();
export const signature=item=>JSON.stringify(item);
export const keyOf=item=>item.kind+':'+item.id;
export async function digest(value){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',encode.encode(value)))].map(n=>n.toString(16).padStart(2,'0')).join('');}
function b64(text){return btoa(Array.from(encode.encode(text),v=>String.fromCharCode(v)).join(''));}
function unb64(text){return new TextDecoder().decode(Uint8Array.from(atob(text),v=>v.charCodeAt(0)));}
export function cleanItem(value){
 if(!value||!['note','folder'].includes(value.kind)||typeof value.id!=='string'||!/^[A-Za-z0-9_-]{1,180}$/.test(value.id))throw Error('Elemento cloud non valido.');
 if(value.kind==='folder'){
  if(typeof value.name!=='string'||value.name.length>1000||value.parent!==null&&typeof value.parent!=='string')throw Error('Cartella cloud non valida.');
  const emoji=normalizeEmoji(value.emoji??'');
  return {kind:'folder',id:value.id,name:value.name,parent:value.parent,...(emoji?{emoji}:{}),...(value.deleted?{deleted:true}:{}),...(value.trashGroup?{trashGroup:cleanTrashGroup(value.trashGroup)}:{})};
 }
 if(typeof value.title!=='string'||typeof value.body!=='string'||value.body.length>10*1024*1024||value.folder!==null&&typeof value.folder!=='string'||!Number.isFinite(value.created)||!Number.isFinite(value.updated))throw Error('Nota cloud non valida.');
 return {kind:'note',id:value.id,title:value.title,body:value.body,folder:value.folder,created:value.created,updated:value.updated,pinned:!!value.pinned,deleted:!!value.deleted,...(value.trashGroup?{trashGroup:cleanTrashGroup(value.trashGroup)}:{}),...optionalProperties(value)};
}
function cleanTrashGroup(value){if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,180}$/.test(value))throw Error('Elemento cloud non valido.');return value;}
export async function eventFor(item,parents=[]){
 const data={format:1,parents:[...new Set(parents)].sort(),item:cleanItem(item)};
 return {...data,revision:await digest(JSON.stringify(data))};
}
export function serializeEvent(event){
 const {revision,...data}=event;
 if(data.item.kind==='folder')return JSON.stringify(data);
 const {body,...meta}=data.item;
 return `<!-- th.ink-sync-v1 ${b64(JSON.stringify({format:1,parents:data.parents,item:meta}))} -->\n${body}`;
}
export async function parseEvent(content,revision){
 let data;
 if(content.startsWith('<!-- th.ink-sync-v1 ')){
  const end=content.indexOf(' -->\n');if(end<0)throw Error('Metadati cloud non validi.');
  data=JSON.parse(unb64(content.slice(19,end)));data.item.body=content.slice(end+5);
 }else data=JSON.parse(content);
 if(data.format!==1||!Array.isArray(data.parents)||data.parents.some(p=>!/^([a-f0-9]{64})$/.test(p)))throw Error('Formato cloud non supportato.');
 const event=await eventFor(data.item,data.parents);
 if(event.revision!==revision)throw Error('Versione cloud alterata o incompleta: sincronizzazione interrotta.');
 return event;
}
export function headsOf(index){
 const referenced=new Set(index.flatMap(e=>e.parents)),groups=new Map();
 for(const entry of index)if(!referenced.has(entry.revision)){const group=groups.get(entry.key)||[];group.push(entry.revision);groups.set(entry.key,group);}
 for(const heads of groups.values())heads.sort();return groups;
}
// Nearest revision that every head descends from: the base of a three-way merge.
export function commonAncestor(index,revisions){
 const ancestors=rev=>{const seen=new Set(),pending=[rev];while(pending.length){const next=pending.pop();if(seen.has(next))continue;seen.add(next);pending.push(...index.get(next)?.parents||[]);}return seen;};
 let common=null;
 for(const rev of revisions){const set=ancestors(rev);common=common?new Set([...common].filter(r=>set.has(r))):set;}
 const shared=[...common||[]].filter(rev=>index.has(rev)),covered=new Set();
 for(const rev of shared)for(const older of ancestors(rev))if(older!==rev)covered.add(older);
 return shared.filter(rev=>!covered.has(rev)).sort()[0]||null;
}
// Append-only revisions avoid lost writes: there is no shared mutable manifest or
// last-writer-wins overwrite. Only headers are cached locally; text stays in notes.
// The one exception is an emptied trash: every revision of the item is erased
// from the cloud and its key is listed in the register of deletions. Other
// devices drop the item only on that explicit entry, never on a file that is
// merely missing. Entries expire after twelve months, so the register stays small.
//
// baseline[key] is the revision this device's copy of an item descends from.
// It advances the moment a local edit is queued for upload, so further typing
// continues the same line of history instead of forking from a stale parent.
// Concurrent edits from other devices are merged three-way into the same note:
// the merge never creates duplicate notes and never drops text.
export const REGISTER_TTL=365*24*60*60*1000;
const registerKey=/^(note|folder):[A-Za-z0-9_-]{1,180}$/;
// One deterministic text for one set of deletions: devices that merge the same
// registers write the same file.
export function serializeRegister(entries){return JSON.stringify({format:1,purged:[...entries].sort(([a],[b])=>a<b?-1:a>b?1:0)});}
export async function parseRegister(content,hash){
 if(await digest(content)!==hash)throw Error('Registro cloud alterato o incompleto: sincronizzazione interrotta.');
 const data=JSON.parse(content);
 if(data.format!==1||!Array.isArray(data.purged)||data.purged.some(e=>!Array.isArray(e)||!registerKey.test(e[0])||!Number.isFinite(e[1])))throw Error('Formato cloud non supportato.');
 return data.purged;
}
export class FilenSync extends EventTarget {
 constructor({db,local,apply,before=async()=>{},enabled=()=>true,purged=()=>[],purge=async()=>false,register=async()=>{},now=()=>Date.now()}){super();Object.assign(this,{db,local,apply,before,enabled,purged,purge,register,now});this.status='disconnected';this.lastSync=0;this.message='Non collegato';}
 notify(status,message){this.status=status;this.message=message;this.dispatchEvent(new Event('change'));}
 async attach(provider){
  const generation=this.attachGeneration=(this.attachGeneration||0)+1;
  const account=provider.account;
  const record=await this.db.get('settings','filen-state:'+account)||{id:'filen-state:'+account,baseline:{},lastSync:0};
  if(generation!==this.attachGeneration)return;this.provider=provider;this.account=account;this.record=record;
  this.lastSync=this.record.lastSync;this.notify('ready','Collegato');
 }
 async detach(){this.attachGeneration=(this.attachGeneration||0)+1;clearTimeout(this.timer);this.stopping=true;await this.running?.catch(()=>{});this.provider=null;this.stopping=false;this.notify('disconnected','Non collegato');}
 schedule(){if(!this.provider||this.stopping)return;clearTimeout(this.timer);this.timer=setTimeout(()=>this.sync().catch(()=>{}),3500);}
 async sync(){
  if(this.running)return this.running;
  if(!this.provider||this.stopping||!this.enabled())return;
  this.running=this.run().catch(e=>{this.notify(e.code==='session_expired'||['api_key_invalid','invalid_api_key'].includes(e.code)?'expired':'error',e.message||'Sincronizzazione non riuscita. Riproverò.');throw e;}).finally(()=>{this.running=null;});
  return this.running;
 }
 async run(){
  this.notify('syncing','Sincronizzazione…');await this.before();
  const record=this.record;record.outbox||={};
  // Baselines of items already applied survive a failure later in the same pass.
  try{if(await this.pass(this.provider,this.account,record)){record.lastSync=this.lastSync=Date.now();this.notify('ready','Sincronizzato');}}
  finally{await this.db.put('settings',record);}
 }
 async pass(provider,account,record){
  const remote=new Set(await provider.list());
  // Finish uploads interrupted by a crash, reload or lost connection. The local
  // baseline already points at them, so they must exist before anything else.
  for(const [revision,entry] of Object.entries(record.outbox)){
   if(!remote.has(revision))await provider.write(revision,entry.name,entry.content);
   remote.add(revision);delete record.outbox[revision];
  }
  // Permanent deletions: the cloud register merged with this device's own.
  const registers=await provider.registers?.()||[],dead=new Map(),mine=this.purged(),now=this.now();
  const note=(key,at)=>{if(!(dead.get(key)>=at))dead.set(key,at);};
  for(const hash of registers)for(const [key,at] of await parseRegister(await provider.readRegister(hash),hash))note(key,at);
  for(const entry of mine)note(entry.key,entry.at);
  const cached=(await this.db.all('filen-revisions')).filter(r=>r.account===account);
  // A missing revision is a deletion only for an item listed in the register.
  // Anything else is never interpreted as one: recreate it only through an explicit
  // reconnect/recovery; never erase local text on listing loss.
  const missing=cached.filter(r=>!remote.has(r.revision));
  if(missing.some(r=>!dead.has(r.key)))throw Error('Mancano versioni nella cartella Filen. Le note locali sono al sicuro; ripristina la cartella cloud prima di sincronizzare.');
  for(const entry of missing)await this.db.remove('filen-revisions',entry.id);
  const index=new Map(cached.filter(r=>remote.has(r.revision)).map(r=>[r.revision,r])),bodies=new Map();
  const remember=async event=>{
   const header={id:account+':'+event.revision,account,revision:event.revision,key:keyOf(event.item),parents:event.parents};
   await this.db.put('filen-revisions',header);index.set(event.revision,header);bodies.set(event.revision,event);
  };
  const unknown=[...remote].filter(rev=>!index.has(rev));
  // Bound concurrent decryptions/downloads to keep the editor responsive.
  for(let at=0;at<unknown.length;at+=4)await Promise.all(unknown.slice(at,at+4).map(async rev=>remember(await parseEvent(await provider.read(rev),rev))));
  // An item rewritten while its history was being erased may point at a revision
  // that is gone. It is repaired below; any other gap stops the pass.
  const broken=new Set();
  for(const entry of index.values())for(const parent of entry.parents){
   if(index.has(parent)){if(index.get(parent).key!==entry.key)throw Error('Cronologia cloud incompleta: riprova quando la connessione è stabile.');}
   else if(dead.has(entry.key))broken.add(entry.key);
   else throw Error('Cronologia cloud incompleta: riprova quando la connessione è stabile.');
  }
  const get=async rev=>{if(!bodies.has(rev))bodies.set(rev,await parseEvent(await provider.read(rev),rev));return bodies.get(rev);};
  const publish=async(item,parents,local=false)=>{
   const event=await eventFor(item,parents.filter(rev=>index.has(rev))),content=serializeEvent(event);
   if(encode.encode(content).byteLength>16*1024*1024)throw Error('Nota troppo grande per Filen (limite 16 MB). La copia locale resta salvata.');
   if(!remote.has(event.revision)){
    const name=`${safeName(item.kind==='note'?item.title:item.name).slice(0,80)}--${event.revision}.${item.kind==='note'?'md':'json'}`;
    if(local){
     // Write-ahead: the pending upload and the advanced baseline are stored in
     // one atomic record before any network wait.
     record.outbox[event.revision]={name,content};
     record.baseline[keyOf(event.item)]={heads:[event.revision],hash:await digest(signature(event.item))};
     await this.db.put('settings',record);
    }
    await provider.write(event.revision,name,content);delete record.outbox[event.revision];
   }else if(local)record.baseline[keyOf(event.item)]={heads:[event.revision],hash:await digest(signature(event.item))};
   remote.add(event.revision);await remember(event);return event;
  };
  const historyOf=key=>[...index.values()].filter(entry=>entry.key===key);
  const erase=async(key,keep=null)=>{
   for(const entry of historyOf(key)){
    if(entry.revision===keep)continue;
    await provider.remove(entry.revision);remote.delete(entry.revision);index.delete(entry.revision);bodies.delete(entry.revision);await this.db.remove('filen-revisions',entry.id);
   }
  };
  let heads=headsOf([...index.values()]);
  const observed=new Map(this.local().map(item=>[keyOf(item),item]));
  // Publish the register before erasing anything, so no device ever finds a
  // file gone without the entry that explains it. Expired entries are dropped.
  const expired=[...dead].filter(([,at])=>at<now-REGISTER_TTL),current=[...dead].filter(([,at])=>at>=now-REGISTER_TTL);
  const content=serializeRegister(current),hash=await digest(content);
  if(current.length&&!registers.includes(hash))await provider.writeRegister(hash,content);
  for(const old of registers)if(old!==hash||!current.length)await provider.removeRegister(old);
  // Items this device deleted for good: erase their text from the cloud, unless
  // another device kept working on them meanwhile. That copy is applied below.
  for(const entry of mine){
   if(this.stopping)return false;
   const key=entry.key;if(observed.has(key))continue;
   const base=record.baseline[key],revisions=heads.get(key)||[];
   if(!revisions.length){delete record.baseline[key];continue;}
   let gone=!!base&&base.heads.join()===revisions.join();
   if(!gone&&base&&revisions.length===1){const item=(await get(revisions[0])).item;gone=!!item.deleted&&!(item.updated>entry.at);}
   if(!gone)continue;
   await erase(key);delete record.baseline[key];broken.delete(key);
  }
  // Items deleted for good on another device: the unchanged local copy goes too.
  // A copy edited here since its last synchronization is uploaded again instead.
  const stored=new Set([...index.values()].map(entry=>entry.key));
  for(const [key,at] of dead){
   if(this.stopping)return false;
   const item=observed.get(key);if(!item||stored.has(key))continue;
   const base=record.baseline[key];if(!base||base.hash!==await digest(signature(item)))continue;
   if(await this.purge(item,signature(item),at)){observed.delete(key);delete record.baseline[key];}
  }
  await this.register({entries:current,expired});
  heads=headsOf([...index.values()]);
  // Upload local edits as children of the revision they were made from.
  for(const item of observed.values()){
   if(this.stopping)return false;
   const key=keyOf(item),base=record.baseline[key],hash=await digest(signature(item));
   if(base?.hash===hash)continue;
   if(!base){
    // First contact: adopt an identical cloud version instead of uploading a twin.
    let adopted=null;for(const rev of heads.get(key)||[])if(signature((await get(rev)).item)===signature(item)){adopted=rev;break;}
    if(adopted){record.baseline[key]={heads:[adopted],hash};continue;}
   }
   await publish(item,base?.heads||[],true);
  }
  heads=headsOf([...index.values()]);
  for(const [key,revisions] of [...heads].sort(([a],[b])=>a.localeCompare(b))){
   if(this.stopping)return false;
   const local=observed.get(key),expected=local?signature(local):null;
   const base=record.baseline[key];
   if(base&&base.heads.join()===revisions.join()&&base.hash===await digest(expected||''))continue;
   const versions=await Promise.all(revisions.map(get));
   let merged=versions[0];
   if(versions.length>1){
    // Same order on every device: the most recently edited version is merged last.
    versions.sort((a,b)=>(a.item.updated||0)-(b.item.updated||0)||a.revision.localeCompare(b.revision));
    const ancestor=commonAncestor(index,revisions),origin=ancestor?(await get(ancestor)).item:null;
    merged=await publish(versions.slice(1).reduce((item,next)=>cleanItem(mergeItems(origin,item,next.item)),versions[0].item),revisions);
   }
   // apply performs a compare-and-swap against current in-memory editor content;
   // typing during any network wait is never overwritten. When it declines, the
   // baseline stays on this device's own revision and the next pass merges again.
   if(await this.apply(merged.item,expected))record.baseline[key]={heads:[merged.revision],hash:await digest(signature(merged.item))};
  }
  // Repair histories that point at erased revisions: once settled, the item is
  // stored again as a single revision with no parents, so the gap cannot outlive
  // its register entry.
  heads=headsOf([...index.values()]);
  const settled=new Map(this.local().map(item=>[keyOf(item),item]));
  for(const key of broken){
   if(this.stopping)return false;
   const item=settled.get(key),base=record.baseline[key],revisions=heads.get(key)||[];
   if(!item||revisions.length!==1||base?.heads.join()!==revisions[0]||base.hash!==await digest(signature(item)))continue;
   const root=await publish(item,[],true);await erase(key,root.revision);
  }
  return true;
 }
}
