export async function createFilen(config){
 const {FilenSDK,APIClientDefaults}=await import('../vendor/filen/sdk.js');
 Object.assign(APIClientDefaults,{gatewayTimeout:15000,egestTimeout:30000,ingestTimeout:30000,maxRetries:2,retryTimeout:750});
 return new FilenSDK({...config,connectToSocket:false});
}
export class FilenProvider {
 constructor(sdk){this.sdk=sdk;this.account=String(sdk.config.userId);this.files=new Map();this.registerFiles=new Map();}
 async connect(){
  if(!await this.sdk.user().checkAPIKeyValidity()){const e=Error('Accedi di nuovo a Filen.');e.code='session_expired';throw e;}
  // A separate format directory prevents old experimental archives being misread.
  const root=await this.sdk.cloud().createDirectory({parent:this.sdk.config.baseFolderUUID,name:'th.ink'});
  this.root=await this.sdk.cloud().createDirectory({parent:root,name:'revisioni-v1'});
 }
 async list(){
  if(!this.root)await this.connect();
  const items=await this.sdk.cloud().listDirectory({uuid:this.root});
  this.files=new Map();this.registerFiles=new Map();
  for(const file of items){
   if(file.type!=='file')continue;
   const match=file.name.match(/--([a-f0-9]{64})\.(md|json)$/);if(match){this.files.set(match[1],file);continue;}
   // The register of permanent deletions; older app versions ignore this name.
   const register=file.name.match(/^eliminati-([a-f0-9]{64})\.json$/);if(register)this.registerFiles.set(register[1],file);
  }
  return [...this.files.keys()];
 }
 // Valid after list(), within the same synchronization pass.
 registers(){return [...this.registerFiles.keys()];}
 readRegister(hash){return this.download(this.registerFiles.get(hash));}
 async writeRegister(hash,content){
  if(this.registerFiles.has(hash))return;const name=`eliminati-${hash}.json`;
  this.registerFiles.set(hash,await this.sdk.cloud().uploadWebFile({parent:this.root,name,file:new File([content],name,{type:'application/json'})}));
 }
 async removeRegister(hash){const file=this.registerFiles.get(hash);if(!file)return;await this.sdk.cloud().deleteFile({uuid:file.uuid});this.registerFiles.delete(hash);}
 read(revision){return this.download(this.files.get(revision));}
 async download(file){
  if(!file)throw Error('Versione cloud non disponibile: riprova.');
  if(file.size>16*1024*1024)throw Error('Nota cloud troppo grande (limite 16 MB).');
  const reader=this.sdk.cloud().downloadFileToReadableStream(file).getReader(),parts=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>16*1024*1024)throw Error('Nota cloud troppo grande.');parts.push(value);}}catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
  return new Blob(parts).text();
 }
 // Permanent: an emptied trash must not leave readable text in the cloud or in Filen's own trash.
 async remove(revision){
  const file=this.files.get(revision);if(!file)return;
  await this.sdk.cloud().deleteFile({uuid:file.uuid});this.files.delete(revision);
 }
 async write(revision,name,content){
  if(this.files.has(revision))return;
  const file=await this.sdk.cloud().uploadWebFile({parent:this.root,name,file:new File([content],name,{type:name.endsWith('.md')?'text/markdown':'application/json'})});
  this.files.set(revision,file);
 }
}
