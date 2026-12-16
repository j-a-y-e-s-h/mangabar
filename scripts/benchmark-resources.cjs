// Windows CI resource benchmark. Real backend and server manager; VS Code API stubbed.
// Each measured trial has a new Node process. Setup and network downloads are excluded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const Module = require('node:module');
const cp = require('node:child_process');
const { buildSync } = require('esbuild');
const { createHash } = require('node:crypto');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const { once } = require('node:events');
const root = path.resolve(__dirname,'..');
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const hash = filename => createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const BASE_SHA = 'af9feb20af9d7ebe9e30769e6c6ebc7fc7ab1c447388d42e0280b1da5fe07bfd';
const NEW_SHA = 'dd05d523cc785b7acf90c9feac0bc84c53d5fb3af5ab2a33653646e2076e5217';

async function getPort() {
  const s = net.createServer();
  await new Promise((resolve,reject)=>s.once('error',reject).listen(0,'127.0.0.1',resolve));
  const p=s.address().port; await new Promise(resolve=>s.close(resolve)); return p;
}
async function worker() {
  const spec=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));
  const { extensionRoot, data, downloads, source, evidence, label, seed }=spec;
  const settings={dataDirectory:data,downloadDirectory:downloads,idleSleepTimeout:0,serverPort:await getPort(),
    extensionRepo:'https://github.com/keiyoushi/extensions/raw/repo/index.pb'};
  class Emitter { constructor(){this.event=()=>({dispose(){}});} fire(){} dispose(){} }
  const mock={EventEmitter:Emitter,ProgressLocation:{Notification:15},
    workspace:{workspaceFolders:[],getConfiguration:()=>({get:(key,fallback)=>settings[key]??fallback})},
    window:{createOutputChannel:()=>({append(){},appendLine(){},show(){},dispose(){}}),
      showInformationMessage:async (...args)=>args.includes('Back up and start')?'Back up and start':'Download & Setup',
      showErrorMessage:async message=>console.error(message),withProgress:async (_opts,fn)=>fn({report(){}})}};
  const orig=Module._load;
  Module._load=function(name,...args){return name==='vscode'?mock:orig.call(this,name,...args);};
  const bundle=path.join(evidence,'manager.cjs');
  buildSync({entryPoints:[path.join(source,'src/serverManager.ts')],outfile:bundle,platform:'node',target:'node20',format:'cjs',bundle:true,external:['vscode']});
  const phase=path.join(evidence,'phase.txt'), pidfile=path.join(evidence,'java-pid.txt');
  const done=path.join(evidence,'done'), ready=path.join(evidence,'sampler-ready');
  const mark=p=>fs.writeFileSync(phase,p);
  const originalSpawn=cp.spawn;
  cp.spawn=function(command,args,...rest){
    const child=originalSpawn.call(this,command,args,...rest);
    if (/(?:^|[\\/])java(?:\.exe)?$/i.test(String(command)) && args?.includes('-Xmx192m')) {
      if (child.pid) fs.writeFileSync(pidfile,String(child.pid));
      child.once('spawn',()=>fs.writeFileSync(pidfile,String(child.pid)));
    }
    return child;
  };
  // Install spawn interception before importing the compiled manager.
  const {ServerManager}=require(bundle);
  const manager=new ServerManager({extensionPath:extensionRoot});
  let sampler;
  const lag=monitorEventLoopDelay({resolution:10});
  const metric={label,seed};
  async function verify(){
    const base=manager.getServerUrl();
    const res=await fetch(base+'/api/graphql',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:'{ mangas(condition: { inLibrary: true }) { nodes { id title } } }'}),signal:AbortSignal.timeout(15000)});
    assert.equal(res.status,200);const j=await res.json();assert.ok(!j.errors?.length,JSON.stringify(j.errors));
    assert.ok(Array.isArray(j.data?.mangas?.nodes));
    const html=await fetch(base+'/',{signal:AbortSignal.timeout(10000)});assert.equal(html.status,200);
    await html.arrayBuffer();
  }
  try {
    if(!seed){
      mark('before');
      sampler=originalSpawn.call(cp,'powershell.exe',['-NoProfile','-File',path.join(root,'scripts','sample-resource.ps1'),'-TargetPid',String(process.pid),'-Evidence',evidence],{windowsHide:true,stdio:'inherit'});
      for(let i=0;i<100&&!fs.existsSync(ready);i++)await sleep(100);
      assert.ok(fs.existsSync(ready),'External resource sampler did not start');
      await sleep(1000);
    }
    lag.enable();await sleep(30);lag.reset();
    const startCPU=process.cpuUsage(), begin=performance.now();
    mark('startup');
    assert.ok(await manager.startServer(),'Engine did not start: '+label);
    metric.startupMs=performance.now()-begin;
    metric.hostStartupCpuMs=Object.values(process.cpuUsage(startCPU)).reduce((a,b)=>a+b,0)/1000;
    await sleep(30);
    metric.startupEventLoopMaxMs=lag.max/1e6;
    metric.startupEventLoopP99Ms=lag.percentile(99)/1e6;
    lag.reset();
    await verify();
    if (!seed) {
      assert.ok(manager.childProcess?.pid,'No owned Java process after startup');
      fs.writeFileSync(pidfile,String(manager.childProcess.pid));
    }
    mark('idle');
    if (!seed) await sleep(15000);
    metric.idleEventLoopMaxMs=lag.max/1e6;
    metric.idleEventLoopP99Ms=lag.percentile(99)/1e6;
    mark('stopping');const stop=performance.now();await manager.stopServer();
    metric.stopMs=performance.now()-stop;mark('stopped');
    if (!seed) await sleep(3000);
    if (fs.existsSync(pidfile)) {
      const pid=Number(fs.readFileSync(pidfile,'utf8'));
      try { process.kill(pid,0); metric.javaExited=false; } catch (e) { metric.javaExited=e.code==='ESRCH'; }
    }
    if (!seed) assert.equal(metric.javaExited,true,'Owned Java process remains after stop');
  } finally {
    lag.disable();
    if(manager.getState()!=='STOPPED')await manager.stopServer().catch(()=>{});
    mark('done');fs.writeFileSync(done,'1');
    if(sampler && sampler.exitCode===null) await Promise.race([once(sampler,'exit'),sleep(5000)]);
    fs.writeFileSync(path.join(evidence,'worker.json'),JSON.stringify(metric,null,2));
    cp.spawn=originalSpawn;
  }
}
function summarizeTrial(evidence){
  const m=JSON.parse(fs.readFileSync(path.join(evidence,'worker.json'),'utf8'));
  const rows=fs.readFileSync(path.join(evidence,'samples.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const active=rows.filter(x=>['startup','idle'].includes(x.phase));
  const java=active.filter(x=>x.javaRss>0);
  const idle=java.filter(x=>x.phase==='idle');
  const stopped=rows.filter(x=>x.phase==='stopped');
  const counts = {label:m.label,total:rows.length,phases:Object.fromEntries([...new Set(rows.map(x=>x.phase))].map(p=>[p,rows.filter(x=>x.phase===p).length])),java:java.length,idle:idle.length,stopped:stopped.length};
  console.log('SAMPLE_COUNTS '+JSON.stringify(counts));
  assert.ok(java.length>=5&&idle.length>=5&&stopped.length>=1,'Insufficient samples: '+JSON.stringify(counts));
  const mib=n=>Math.round(n/1048576*10)/10;
  const max=(r,k)=>Math.max(...r.map(x=>x[k]||0));
  const mean=(r,k)=>r.reduce((a,x)=>a+(x[k]||0),0)/r.length;
  return {...m,samples:active.length,javaSamples:java.length,idleSamples:idle.length,
    peakJavaWorkingSetMiB:mib(max(active,'javaRss')),
    peakJavaPrivateMiB:mib(max(active,'javaPrivate')),
    peakHostWorkingSetMiB:mib(max(active,'hostRss')),
    peakCombinedWorkingSetMiB:mib(Math.max(...active.map(x=>x.hostRss+x.javaRss))),
    idleJavaWorkingSetMiB:mib(mean(idle,'javaRss')),
    idleCombinedWorkingSetMiB:mib(idle.reduce((a,x)=>a+x.hostRss+x.javaRss,0)/idle.length),
    javaCpuSecondsSampled:max(java,'javaCpu'),
    idleJavaCpuSeconds:Math.max(0,idle.at(-1).javaCpu-idle[0].javaCpu),
    stoppedJavaSamples:stopped.filter(x=>x.javaRss>0).length};
}
async function main(){
  if(process.platform!=='win32')throw Error('Windows only');
  const baseline=path.resolve(process.argv[2]), oldJar=path.resolve(process.argv[3]), oldVsix=path.resolve(process.argv[4]), newJar=path.resolve(process.argv[5]);
  const out=path.resolve(process.argv[6]);fs.mkdirSync(out,{recursive:true});
  assert.equal(hash(oldJar),BASE_SHA);assert.equal(hash(newJar),NEW_SHA);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'mangabar-resource-'));
  const versions={baseline:{source:baseline,jar:oldJar,name:'mangabar-server.jar'},candidate:{source:root,jar:newJar,name:'mangabar-server-v2.4.2373.jar'}};
  for(const [label,v] of Object.entries(versions)){
    v.extensionRoot=path.join(temp,label+'-extension');fs.mkdirSync(path.join(v.extensionRoot,'bin'),{recursive:true});
    fs.copyFileSync(v.jar,path.join(v.extensionRoot,'bin',v.name));
    fs.cpSync(path.join(v.source,'media'),path.join(v.extensionRoot,'media'),{recursive:true});
    if(label==='baseline')fs.cpSync(path.join(oldVsix,'extension','bin','classes'),path.join(v.extensionRoot,'bin','classes'),{recursive:true});
  }
  function execute(label,tag,data,downloads,seed){
    const evidence=path.join(out,tag);fs.mkdirSync(evidence,{recursive:true});
    const v=versions[label];const spec={...v,label,data,downloads,evidence,seed};
    const file=path.join(evidence,'spec.json');fs.writeFileSync(file,JSON.stringify(spec));
    const run=cp.spawnSync(process.execPath,[__filename,'--worker',file],{stdio:'inherit',timeout:180000,windowsHide:true});
    if(run.status!==0)throw Error('Trial failed: '+tag+' '+String(run.error||run.status));
    return seed?null:summarizeTrial(evidence);
  }
  try {
    const baseData=path.join(temp,'base-seed-data'),baseDownloads=path.join(temp,'base-seed-downloads');
    execute('baseline','seed-baseline',baseData,baseDownloads,true);
    fs.writeFileSync(path.join(baseDownloads,'fixture.txt'),'Synthetic local fixture; not a manga chapter.');
    const newData=path.join(temp,'new-seed-data'),newDownloads=path.join(temp,'new-seed-downloads');
    fs.cpSync(baseData,newData,{recursive:true});fs.cpSync(baseDownloads,newDownloads,{recursive:true});
    execute('candidate','seed-candidate',newData,newDownloads,true);
    const results=[];
    for(let i=1;i<=3;i++){
      for(const label of i%2===1?['baseline','candidate']:['candidate','baseline']){
        const data=path.join(temp,label+'-'+i+'-data'),downloads=path.join(temp,label+'-'+i+'-downloads');
        fs.cpSync(label==='baseline'?baseData:newData,data,{recursive:true});
        fs.cpSync(label==='baseline'?baseDownloads:newDownloads,downloads,{recursive:true});
        const result=execute(label,label+'-'+i,data,downloads,false);
        assert.equal(result.stoppedJavaSamples,0);results.push(result);
        console.log('RESOURCE_TRIAL '+JSON.stringify(result));
      }
    }
    const median=xs=>xs.sort((a,b)=>a-b)[Math.floor(xs.length/2)];
    const metrics=['startupMs','hostStartupCpuMs','startupEventLoopMaxMs','startupEventLoopP99Ms','idleEventLoopMaxMs','peakJavaWorkingSetMiB','peakJavaPrivateMiB','peakHostWorkingSetMiB','peakCombinedWorkingSetMiB','idleJavaWorkingSetMiB','idleCombinedWorkingSetMiB','javaCpuSecondsSampled','idleJavaCpuSeconds','stopMs'];
    const summaries=Object.fromEntries(Object.keys(versions).map(label=>[label,Object.fromEntries(metrics.map(key=>[key,Math.round(median(results.filter(r=>r.label===label).map(r=>r[key]))*100)/100]))]));
    const report={method:'Three cached-engine startups per version, alternating order, independent Node processes, same Java and runner, same seed lineage, 15s idle. 250ms external process sampling. No IDE renderer, network download or populated library benchmark.',environment:{os:os.release(),cpu:os.cpus()[0].model,logicalCpus:os.cpus().length,ramMiB:Math.round(os.totalmem()/1048576),node:process.version,java:cp.spawnSync('java',['-version'],{encoding:'utf8'}).stderr.trim()},summaries,results};
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));console.log('RESOURCE_REPORT '+JSON.stringify(report));
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
(process.argv[2]==='--worker'?worker():main()).then(()=>process.exit(0),e=>{console.error(e);process.exit(1);});
