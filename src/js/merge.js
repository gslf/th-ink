// Deterministic three-way merge for synchronized notes and folders.
// Every device computes the same result from the same revisions, so concurrent
// merges collapse into one cloud revision instead of branching again.
// Text is never dropped: when both sides rewrote the same passage, both stay.

// Longest common subsequence (Myers). Returns match[i]=j for a[i]===b[j], else -1.
// Beyond `limit` differences the middle is treated as rewritten, which only
// makes the merge more conservative.
function matches(a,b,limit=1500){
 const n=a.length,m=b.length,match=new Int32Array(n).fill(-1);
 let s=0;while(s<n&&s<m&&a[s]===b[s]){match[s]=s;s++;}
 let e=0;while(e<n-s&&e<m-s&&a[n-1-e]===b[m-1-e]){match[n-1-e]=m-1-e;e++;}
 const N=n-s-e,M=m-s-e;if(!N||!M)return match;
 const max=Math.min(N+M,limit),off=max+1,trace=[],v=new Int32Array(2*max+3);let found=-1;
 const down=(row,k,d)=>k===-d||k!==d&&row[off+k-1]<row[off+k+1];
 search:for(let d=0;d<=max;d++){
  trace.push(v.slice());
  for(let k=-d;k<=d;k+=2){
   let x=down(v,k,d)?v[off+k+1]:v[off+k-1]+1,y=x-k;
   while(x<N&&y<M&&a[s+x]===b[s+y]){x++;y++;}
   v[off+k]=x;
   if(x>=N&&y>=M){found=d;break search;}
  }
 }
 if(found<0)return match;
 let x=N,y=M;
 for(let d=found;d>0;d--){
  const row=trace[d],k=x-y,pk=down(row,k,d)?k+1:k-1,px=row[off+pk],py=px-pk;
  while(x>px&&y>py){x--;y--;match[s+x]=s+y;}
  x=px;y=py;
 }
 while(x>0&&y>0){x--;y--;match[s+x]=s+y;}
 return match;
}
function intern(...lists){const ids=new Map();return lists.map(list=>Int32Array.from(list,token=>{if(!ids.has(token))ids.set(token,ids.size);return ids.get(token);}));}

// diff3: stable chunks and chunks where at least one side differs from the base.
function chunks(o,a,b){
 const [io,ia,ib]=intern(o,a,b),ma=matches(io,ia),mb=matches(io,ib),out=[];
 let O=0,A=0,B=0;
 for(;;){
  let i=0;while(O+i<o.length&&ma[O+i]===A+i&&mb[O+i]===B+i)i++;
  if(i){out.push({same:o.slice(O,O+i)});O+=i;A+=i;B+=i;continue;}
  let next=O;while(next<o.length&&(ma[next]<0||mb[next]<0))next++;
  const endA=next<o.length?ma[next]:a.length,endB=next<o.length?mb[next]:b.length;
  if(next>O||endA>A||endB>B)out.push({o:o.slice(O,next),a:a.slice(A,endA),b:b.slice(B,endB)});
  if(next>=o.length)break;
  O=next;A=endA;B=endB;
 }
 return out;
}
const equal=(x,y)=>x.length===y.length&&x.every((value,i)=>value===y[i]);
// Keeps everything from both sides; shared tokens appear once.
function union(a,b){
 const [ia,ib]=intern(a,b),match=matches(ia,ib),out=[];let j=0;
 for(let i=0;i<a.length;i++){if(match[i]<0){out.push(a[i]);continue;}out.push(...b.slice(j,match[i]),a[i]);j=match[i]+1;}
 out.push(...b.slice(j));return out;
}
function resolve(o,a,b,conflict){
 const out=[];
 for(const chunk of chunks(o,a,b)){
  if(chunk.same)out.push(...chunk.same);
  else if(equal(chunk.a,chunk.b)||equal(chunk.o,chunk.b))out.push(...chunk.a);
  else if(equal(chunk.o,chunk.a))out.push(...chunk.b);
  else out.push(...conflict(chunk));
 }
 return out;
}
const words=lines=>lines.join('\n').match(/\s+|\S+/g)||[];
// base may be null when the two texts share no known ancestor.
export function mergeText(base,a,b){
 if(a===b||base===b)return a;
 if(base===a)return b;
 const lines=text=>text.split('\n');
 return resolve(base===null?[]:lines(base),lines(a),lines(b),chunk=>{
  // Edits to different words of the same paragraph still combine cleanly.
  if(chunk.o.length){let clean=true;const text=resolve(words(chunk.o),words(chunk.a),words(chunk.b),()=>{clean=false;return [];}).join('');if(clean)return text.split('\n');}
  return union(chunk.a,chunk.b);
 }).join('\n');
}

const same=(x,y)=>JSON.stringify(x??null)===JSON.stringify(y??null);
// b is the later edit and wins a genuine tie on a single-valued field.
const pick=(base,a,b,key)=>same(a[key],b[key])||base&&same(base[key],b[key])?a[key]:b[key];
function mergeList(base,a,b,keyOf){
 const index=list=>new Map((list||[]).map(value=>[keyOf(value),value])),o=index(base),x=index(a),y=index(b),out=[];
 for(const key of new Set([...x.keys(),...y.keys()])){
  const removed=o.has(key)&&(!x.has(key)||!y.has(key));
  if(!removed)out.push(y.has(key)&&!(o.has(key)&&same(o.get(key),y.get(key))&&x.has(key))?y.get(key):x.get(key));
 }
 return out.slice(0,32);
}
function trash(base,a,b,edited){
 let deleted=!!pick(base,a,b,'deleted');
 // Editing beats trashing: text changed on one device never lands in the trash unseen.
 if(deleted&&!!a.deleted!==!!b.deleted&&edited(a.deleted?b:a))deleted=false;
 const source=deleted?(b.deleted?b:a):null;
 return {deleted,...(source?.trashGroup?{trashGroup:source.trashGroup}:{})};
}
// An emptied trash leaves a tombstone: a trashed, empty item in the reserved
// trash group. Older app versions simply show it as an empty item in the trash.
export const PURGED='purged';
export const isTombstone=item=>!!item&&!!item.deleted&&item.trashGroup===PURGED;
export function tombstone(kind,id,at=0){
 return kind==='folder'?{kind,id,name:'',parent:null,deleted:true,trashGroup:PURGED}:{kind:'note',id,title:'',body:'',folder:null,created:at,updated:at,pinned:false,deleted:true,trashGroup:PURGED};
}
// Merges two concurrent versions of one item against their common ancestor.
export function mergeItems(base,a,b){
 if(isTombstone(a)||isTombstone(b)){
  // Permanent deletion wins over a copy still in the trash, never over one that
  // another device restored or kept editing: that copy survives untouched.
  if(isTombstone(a)&&isTombstone(b))return {...b};
  const gone=isTombstone(a)?a:b,other=gone===a?b:a;
  return {...(other.deleted?gone:other)};
 }
 if(a.kind==='folder'){
  const emoji=pick(base,a,b,'emoji');
  return {kind:'folder',id:a.id,name:pick(base,a,b,'name'),parent:pick(base,a,b,'parent'),...(emoji?{emoji}:{}),...trash(base,a,b,()=>false)};
 }
 const tagKey=tag=>tag.normalize('NFKC').trim().toLowerCase(),emoji=pick(base,a,b,'emoji');
 return {kind:'note',id:a.id,title:pick(base,a,b,'title'),body:mergeText(base?base.body:null,a.body,b.body),folder:pick(base,a,b,'folder'),
  created:Math.min(a.created,b.created),updated:Math.max(a.updated,b.updated),pinned:pick(base,a,b,'pinned'),
  ...trash(base,a,b,side=>!base||side.body!==base.body||side.title!==base.title),
  ...(emoji?{emoji}:{}),tags:mergeList(base?.tags,a.tags,b.tags,tagKey),reminders:mergeList(base?.reminders,a.reminders,b.reminders,r=>r.id)};
}
