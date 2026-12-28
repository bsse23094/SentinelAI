// Run compiled extension entry point under a deterministic VS Code API harness.
// All HTTP sockets are limited to a synthetic loopback server; HTTPS is forbidden.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const Module = require('node:module');
const manifest = require('../package.json');

const defaults = Object.fromEntries(Object.entries(manifest.contributes.configuration.properties)
  .map(([key, value]) => [key.replace('sentinelai.', ''), value.default]));
let settings = {}, trust = true, activeEditor, files = [], promptChoice;
let promptCount, prompts, logs, calls, dashboardMessages, dashboardHandler;
let saveHandler, configHandler, ctx, server, endpoint, serverPort, mode = 'ok';
let requestsBlocked = 0;
const commands = new Map(), docs = new Map();
const disposable = () => ({ dispose() {} });
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
async function until(predicate, label) {
  for (let i=0;i<100;i++) {
    if (predicate()) return;
    await pause(10);
  }
  throw new Error('Timeout: ' + label);
}
class Range {
  constructor(a,b,c,d) {
    this.start=typeof a==='number'?{line:a,character:b}:a;
    this.end=typeof a==='number'?{line:c,character:d}:b;
  }
}
function doc(name, text) {
  const lines=text.split('\n');
  const u={scheme:'file',fsPath:'/fixture/'+name,toString(){return 'file:///fixture/'+name;}};
  const d={uri:u, fileName:u.fsPath, languageId:'javascript', lineCount:lines.length,
    version:1,isDirty:false,isClosed:false,
    lineAt:i=>({text:lines[i]}),
    getText(range) {
      if (!range) return text;
      const selected=lines.slice(range.start.line, range.end.line+1);
      if (selected.length===1) return selected[0].slice(range.start.character,range.end.character);
      selected[0]=selected[0].slice(range.start.character);
      selected[selected.length-1]=selected[selected.length-1].slice(0,range.end.character);
      return selected.join('\n');
    }};
  docs.set(u.toString(),d);
  return d;
}
function editor(d, selection = {isEmpty:true,active:{line:0}}) { activeEditor={document:d,selection}; }
function set(values) {
  settings={...settings,...values};
  configHandler?.({affectsConfiguration:key=>Object.keys(values).includes(key.replace('sentinelai.',''))});
}
const vscode={
  Range, CodeActionKind:{QuickFix:'quickfix'}, StatusBarAlignment:{Left:1},
  DiagnosticSeverity:{Error:0,Warning:1,Information:2},
  ProgressLocation:{Notification:1}, ViewColumn:{One:1,Two:2},
  workspace:{
    get isTrusted(){return trust;},
    workspaceFolders:[{uri:{fsPath:'/fixture'}}],
    getConfiguration(){return {get(key,fallback) {
      return Object.hasOwn(settings,key)?settings[key]:(Object.hasOwn(defaults,key)?defaults[key]:fallback);
    },update(){throw new Error('Settings must not be changed by consent');}};},
    onDidSaveTextDocument(cb){saveHandler=cb;return disposable();},
    onDidChangeConfiguration(cb){configHandler=cb;return disposable();},
    findFiles:async()=>files.map(d=>d.uri),
    openTextDocument:async uri=>docs.get(uri.toString()),
  },
  commands:{registerCommand(name,cb){commands.set(name,cb);return disposable();},executeCommand:async()=>undefined},
  languages:{
    createDiagnosticCollection(){return {set(){},clear(){},dispose(){}};},
    registerHoverProvider:disposable, registerCodeActionsProvider:disposable,
  },
  window:{
    get activeTextEditor(){return activeEditor;},
    createOutputChannel(){return {appendLine:s=>logs.push(s),show(){},dispose(){}};},
    createStatusBarItem(){return {show(){},dispose(){}};},
    registerWebviewViewProvider:disposable, onDidChangeActiveTextEditor:disposable,
    showWarningMessage(message,options,choice){
      if (!options?.modal) return Promise.resolve(undefined);
      promptCount++;prompts.push({message,detail:options.detail,choice});
      return typeof promptChoice==='function'?promptChoice(choice):Promise.resolve(promptChoice==='allow'?choice:undefined);
    },
    showInformationMessage:async()=>undefined,
    showErrorMessage:async message=>{logs.push('[message] '+message);},
    withProgress:async (_opts,run)=>run({report(){}},{isCancellationRequested:false}),
    createWebviewPanel(){
      return {webview:{onDidReceiveMessage(cb){dashboardHandler=cb;return disposable();},postMessage:m=>dashboardMessages.push(m)},
        onDidDispose:disposable,reveal(){},dispose(){}};
    },
  },
};
const originalLoad=Module._load;
const originalHttp=http.request, originalHttps=https.request;
let extension, consent, client;

before(async()=>{
  server=http.createServer((req,res)=>{
    let payload='';req.setEncoding('utf8');req.on('data',x=>payload+=x);
    req.on('end',()=>{
      calls.push({url:req.url,body:JSON.parse(payload),secret:req.headers['x-sentinel-secret']});
      if(mode==='redirect'){res.writeHead(302,{Location:'https://example.invalid/never'});res.end('redirect');return;}
      if(mode==='error'){res.writeHead(500);res.end('SYNTHETIC-SECRET-ECHO');return;}
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({issues:[],model:'synthetic-mock',latency:1}));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  serverPort=server.address().port;endpoint='http://127.0.0.1:'+serverPort;
  http.request=function(options,...args){
    if(options.hostname!=='127.0.0.1'||Number(options.port)!==serverPort){requestsBlocked++;throw Error('External socket blocked by test harness');}
    return originalHttp.call(this,options,...args);
  };
  https.request=function(){requestsBlocked++;throw Error('HTTPS blocked by test harness');};
  Module._load=function(id,...args){return id==='vscode'?vscode:originalLoad.call(this,id,...args);};
  logs=[];calls=[];promptCount=0;prompts=[];
  extension=require('../out/extension.js');
  consent=require('../out/privacy/analysisConsent.js');
  client=require('../out/api/client.js');
  ctx={subscriptions:[],extensionUri:{fsPath:'/fixture/extension'}};
  extension.activate(ctx);
});
beforeEach(()=>{
  logs=[];calls=[];prompts=[];promptCount=0;promptChoice='deny';dashboardMessages=[];
  settings={apiUrl:endpoint,debounceMs:10,maxLines:2};
  trust=true;mode='ok';files=[];docs.clear();activeEditor=undefined;
  configHandler({affectsConfiguration:()=>true});
});
after(async()=>{
  for(const d of ctx.subscriptions)d.dispose();
  extension.deactivate();
  Module._load=originalLoad;http.request=originalHttp;https.request=originalHttps;
  await new Promise(resolve=>server.close(resolve));
  assert.equal(requestsBlocked,0,'No external socket attempt permitted');
});

test('new manifest and runtime default off; saves and activation never silently transmit',async()=>{
  assert.equal(defaults.triggerOnSave,false);
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported,false);
  delete settings.apiUrl;delete settings.triggerOnSave;
  saveHandler(doc('default.js','private fixture text'));
  await pause(40);
  assert.equal(calls.length,0);assert.equal(promptCount,0);
  assert.ok(consent.describeAnalysisSettings().includes('Save analysis: OFF'));
  assert.ok(consent.describeAnalysisSettings().includes('https://api-lemon-alpha-86.vercel.app/api/analyze'));
});

test('manual decline prevents egress; explicit file approval transmits only excerpt and metadata',async()=>{
  const d=doc('manual.js','first line\nsecond line\nPRIVATE EXCLUDED');
  editor(d);
  await commands.get('sentinelai.analyzeFile')();
  assert.equal(calls.length,0);assert.equal(promptCount,1);
  assert.ok(prompts[0].detail.includes(endpoint+'/api/analyze'));
  assert.ok(prompts[0].detail.includes('up to 2 lines'));
  assert.ok(prompts[0].detail.includes('localhost is not necessarily offline'));
  set({apiSecret:'SYNTHETIC-TEST-KEY'});
  promptChoice='allow';
  await commands.get('sentinelai.analyzeFile')();
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'/api/analyze');
  assert.deepEqual(calls[0].body,{code:'first line\nsecond line',language:'javascript',analysisType:['security','complexity','smell']});
  assert.equal(calls[0].secret,'SYNTHETIC-TEST-KEY');
  assert.ok(!logs.join('\n').includes('SYNTHETIC-TEST-KEY'));
  assert.ok(!logs.join('\n').includes('first line'));
  assert.ok(logs.join('\n').includes('source bytes'));
});

test('manual selection is exact and endpoint cache cannot bypass new consent',async()=>{
  const d=doc('selection.js','prefix SELECTED suffix');
  const s=new Range(0,7,0,15);s.isEmpty=false;s.active=s.end;
  editor(d,s);promptChoice='allow';
  await commands.get('sentinelai.analyzeSelection')();
  assert.equal(calls.length,1);assert.equal(calls[0].body.code,'SELECTED');
  await commands.get('sentinelai.analyzeSelection')();
  assert.equal(calls.length,1,'matching approved cache avoids second request');
  assert.equal(promptCount,2,'manual consent per invocation');
  set({apiUrl:'https://example.invalid'});
  promptChoice='deny';
  await commands.get('sentinelai.analyzeSelection')();
  assert.equal(calls.length,1);assert.ok(prompts.at(-1).detail.includes('https://example.invalid/api/analyze'));
});

test('explicit save opt-in requires one session consent and never submits unsaved edits',async()=>{
  set({triggerOnSave:true});let allow;
  promptChoice=choice=>new Promise(resolve=>{allow=()=>resolve(choice);});
  const a=doc('a.js','saved A'), b=doc('b.js','saved B');
  saveHandler(a);saveHandler(b);
  await until(()=>promptCount===1,'auto prompt');await pause(30);
  assert.equal(calls.length,0);assert.equal(promptCount,1);
  a.isDirty=true;a.version++;
  allow();await until(()=>calls.length===1,'one authorized saved file');
  assert.equal(calls[0].body.code,'saved B');
  saveHandler(doc('c.js','saved C'));
  await until(()=>calls.length===2,'session authorization reused');
  assert.equal(promptCount,1);
  set({debounceMs:40});saveHandler(doc('queued.js','queued'));
  set({triggerOnSave:false});
  await pause(70);
  assert.equal(calls.length,2);assert.equal(promptCount,1);
});

test('dismissed automatic consent is remembered for session; changed settings invalidate pending grant',async()=>{
  set({triggerOnSave:true});
  saveHandler(doc('decline.js','no'));
  await until(()=>promptCount===1,'decline prompt');await pause(20);
  saveHandler(doc('next.js','no again'));await pause(40);
  assert.equal(promptCount,1);assert.equal(calls.length,0);
  set({debounceMs:12});let allow;
  promptChoice=choice=>new Promise(resolve=>{allow=()=>resolve(choice);});
  saveHandler(doc('pending.js','pending'));
  await until(()=>promptCount===2,'renewed prompt');
  set({apiUrl:'https://example.invalid'});
  allow();await pause(40);
  assert.equal(calls.length,0);
});

test('workspace command and dashboard require batch consent; approved dashboard uses bounded excerpts',async()=>{
  const a=doc('scan1.js','one\ntwo\nTHIRD-MUST-NOT-SEND');
  const b=doc('scan2.js','alpha\nbeta\nEXCLUDED');
  files=[a,b];promptChoice='deny';
  await commands.get('sentinelai.scanWorkspace')();
  assert.equal(calls.length,0);assert.ok(prompts.at(-1).detail.includes('2 selected workspace file(s)'));
  promptChoice='allow';
  await commands.get('sentinelai.scanWorkspace')();
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>!c.body.code.includes('EXCLUDED')&&!c.body.code.includes('THIRD')));
  assert.equal(promptCount,2);
  // Recent approved cache must not grant permission for a new dashboard action.
  commands.get('sentinelai.openDashboard')();
  promptChoice='deny';
  await dashboardHandler({type:'scan'});
  assert.equal(calls.length,2);assert.equal(dashboardMessages.at(-1).type,'error');
  set({maxLines:1});promptChoice='allow';
  await dashboardHandler({type:'scan'});
  assert.equal(calls.length,4);
  assert.deepEqual(calls.slice(2).map(c=>c.body.code),['one','alpha']);
  assert.equal(dashboardMessages.at(-1).type,'scanComplete');
  assert.equal(dashboardMessages.at(-1).filesScanned,2);
});

test('transport rejects forged, wrong-file, oversized and revoked grants before opening socket',async()=>{
  const d=doc('transport.js','one');promptChoice='allow';
  const payload={code:'x',language:'javascript',analysisType:['security','complexity','smell']};
  await assert.rejects(client.analyzeCode(payload,{},d.uri.toString()),/consent/i);
  const grant=await consent.authorizeAnalysis('file',[d.uri.toString()]);
  await assert.rejects(client.analyzeCode(payload,grant,'file:///fixture/other.js'),/consent/i);
  await assert.rejects(client.analyzeCode({...payload,code:'1\n2\n3'},grant,d.uri.toString()),/scope/i);
  await assert.rejects(client.analyzeCode({...payload,analysisType:['security']},grant,d.uri.toString()),/scope/i);
  assert.equal(calls.length,0);
  await client.analyzeCode(payload,grant,d.uri.toString());
  assert.equal(calls.length,1);
  await assert.rejects(client.analyzeCode(payload,grant,d.uri.toString()),/already used/i);
  set({apiUrl:'https://example.invalid'});
  await assert.rejects(client.analyzeCode(payload,grant,d.uri.toString()),/consent/i);
  assert.equal(calls.length,1);
  for(const bad of ['http://example.invalid','ftp://127.0.0.1','https://user:pass@example.invalid','not a URL'])
    assert.throws(()=>consent.resolveAnalysisEndpoint(bad));
});

test('HTTP redirect does not follow; server errors cannot echo code/secret to diagnostics',async()=>{
  editor(doc('redirect.js','REDIRECT-SOURCE'));promptChoice='allow';mode='redirect';
  await commands.get('sentinelai.analyzeFile')();
  assert.equal(calls.length,1);assert.ok(logs.join('\n').includes('302'));
  editor(doc('error.js','ERROR-SOURCE'));mode='error';
  await commands.get('sentinelai.analyzeFile')();
  assert.equal(calls.length,2);
  assert.ok(logs.join('\n').includes('500'));
  assert.ok(!logs.join('\n').includes('SYNTHETIC-SECRET-ECHO'));
});

test('untrusted workspace blocks manual and automatic analysis without prompts or transfers',async()=>{
  trust=false;set({triggerOnSave:true});promptChoice='allow';
  const d=doc('untrusted.js','private');editor(d);
  await commands.get('sentinelai.analyzeFile')();
  saveHandler(d);await pause(40);
  assert.equal(promptCount,0);assert.equal(calls.length,0);
});
