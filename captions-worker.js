// Makes captions in the background so the page stays smooth.
const SITE=new URL('./',self.location.href).href;
let TF=null;const ASR={};const MODELS=SITE+'models/',MCACHE='cut24-models-v1';
const canCache=()=>typeof caches!=='undefined'&&isSecureContext;
let partProg=null;
const modelCache={
 async match(key){key=typeof key==='string'?key:(key&&key.url)||String(key);
  try{if(canCache()){const r=await (await caches.open(MCACHE)).match(key);if(r)return r}}catch(e){}
  if(key.startsWith(MODELS)&&/decoder_model_merged_quantized\.onnx$/.test(key)){
   const head=await fetch(key+'.part0',{method:'HEAD'}).catch(()=>null);if(!head||!head.ok)return undefined;
   const parts=[];let got=0;
   for(let i=0;i<3;i++){const r=await fetch(key+'.part'+i);if(!r.ok)throw Error('network: caption file missing');const tot=+r.headers.get('content-length')||18e6,rd=r.body.getReader(),bufs=[];
    for(;;){const {done,value}=await rd.read();if(done)break;bufs.push(value);got+=value.length;partProg&&partProg(key,got,Math.max(got,(i+1)*tot))}
    parts.push(new Blob(bufs))}
   if(!parts.length)return undefined;const blob=new Blob(parts);
   const res=new Response(blob,{headers:{'content-type':'application/octet-stream','content-length':String(blob.size)}});
   try{if(canCache())await (await caches.open(MCACHE)).put(key,res.clone())}catch(e){}
   return res}
  return undefined},
 async put(key,res){try{if(canCache())await (await caches.open(MCACHE)).put(typeof key==='string'?key:key.url,res)}catch(e){}}
};
async function getTF(){
 if(TF)return TF;const m=await import(SITE+'vendor/transformers.min.js'),env=m.env;
 env.localModelPath=MODELS;env.useBrowserCache=false;env.useCustomCache=true;env.customCache=modelCache;
 env.backends.onnx.wasm.wasmPaths=SITE+'vendor/';
 env.backends.onnx.wasm.numThreads=self.crossOriginIsolated?Math.max(1,Math.min(4,(navigator.hardwareConcurrency||2)-1)):1;
 return TF=m}
async function pickHost(id){
 for(const h of ['https://huggingface.co/','https://hf-mirror.com/']){try{const c=new AbortController(),tm=setTimeout(()=>c.abort(),8000);const r=await fetch(h+id+'/resolve/main/config.json',{signal:c.signal});clearTimeout(tm);if(r.ok)return h}catch(e){}}
 throw Error('network: no model host reachable')}
async function loadASR(kind,onP){
 if(ASR[kind])return ASR[kind];const T=await getTF(),env=T.env,seen={};
 const cb=p=>{if(p.status==='progress'&&p.total){seen[p.file]=[p.loaded,p.total];onP(seen)}};
 partProg=(k,l,t)=>{seen[k]=[l,t];onP(seen)};
 const opt={dtype:'q8',device:'wasm',progress_callback:cb};
 const local=()=>{env.allowLocalModels=true;env.allowRemoteModels=false;return T.pipeline('automatic-speech-recognition','whisper-'+kind+'_timestamped',opt)};
 const remote=async()=>{const id='onnx-community/whisper-'+kind+'_timestamped';env.allowLocalModels=false;env.allowRemoteModels=true;env.remoteHost=await pickHost(id);return T.pipeline('automatic-speech-recognition',id,opt)};
 let p;if(kind==='base'){try{p=await local()}catch(e){console.warn('local model failed, trying online',e);p=await remote()}}else p=await remote();
 partProg=null;return ASR[kind]=p}

let P0=Promise.resolve();
self.onmessage=e=>{const d=e.data;P0=P0.then(async()=>{
 const onP=seen=>{let l=0,t=0;for(const k in seen){l+=seen[k][0];t+=seen[k][1]}if(t)self.postMessage({id:d.id,progress:l/t})};
 try{let r=true;if(d.type==='load')await loadASR(d.kind,onP);
  else{const asr=await loadASR(d.kind,onP),out=await asr(d.pcm,d.opts);r={chunks:out.chunks||[]}}
  self.postMessage({id:d.id,result:r})}
 catch(err){self.postMessage({id:d.id,error:String(err&&err.message||err)})}})};
