'use strict';
const fs=require('fs'),crypto=require('crypto');
const {pathKey}=require('./pathKey');
// One pending batch, one writer. Events received during a write merge into
// the next batch. Callers (including diagram edits) await this same pipeline.
class SavedUpdates {
  constructor(read,perform,report,getOpenDocument){Object.assign(this,{read,perform,report,getOpenDocument,pending:new Set(),waiters:[],running:false,disposed:false,cancelEpoch:0,timer:null,owner:null,reloadProject:false,forceReload:false});}
  submit(files,immediate=false,options={}){
    if(this.disposed)return Promise.resolve();
    const state=this.read();if(!state)return Promise.resolve();
    const validFiles=Array.isArray(files)?files.filter(Boolean):[];
    if(!validFiles.length&&!this.pending.size)return Promise.resolve();
    if(this.owner&&this.owner!==state.proj)this.cancelPending();
    if(!validFiles.length&&!this.pending.size)return Promise.resolve();
    this.owner=state.proj;for(const file of validFiles)this.pending.add(file);
    this.reloadProject=this.reloadProject||!!options.reloadProject;
    this.forceReload=this.forceReload||!!options.forceReload;
    const promise=new Promise((resolve,reject)=>this.waiters.push({resolve,reject}));
    if(this.timer)clearTimeout(this.timer);
    this.timer=setTimeout(()=>{this.timer=null;void this.drain();},immediate?0:50);
    return promise;
  }
  cancelPending(){++this.cancelEpoch;if(this.timer)clearTimeout(this.timer);this.timer=null;this.pending.clear();this.reloadProject=false;this.forceReload=false;for(const waiter of this.waiters.splice(0))waiter.resolve();this.owner=null;}
  async drain(){
    if(this.running||this.disposed)return;
    this.running=true;
    try{while(this.pending.size&&!this.disposed){
      const epoch=this.cancelEpoch,files=[...this.pending],owner=this.owner,waiters=this.waiters.splice(0),reloadProject=this.reloadProject,forceReload=this.forceReload;this.pending.clear();this.reloadProject=false;this.forceReload=false;
      try{
        const state=this.read();
        if(state?.proj===owner){
          const known=new Map([
            ...Object.entries(state.proj?.configDigests||{}).map(([file,hash])=>[pathKey(file),{hash,limit:state.proj?.configDigestLimits?.[file]}]),
            ...Object.entries(state.graph?.inputDigests||{}).map(([file,hash])=>[pathKey(file),{hash,limit:state.graph?.inputDigestLimits?.[file]}]),
          ]);
          let changed=!!forceReload;const changedFiles=forceReload?[...files]:[];
          for(const file of forceReload?[]:files){
            const entry=known.get(pathKey(file));if(!entry?.hash){changed=true;changedFiles.push(file);continue;}
            let timer;
            try{
              const bytes=await Promise.race([fs.promises.readFile(file),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Saved-source disk I/O did not respond: '+file)),15000);})]);
              const limit=entry.limit;
              if(crypto.createHash('sha256').update(limit?bytes.subarray(0,limit):bytes).digest('hex')!==entry.hash){changed=true;changedFiles.push(file);}
            }catch(error){if(['ENOENT','ENOTDIR'].includes(error.code)){changed=true;changedFiles.push(file);continue;}throw error;}
            finally{clearTimeout(timer);}
          }
          if(epoch!==this.cancelEpoch||this.disposed){for(const waiter of waiters)waiter.resolve();continue;}
          if(changed&&this.getOpenDocument){
            const dirty=changedFiles.find(file=>this.getOpenDocument(file)?.isDirty);
            if(dirty){const error=new Error('Source changed on disk while its VS Code editor has unsaved changes: '+dirty);error.code='AIRTL_SOURCE_DIRTY_CONFLICT';error.file=dirty;throw error;}
          }
          if(changed&&epoch===this.cancelEpoch&&!this.disposed&&this.read()?.proj===owner)await this.perform(files,this.read(),{reloadProject});
        }
        for(const waiter of waiters)waiter.resolve();
      }catch(error){for(const waiter of waiters)waiter.reject(error);this.report(error);}
    }}finally{this.running=false;}
  }
  dispose(){this.disposed=true;++this.cancelEpoch;this.cancelPending();}
}
module.exports={SavedUpdates};
