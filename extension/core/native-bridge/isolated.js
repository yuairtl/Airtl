"use strict";const fs=require("fs"),path=require("path"),{AsyncLocalStorage}=require("async_hooks"),{performance}=require("perf_hooks"),{Worker,MessageChannel,receiveMessageOnPort}=require("worker_threads"),wire=require("./wire"),{RequestBudget,PROGRESS_TOTAL_BYTES}=require("./request-budget"),STATIC_MANIFEST=require("./manifest.json"),DEFAULT_REQUEST_TIMEOUT_MS=5e4,DEFAULT_IO_TIMEOUT_MS=15e3,DEFAULT_LONG_TASK_TIMEOUT_MS=1800*1e3,SYNC_RESP_BUF_BYTES=2*1024*1024,PROGRESS_SLOT_BYTES=PROGRESS_TOTAL_BYTES,CHANNEL_REQ_RESP=1,CHANNEL_STATE_PUSH=2,CHANNEL_ASYNC_UPLINK=3,FRAME_FLAG_FAST_LANE=8,FRAME_FLAG_KEEPALIVE=16,isGraphLoad=x=>x==="graphLoad"||x==="graphLoadCheckpoint",TEST_GRAPH_HANDLE_METHODS=new Set(["_p0DesignStats","_p0ClearSceneLru","_testRetainContext"]);function parseLocatorTimeoutMs(x,L,w){if(!L||typeof L!="object")return w;try{const m=Number.isInteger(L.argIndex)?L.argIndex:1,N=Number.isFinite(L.padMs)?L.padMs:0,R=Number.isFinite(L.minTimeoutMs)?L.minTimeoutMs:0,B=x&&x[m];if(B&&typeof B=="object"){if(Number.isFinite(B.timeoutMs)&&B.timeoutMs>0)return Math.max(R,Math.trunc(B.timeoutMs)+N);const re=typeof B.optionsJson=="string"?B.optionsJson:"";if(re){const z=JSON.parse(re);if(z&&Number.isFinite(z.timeoutMs)&&z.timeoutMs>0)return Math.max(R,Math.trunc(z.timeoutMs)+N)}}}catch{}return w}function createTraitResolver(x){const L=STATIC_MANIFEST&&STATIC_MANIFEST.rpcTraits||{},w=x&&x.rpcTraits||{},m={lane:"graph",fastLane:!1,nonKilling:!1,timeoutLabel:"Task",timeoutErrorCode:"AIRTL_TASK_TIMEOUT",...L.defaults||{},...w.defaults||{}},N=new Set(Array.isArray(w.concurrentLanes)?w.concurrentLanes:Array.isArray(L.concurrentLanes)?L.concurrentLanes:["control"]),R=Array.isArray(w.asyncWrappers)?w.asyncWrappers:Array.isArray(L.asyncWrappers)?L.asyncWrappers:[],B=Object.entries({...L.prefixes||{},...w.prefixes||{}}),re={...L.methods||{},...w.methods||{}},z=STATIC_MANIFEST&&STATIC_MANIFEST.statePushTraits||{},ee=x&&x.statePushTraits||{},we=Array.isArray(ee.ch2ReplayOrder)?ee.ch2ReplayOrder:Array.isArray(z.ch2ReplayOrder)?z.ch2ReplayOrder:[],F=new Set(we),j={...z.setAccumulatorPushes||{},...ee.setAccumulatorPushes||{}},ie=new Map;function ae(P){const Ie=ie.get(P);if(Ie)return Ie;const $e=Object.prototype.hasOwnProperty.call(re,P)?re[P]:null;let S=null;for(const[ve,pe]of B)if(P.startsWith(ve)){S=pe;break}const G=!$e&&!S?m:{...m,...S||{},...$e||{}};return ie.size<512&&ie.set(P,G),G}return{defaults:m,concurrentLanes:N,asyncWrappers:R,ch2ReplayOrder:we,ch2ReplayOrderSet:F,setAccumulatorPushes:j,traitOf:ae,laneOf:P=>ae(P).lane||m.lane,isFastLane:P=>!!ae(P).fastLane,isGraphHandleCall(P){return isGraphLoad(P)?!1:P.startsWith("graph")||TEST_GRAPH_HANDLE_METHODS.has(P)?!0:!!ae(P).graphHandleArg}}}let sessionCounter=0;function isFile(x){try{return!!x&&fs.existsSync(x)&&fs.statSync(x).isFile()}catch{return!1}}function resolveInprocAddonPath(x,L={}){const w=[],m=L&&typeof L.extensionPath=="string"&&L.extensionPath?path.resolve(L.extensionPath):"",N=x?path.resolve(x):"",R=N?path.dirname(N):"",B=N.replace(/\\/g,"/").toLowerCase(),re=__dirname.replace(/\\/g,"/").toLowerCase(),z=B.includes("/.debug/")||B.includes("/build/debug/")||re.includes("/.debug/"),ee=path.resolve(__dirname,"..","..",".."),we=[m?path.join(m,"core","native-bridge","build","Release","airtl-inproc.node"):"",path.join(__dirname,"build","Release","airtl-inproc.node"),R?path.join(R,"build","Release","airtl-inproc.node"):"",path.join(ee,"build","Release","airtl-inproc.node")].filter(Boolean),F=[m?path.join(m,"core","native-bridge","build","Debug","airtl-inproc.node"):"",path.join(__dirname,"build","Debug","airtl-inproc.node"),R?path.join(R,"build","Debug","airtl-inproc.node"):"",path.join(ee,"build","Debug","airtl-inproc.node")].filter(Boolean);w.push(...z?[...F,...we]:[...we,...F]);for(const ie of w)if(isFile(ie))return ie;const j=[m?path.join(m,"core","native-bridge","build","Debug"):"",path.join(__dirname,"build","Debug"),R?path.join(R,"build","Debug"):""].filter(Boolean);for(const ie of j)try{const ae=fs.readdirSync(ie).filter(P=>/^airtl-inproc(?:_[0-9a-f]+)?\.node$/i.test(P)).map(P=>path.join(ie,P)).sort((P,Ie)=>fs.statSync(Ie).mtimeMs-fs.statSync(P).mtimeMs);if(ae[0]&&isFile(ae[0]))return ae[0]}catch{}return""}function resolveDaemonBinary(x,L={}){const w=process.platform==="win32"?"airtl-daemon.exe":"airtl-daemon",m=[];L.daemonPath&&m.push(path.resolve(L.daemonPath)),process.env.AIRTL_DAEMON_PATH&&m.push(path.resolve(process.env.AIRTL_DAEMON_PATH));const N=x?path.resolve(x):"",R=N?path.dirname(N):"",B=N.replace(/\\/g,"/").toLowerCase(),re=B.includes("/.debug/")||B.includes("/build/debug/");N&&path.basename(N).toLowerCase()===w&&m.push(N),m.push(path.join(__dirname,"native",w)),re?m.push(path.join(__dirname,"build","Debug",w),path.join(R,w),path.join(R,"native",w),path.join(R,"build","Debug",w),path.join(__dirname,"..","..","..","build","Debug",w),path.join(__dirname,"build","Release",w),path.join(__dirname,"..","..","..","build","Release",w)):m.push(path.join(__dirname,"build","Release",w),path.join(R,w),path.join(R,"native",w),path.join(R,"build","Release",w),path.join(__dirname,"..","..","..","build","Release",w),path.join(__dirname,"build","Debug",w),path.join(R,"build","Debug",w),path.join(__dirname,"..","..","..","build","Debug",w));for(const z of m)if(isFile(z))return z;throw new Error(`Airtl native daemon binary (${w}) not found. Checked: ${m.slice(0,6).join(", ")}`)}const IO_WORKER_SOURCE=`'use strict';
const { parentPort, workerData } = require('worker_threads');
const { spawn } = require('child_process');
const net = require('net');

const FRAME_HEADER_BYTES = 24;
const ASYNC_UPLINK_BASE = 0x80000000;
const CH_REQ_RESP = 1;
const CH_ASYNC_UPLINK = 3;
const FRAME_FLAG_FAST_LANE = 8;
const FRAME_FLAG_KEEPALIVE = 16;
const LANE_BYTES = 2048;
const LANE_HEADER_BYTES = 16;
const LANE_PAYLOAD_MAX = LANE_BYTES - LANE_HEADER_BYTES;

const stateCtl = new Int32Array(workerData.stateCtlBuf);
const syncCtl = new Int32Array(workerData.syncCtlBuf);
const syncResp = new Uint8Array(workerData.syncRespBuf);
const asyncNotify = new Int32Array(workerData.asyncNotifyBuf);
const progressLanes = [
  {
    hdr: new Int32Array(workerData.progressSlotBuf, 0, 4),
    data: new Uint8Array(workerData.progressSlotBuf, LANE_HEADER_BYTES, LANE_PAYLOAD_MAX),
  },
  {
    hdr: new Int32Array(workerData.progressSlotBuf, LANE_BYTES, 4),
    data: new Uint8Array(workerData.progressSlotBuf, LANE_BYTES + LANE_HEADER_BYTES, LANE_PAYLOAD_MAX),
  },
];
const syncPort = workerData.syncPort;
const asyncPort = workerData.asyncPort;

let child = null;
let socket = null;
let dead = false;
let ready = false;
let activeSyncId = 0;
let stderrTail = '';
let stdoutBuf = '';
let pipeCloseTimer = null;
const outboundQueue = [];

// Framed byte accumulator using a compact cursor to avoid quadratic copies.
let rxBuf = Buffer.alloc(0);
let rxOff = 0;

function fnv1a32(buf) {
  let h = 2166136261;
  for (let i = 0; i < buf.length; i++) h = Math.imul(h ^ buf[i], 16777619) >>> 0;
  return h;
}

function encodeFrame(requestId, channel, flags, payloadBytes) {
  const payload = payloadBytes ? Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength) : Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt32LE(0, 0);
  frame.writeUInt32LE(payload.length >>> 0, 4);
  frame.writeUInt32LE(requestId >>> 0, 8);
  frame.writeUInt16LE(channel & 0xffff, 12);
  frame.writeUInt16LE(flags & 0xffff, 14);
  frame.writeUInt32LE(payload.length ? fnv1a32(payload) : 0, 16);
  frame.writeUInt32LE(0, 20);
  if (payload.length) payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

function writeProgressSlot(payload, flags) {
  if (!payload || payload.length <= 0 || payload.length > LANE_PAYLOAD_MAX) return;
  const laneIdx = (flags & FRAME_FLAG_FAST_LANE) ? 1 : 0;
  const slot = progressLanes[laneIdx];
  const seq = Atomics.load(slot.hdr, 0);
  Atomics.store(slot.hdr, 0, seq + 1);
  slot.data.set(payload, 0);
  Atomics.store(slot.hdr, 1, payload.length);
  Atomics.store(slot.hdr, 2, laneIdx);
  Atomics.store(slot.hdr, 0, seq + 2);
}

function isProgressFrame(payload) {
  return payload.length >= 16 &&
    payload[0] === 0x41 && payload[1] === 0x49 && payload[2] === 0x52 && payload[3] === 0x54 &&
    payload[4] === 0x4c && payload[5] === 0x49 && payload[6] === 0x4f && payload[7] === 0x31;
}

function failAll(reason, exitCode = null, signal = null) {
  if (pipeCloseTimer) { clearTimeout(pipeCloseTimer); pipeCloseTimer = null; }
  if (dead) return;
  dead = true;
  const finalCode = typeof exitCode === 'number' ? exitCode : (child && typeof child.exitCode === 'number' ? child.exitCode : null);
  const finalSignal = (typeof signal === 'string' && signal) ? signal : (child && typeof child.signalCode === 'string' && child.signalCode ? child.signalCode : null);
  Atomics.store(stateCtl, 2, 0);
  Atomics.store(stateCtl, 0, 2);
  Atomics.notify(stateCtl, 0);
  if (activeSyncId !== 0 || Atomics.load(syncCtl, 0) === 1 || Atomics.load(syncCtl, 0) === 2) {
    activeSyncId = 0;
    Atomics.store(syncCtl, 0, 3);
    Atomics.notify(syncCtl, 0);
  }
  const msg = reason || (stderrTail ? 'airtl-daemon exited: ' + stderrTail.trim() : 'airtl-daemon terminated');
  const deadPayload = { type: 'dead', reason: msg, exitCode: finalCode, signal: finalSignal };
  try {
    asyncPort.postMessage(deadPayload);
    Atomics.add(asyncNotify, 0, 1);
    Atomics.notify(asyncNotify, 0);
  } catch (_) {}
  try { parentPort.postMessage(deadPayload); } catch (_) {}
  if (socket) { try { socket.destroy(); } catch (_) {} socket = null; }
  if (child && child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch (_) {}
  }
}

function handleFrame(requestId, channel, flags, payload) {
  if ((flags & FRAME_FLAG_KEEPALIVE) !== 0) {
    parentPort.postMessage({ type: 'event', requestId: requestId >>> 0, flags, payload: new Uint8Array(0) });
    return;
  }
  if (channel === CH_ASYNC_UPLINK || requestId >= ASYNC_UPLINK_BASE) {
    if (isProgressFrame(payload)) {
      writeProgressSlot(payload, flags);
      return;
    }
    const copy = new Uint8Array(payload.length);
    copy.set(payload);
    parentPort.postMessage({ type: 'event', requestId, flags, payload: copy }, [copy.buffer]);
    return;
  }
  if (channel === CH_REQ_RESP && activeSyncId !== 0 && (requestId >>> 0) === (activeSyncId >>> 0)) {
    activeSyncId = 0;
    if (payload.length <= syncResp.length) {
      syncResp.set(payload, 0);
      Atomics.store(syncCtl, 2, payload.length);
    } else {
      const copy = new Uint8Array(payload.length);
      copy.set(payload);
      syncPort.postMessage({ id: requestId >>> 0, flags, payload: copy }, [copy.buffer]);
      Atomics.store(syncCtl, 2, -1);
    }
    Atomics.store(syncCtl, 3, flags);
    Atomics.store(syncCtl, 0, 2);
    Atomics.notify(syncCtl, 0);
    return;
  }
  if (channel === CH_REQ_RESP) {
    const copy = new Uint8Array(payload.length);
    copy.set(payload);
    asyncPort.postMessage({ type: 'response', id: requestId >>> 0, flags, payload: copy }, [copy.buffer]);
    Atomics.add(asyncNotify, 0, 1);
    Atomics.notify(asyncNotify, 0);
  }
}

function onSocketData(chunk) {
  if (rxOff >= rxBuf.length) {
    rxBuf = chunk;
    rxOff = 0;
  } else {
    rxBuf = Buffer.concat([rxOff > 0 ? rxBuf.subarray(rxOff) : rxBuf, chunk]);
    rxOff = 0;
  }
  while (rxBuf.length - rxOff >= FRAME_HEADER_BYTES) {
    const byteLen = rxBuf.readUInt32LE(rxOff + 4);
    const total = FRAME_HEADER_BYTES + byteLen;
    if (rxBuf.length - rxOff < total) break;
    const requestId = rxBuf.readUInt32LE(rxOff + 8);
    const channel = rxBuf.readUInt16LE(rxOff + 12);
    const flags = rxBuf.readUInt16LE(rxOff + 14);
    const payload = rxBuf.subarray(rxOff + FRAME_HEADER_BYTES, rxOff + total);
    rxOff += total;
    handleFrame(requestId, channel, flags, payload);
  }
  if (rxOff > 0) {
    if (rxOff >= rxBuf.length) {
      rxBuf = Buffer.alloc(0);
      rxOff = 0;
    } else if (rxOff > 65536) {
      rxBuf = Buffer.from(rxBuf.subarray(rxOff));
      rxOff = 0;
    }
  }
}

function sendRaw(frame) {
  if (dead) return false;
  if (socket && ready && !socket.destroyed) {
    socket.write(frame);
    return true;
  }
  outboundQueue.push(frame);
  return true;
}

function connectPipe(endpoint) {
  if (dead) return;
  const conn = net.createConnection(endpoint.pipePath);
  socket = conn;
  conn.on('connect', () => {
    if (dead) { conn.destroy(); return; }
    ready = true;
    Atomics.store(stateCtl, 1, (endpoint.pid || (child && child.pid) || 0) | 0);
    Atomics.store(stateCtl, 2, 1);
    Atomics.store(stateCtl, 0, 1);
    Atomics.notify(stateCtl, 0);
    while (outboundQueue.length && !conn.destroyed) conn.write(outboundQueue.shift());
    parentPort.postMessage({ type: 'ready', endpoint });
  });
  conn.on('data', onSocketData);
  const handlePipeDisconnect = msg => {
    if (dead) return;
    if (child && child.exitCode === null && child.signalCode === null) {
      if (!pipeCloseTimer) {
        pipeCloseTimer = setTimeout(() => {
          pipeCloseTimer = null;
          failAll(msg, child ? child.exitCode : null, child ? child.signalCode : null);
        }, 25);
        if (typeof pipeCloseTimer.unref === 'function') pipeCloseTimer.unref();
      }
      return;
    }
    failAll(msg, child ? child.exitCode : null, child ? child.signalCode : null);
  };
  conn.on('error', err => handlePipeDisconnect('Daemon IPC pipe error: ' + err.message));
  conn.on('close', () => handlePipeDisconnect('Daemon IPC pipe closed'));
}

function reapAndExit(signal, killDelayMs, exitDeadlineMs) {
  dead = true;
  if (socket) { try { socket.destroy(); } catch (_) {} socket = null; }
  if (child && child.exitCode === null && child.signalCode === null) {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      process.exit(0);
    };
    child.once('exit', done);
    try { child.kill(signal); } catch (_) { done(); return; }
    if (killDelayMs > 0 && signal !== 'SIGKILL') {
      setTimeout(() => {
        if (!finished && child && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch (_) {}
        }
      }, killDelayMs).unref();
    }
    setTimeout(done, exitDeadlineMs).unref();
    return;
  }
  process.exit(0);
}

parentPort.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'sync') {
    if (dead) {
      Atomics.store(syncCtl, 0, 3);
      Atomics.notify(syncCtl, 0);
      return;
    }
    activeSyncId = msg.id >>> 0;
    sendRaw(encodeFrame(msg.id, msg.channel || CH_REQ_RESP, msg.flags || 0, msg.payload));
    return;
  }
  if (msg.type === 'async') {
    if (dead) {
      try {
        asyncPort.postMessage({ type: 'dead', reason: 'Daemon IPC closed before dispatch' });
        Atomics.add(asyncNotify, 0, 1);
        Atomics.notify(asyncNotify, 0);
      } catch (_) {}
      return;
    }
    sendRaw(encodeFrame(msg.id, msg.channel || CH_REQ_RESP, msg.flags || 0, msg.payload));
    return;
  }
  if (msg.type === 'push') {
    if (!dead) sendRaw(encodeFrame(msg.id || 0, msg.channel || 2, msg.flags || 0, msg.payload));
    return;
  }
  if (msg.type === 'kill') {
    reapAndExit('SIGKILL', 0, 3000);
    return;
  }
  if (msg.type === 'shutdown') {
    try {
      if (socket && !socket.destroyed && msg.payload) {
        socket.write(encodeFrame(msg.id || 0, CH_REQ_RESP, 0, msg.payload));
      }
    } catch (_) {}
    reapAndExit('SIGTERM', 150, 2000);
  }
});

const args = ['--parent-pid', String(workerData.parentPid), '--pool-mb', String(workerData.poolMb || 16)];
if (Array.isArray(workerData.extraArgs)) {
  for (const extraArg of workerData.extraArgs) args.push(String(extraArg));
}
const env = { ...process.env };
delete env.VSCODE_INSPECTOR_OPTIONS;
delete env.NODE_OPTIONS;

child = spawn(workerData.daemonPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
if (child.pid) Atomics.store(stateCtl, 1, child.pid | 0);
child.on('error', err => failAll('Failed to spawn airtl-daemon: ' + err.message));
child.on('exit', (code, signal) => {
  Atomics.store(stateCtl, 3, code === null ? -1 : (code | 0));
  failAll(
    'airtl-daemon exited (code=' + code + ', signal=' + signal + ')' + (stderrTail ? ': ' + stderrTail.trim() : ''),
    code,
    signal
  );
});
child.stderr.on('data', chunk => {
  stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
});
child.stdout.on('data', chunk => {
  if (ready || dead) return;
  stdoutBuf += chunk.toString('utf8');
  let nl;
  while ((nl = stdoutBuf.indexOf('\\n')) >= 0) {
    const line = stdoutBuf.slice(0, nl).trim();
    stdoutBuf = stdoutBuf.slice(nl + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.ready && parsed.endpoint && parsed.endpoint.pipePath) {
        connectPipe(parsed.endpoint);
        return;
      }
    } catch (_) {}
  }
});
`;function create(x={},L={}){let w="",m=L||{};x&&typeof x=="object"?(m=x,w=typeof m.loader=="string"?path.resolve(m.loader):""):w=x?path.resolve(x):"";const N=resolveDaemonBinary(w,m),R=m.timeoutMs||DEFAULT_REQUEST_TIMEOUT_MS,B=m.ioTimeoutMs||DEFAULT_IO_TIMEOUT_MS,re=m.aiInvokeTimeoutMs||DEFAULT_LONG_TASK_TIMEOUT_MS,z=re,ee=m.startupTimeoutMs||15e3,we=m.poolMb||16,F=createTraitResolver(m.metadata),{traitOf:j,laneOf:ie,isFastLane:ae,isGraphHandleCall:P}=F,Ie={requestTimeoutMs:R,ioTimeoutMs:B,aiInvokeTimeoutMs:re,startupTimeoutMs:ee};function $e(e,t){if(e&&e.unboundedLiveness)return 0;const n=Number.isFinite(Ie[e.timeoutMsKey])?Ie[e.timeoutMsKey]:R;if(e.timeoutFromLocatorJson)return parseLocatorTimeoutMs(t,e.timeoutFromLocatorJson,n);const r=Number.isFinite(e.timeoutPadMs)?e.timeoutPadMs:0,o=Number.isFinite(e.minTimeoutMs)?e.minTimeoutMs:0;return Math.max(n+r,o)}let S=null,G=0,ve=0,pe=0,qe=null,rt=0,E=null,oe=null,ot=null,Ge=null,Le=null,_e=null,W=null,le=0,We=null,Ee=null,J="",se={exitCode:null,signal:null},D=!1,K=!1,Ye=0,pt=1,ye=m.metadata||null,he=null,Se=null,Te=null,xe=null;const Qe=new Map,st=new Map,be=new Map,Y=new Map,ge=new Map;function Ce(e,t){if(!e||!Array.isArray(t))return t;const n=Array.isArray(e.graphHandleFields)?e.graphHandleFields:typeof e.graphHandleField=="string"&&e.graphHandleField?[e.graphHandleField]:null;if(!n||n.length===0)return t;const r=Number.isInteger(e.graphHandleArgIndex)?e.graphHandleArgIndex:0,o=t[r];if(!o||typeof o!="object"||Array.isArray(o))return t;let l=null;for(const a of n){if(typeof a!="string"||!a||!Object.prototype.hasOwnProperty.call(o,a))continue;const s=o[a];if(s==null||typeof s!="number"||!Number.isFinite(s)||s<0)continue;const d=Y.get(s);if(d)d.native!==s&&(l||(l={...o}),l[a]=d.native);else{if(e.graphHandleFieldRequired)throw new Error("Airtl graph handle is stale or already released");l||(l={...o}),delete l[a]}}if(!l)return t;const i=t.slice();return i[r]=l,i}const ze=new AsyncLocalStorage,Je=new Set,Ve=new Set;let Ct=0,yt=-1;const Me=new Map,ce=[],C=new Map,me={asyncRequests:0,synchronousRequests:0,synchronousDrains:0,cancelledQueuedRequests:0,cancelledRunningRequests:0},ht=e=>e?e.limit-(performance.now()-e.started-e.ioMs):R;function Pe(){if(le>0)return le;if(E){const e=Atomics.load(E,1);if(e>0)return e}return 0}function Q(){if(!S||!E)return!1;const e=Atomics.load(E,0);if(e===2||e===1&&Atomics.load(E,2)===0)return!1;const t=Pe();if(!t)return e===0;try{return process.kill(t,0),!0}catch{return!1}}function V(){S&&(C.size>0||ce.length>0||he?(S.ref(),W&&typeof W.ref=="function"&&W.ref()):(S.unref(),W&&typeof W.unref=="function"&&W.unref()))}function mt(){Se&&(clearTimeout(Se),Se=null)}function gt(){Se||C.size===0||(Se=setTimeout(Ft,25),typeof Se.unref=="function"&&Se.unref())}function At(e,t,n=!1,r=void 0){if(n)return;const o=j(e),l=o.replayGroup,i=o.replayMode;if(!l||!i||o.replayOnlyWhenOk&&r&&typeof r=="object"&&r.ok===!1)return;if(i==="clearGroup"){be.delete(l);return}if(i==="keyedDelete"){const s=Number.isInteger(o.replayKeyArgIndex)?o.replayKeyArgIndex:0;if(t&&typeof t[s]=="string"){const d=be.get(l);d&&d.keyedMap&&d.keyedMap.delete(t[s])}return}const a={phase:o.replayPhase||"postPush",order:Number.isFinite(o.replayOrder)?o.replayOrder:100,bestEffort:!!o.replayBestEffort,asyncOnly:!!o.replayAsyncOnly,mode:i};if(i==="latestCall"){be.set(l,{...a,single:{method:e,args:Array.isArray(t)?t.slice():[]}});return}if(i==="latestObjectArg"){const s=t&&t[0];if(!s||typeof s!="object")return;let d;if(Array.isArray(o.replayFields)&&o.replayFields.length>0){d={};for(const p of o.replayFields){const A=s[p];d[p]=Array.isArray(A)?A.slice():A||""}}else d={...s};be.set(l,{...a,single:{method:e,args:[d]}});return}if(i==="keyedSet"){const s=Number.isInteger(o.replayKeyArgIndex)?o.replayKeyArgIndex:0,d=t&&typeof t[s]=="string"?t[s]:"";if(!d)return;let p=be.get(l);(!p||!p.keyedMap)&&(p={...a,keyedMap:new Map},be.set(l,p)),p.keyedMap.set(d,{method:e,args:t.slice()});return}if(i==="latestNonEmptyArgs"){if(!Array.isArray(t)||t.length===0)return;be.set(l,{...a,single:{method:e,args:t.slice()}})}}function Xe(e){const t=[];for(const r of be.values())r.phase===e&&t.push(r);t.sort((r,o)=>r.order-o.order);const n=[];for(const r of t)if(r.single)n.push({method:r.single.method,args:r.single.args,bestEffort:r.bestEffort,asyncOnly:r.asyncOnly});else if(r.keyedMap)for(const o of r.keyedMap.values())n.push({method:o.method,args:o.args,bestEffort:r.bestEffort,asyncOnly:r.asyncOnly});return n}function Ze(e,t){if(D||!S||!Q()||K)return!1;const n=++Ye,r=Buffer.from(JSON.stringify({kind:String(e||"PushState"),payload:t===void 0?null:t}),"utf8"),o=new Uint8Array(r.length);return o.set(r),S.postMessage({type:"push",id:n,channel:CHANNEL_STATE_PUSH,flags:0,payload:o},[o.buffer]),!0}function wt(){for(const e of F.ch2ReplayOrder)Qe.has(e)&&Ze(e,Qe.get(e));for(const[e,t]of Qe.entries())F.ch2ReplayOrderSet.has(e)||Object.prototype.hasOwnProperty.call(F.setAccumulatorPushes,e)||Ze(e,t);for(const[e,t]of Object.entries(F.setAccumulatorPushes)){const n=st.get(e);if(n&&n.size>0){const r=t.itemsField||"items",o=t.activeFlagField||"active";Ze(e,{[r]:[...n],[o]:!0})}}}function _t(){if(pe===G)return;const e=G;ve=e;for(const t of Xe("prePush"))if(t.asyncOnly)Re(t.method,t.args,void 0,!0,{skipReplayRecord:!0}).catch(()=>{});else if(t.bestEffort)try{const n=Ce(j(t.method),t.args);Oe(t.method,n,R,!0)}catch{}else{const n=Ce(j(t.method),t.args);Oe(t.method,n,R,!0)}wt();for(const t of Xe("postPush"))if(t.asyncOnly)Re(t.method,t.args,void 0,!0,{skipReplayRecord:!0}).catch(()=>{});else if(t.bestEffort)try{const n=Ce(j(t.method),t.args);Oe(t.method,n,R,!0)}catch{}else{const n=Ce(j(t.method),t.args);Oe(t.method,n,R,!0)}G===e&&(pe=e)}async function Et(){if(pe===G)return;const e=G;if(qe&&rt===e)return qe;ve=e;let t;return t=(async()=>{try{for(const n of Xe("prePush")){const r=Re(n.method,n.args,void 0,!0,{skipReplayRecord:!0});await(n.bestEffort?r.catch(()=>{}):r)}wt();for(const n of Xe("postPush")){const r=Re(n.method,n.args,void 0,!0,{skipReplayRecord:!0});await(n.bestEffort?r.catch(()=>{}):r)}G===e&&(pe=e)}catch(n){throw ve===e&&pe!==e&&(ve=0),n}})().finally(()=>{qe===t&&(qe=null,rt=0)}),qe=t,rt=e,t}function Be(e,t=!1,n=!1){const r=Pe(),o=e||new Error("Airtl runtime closed or changed");if(o.code="AIRTL_NATIVE_PROCESS_FAILED",mt(),Te&&(clearTimeout(Te),Te=null),xe){const i=xe;xe=null,i(o)}const l=[...C.values()];C.clear();for(const i of l)i.cancelled||i.reject(o);for(const i of ce.splice(0))i.reject(o);if(_e){try{_e.close()}catch{}_e=null}if(W){try{W.close()}catch{}W=null}if(S){const i=S;if(S=null,n)try{i.terminate().catch(()=>{})}catch{}else if(t){try{i.unref()}catch{}setTimeout(()=>{try{i.terminate().catch(()=>{})}catch{}},2500).unref?.()}else{let a=!1;try{i.postMessage({type:"kill"}),i.unref(),a=!0}catch{}if(a)setTimeout(()=>{if(r>0)try{process.kill(r,"SIGKILL")}catch{}try{i.terminate().catch(()=>{})}catch{}},3500).unref?.();else{if(r>0)try{process.kill(r,"SIGKILL")}catch{}try{i.terminate().catch(()=>{})}catch{}}}}else if(!t&&r>0)try{process.kill(r,"SIGKILL")}catch{}if(n&&!t&&r>0)try{process.kill(r,"SIGKILL")}catch{}le=0,We=null,Ee=null,E=null,oe=null,ot=null,Ge=null,Le=null}function Mt(e,t,n,r){const o=t&&typeof t.timeoutKind=="string"?t.timeoutKind:null;return o==="io"||o==="progress"?"io-timeout":o==="compute"?"compute-timeout":typeof r=="string"&&r?"signal":typeof n=="number"&&n!==0?"exit":/pipe/i.test(String(e||""))?"pipe-eof":"unknown"}function Pt(e,t,n,r){if(D||G<=0||yt===G)return;yt=G;const o=typeof se.exitCode=="number"?se.exitCode:null,l=typeof se.signal=="string"&&se.signal?se.signal:null,i=r&&typeof r.timeoutKind=="string"&&r.timeoutKind?r.timeoutKind:null,a=String(t||""),s={generation:++Ct,previousPid:e||0,reason:a,hadHandles:!!n,cause:Mt(a,r,o,l),timeoutKind:i,exitCode:o,signal:l};Ve.size&&setImmediate(()=>{if(!D)for(const d of[...Ve])try{d(s)}catch{}})}function v(e,t){const n=new Error("Airtl \u539F\u751F\u89E3\u6790\u8FDB\u7A0B\u5F02\u5E38\u9000\u51FA\u6216\u8D85\u65F6\uFF0C\u64CD\u4F5C\u5DF2\u4E2D\u6B62\u3002\u91CD\u65B0\u8BFB\u53D6\u5DE5\u7A0B\u53EF\u91CD\u8BD5\u3002"+(e?" "+e:""));n.code="AIRTL_NATIVE_PROCESS_FAILED",t&&Object.assign(n,{...t,message:n.message});const r=Pe(),o=Y.size>0;return K=!0,Y.clear(),ge.clear(),Be(n),Pt(r,e||J||n.message,o,t),n}function et(e){const t=e.code==="ERR_RTL_TYPE"?TypeError:e.code==="ERR_RTL_RANGE"?RangeError:e.code==="ERR_RTL_SYNTAX"?SyntaxError:Error,n=new t(e.message);return n.code=e.code,n.diagnostics=e.diagnostics,e.stage!==void 0&&(n.stage=e.stage),n}function De(e,t=!1){if(!e)return;const n=e.check(t);if(n)throw v(n.message,n)}function Bt(e){if((e.flags&FRAME_FLAG_KEEPALIVE)!==0){const r=C.get(e.requestId>>>0);r&&r.nonKilling&&!r.cancelled&&r.taskTimeoutMs>0&&(r.deadline=Date.now()+r.taskTimeoutMs);return}if(!Je.size)return;let t;try{const r=Buffer.from(e.payload.buffer,e.payload.byteOffset,e.payload.byteLength).toString("utf8");t=JSON.parse(r)}catch{t={raw:e.payload}}const n={requestId:e.requestId,flags:e.flags};for(const r of[...Je])try{r(t,n)}catch{}}function St(){const e=new SharedArrayBuffer(16),t=new SharedArrayBuffer(16),n=new SharedArrayBuffer(SYNC_RESP_BUF_BYTES),r=new SharedArrayBuffer(8);Le=new SharedArrayBuffer(PROGRESS_SLOT_BYTES),E=new Int32Array(e),oe=new Int32Array(t),ot=new Uint8Array(n),Ge=new Int32Array(r);const o=new MessageChannel,l=new MessageChannel;_e=o.port1,W=l.port1,typeof _e.unref=="function"&&_e.unref(),J="",se={exitCode:null,signal:null},le=0,We=null,++G,S=new Worker(IO_WORKER_SOURCE,{eval:!0,workerData:{daemonPath:N,parentPid:process.pid,poolMb:we,stateCtlBuf:e,syncCtlBuf:t,syncRespBuf:n,asyncNotifyBuf:r,progressSlotBuf:Le,syncPort:o.port2,asyncPort:l.port2},transferList:[o.port2,l.port2]});const i=S,a=W;i.on("message",s=>{i!==S||!s||typeof s!="object"||(s.type==="ready"?(We=s.endpoint||null,s.endpoint&&s.endpoint.pid&&(le=s.endpoint.pid),!Ee&&le&&(Ee=`daemon-${le}-${++sessionCounter}`)):s.type==="event"?Bt(s):s.type==="dead"&&(J=s.reason||"airtl-daemon terminated",se={exitCode:typeof s.exitCode=="number"?s.exitCode:se.exitCode,signal:typeof s.signal=="string"&&s.signal?s.signal:se.signal},!D&&!K&&!he&&v(J)))}),i.on("error",s=>{i===S&&(J=s?s.message:"Worker thread error",E&&(Atomics.store(E,0,2),Atomics.notify(E,0)))}),i.on("exit",s=>{i===S&&(E&&Atomics.load(E,0)!==2&&(Atomics.store(E,0,2),Atomics.notify(E,0)),!D&&!K&&!he&&v(J||`Daemon I/O worker exited (${s})`))}),a.on("message",s=>{a===W&&it(s)}),V()}function tt(e){const t=Buffer.from(e.buffer,e.byteOffset,e.byteLength).toString("utf8");return wire.unpack(t)}function Dt(e){if(e.type==="dead"){se={exitCode:typeof e.exitCode=="number"?e.exitCode:se.exitCode,signal:typeof e.signal=="string"&&e.signal?e.signal:se.signal},!D&&!K&&!he?v(e.reason||"Async daemon termination"):D||(J=e.reason||"airtl-daemon terminated"),V();return}const t=e.id>>>0,n=C.get(t);if(n){C.delete(t),C.size===0&&mt();try{const r=tt(e.payload);if(r.id>>>0!==n.id>>>0)throw v("Async response sequence mismatch");if(n.nonKilling||(n.budget.finish(r.runtimeProgress),n.workflow&&Number.isFinite(r.runtimeProgress?.ioMs)&&(n.workflow.ioMs+=r.runtimeProgress.ioMs),De(n.budget,!0)),r.error)n.cancelled||n.reject(et(r.error));else{let o=r.value;if(At(n.method,n.rawArgs,n.skipReplayRecord,o),isGraphLoad(n.method)){let l=ge.get(o.handle);l||(l=pt++,ge.set(o.handle,l),Y.set(l,{native:o.handle,refs:0})),Y.get(l).refs++,o={...o,handle:l}}else if(n.method==="graphFree"){const l=Y.get(n.virtual);l&&--l.refs===0&&(Y.delete(n.virtual),ge.delete(l.native))}n.cancelled||n.resolve(o)}je(),V()}catch(r){n.cancelled||n.reject(r),K||v("Invalid async response: "+r.message),V()}}}function it(e){!e||typeof e!="object"||Dt(e)}function at(){for(const e of C.values())if(e.lane==="graph")return!0;for(const e of ce)if(e.lane==="graph")return!0;return!1}const bt=5e3;function Ot(){for(const e of C.values())if(e.lane==="graph"&&e.nonKilling)return e;return null}function Rt(e,t){const n=e.trait||j(e.method),r=n.timeoutErrorCode||F.defaults.timeoutErrorCode,o=n.timeoutLabel||F.defaults.timeoutLabel,l=t?`Timeout waiting for ${o} task ${e.method} (${e.taskTimeoutMs} ms) before ${t}`:`${o} task ${e.method} exceeded its ${e.taskTimeoutMs} ms budget without completing`;return Object.assign(new Error(l),{code:r,timeoutKind:"task",method:t||e.method,blockingMethod:e.method,nonKilling:!0})}function Nt(e,t){const n=Date.now();let r=0,o=0,l=n;const i=new Map;++me.synchronousDrains;for(const a of C.values())a.lane==="graph"&&!a.nonKilling&&(De(a.budget,!0),i.set(a.id,a.budget.metrics.ioMs));for(;at();){if(je(),W){let p=!1;for(;;){const A=receiveMessageOnPort(W);if(!A)break;p=!0,it(A.message)}if(!p&&at()){if(!Q())throw v("Async child termination");for(const g of C.values())g.lane==="graph"&&!g.nonKilling&&De(g.budget);const A=Atomics.load(Ge,0);for(Atomics.wait(Ge,0,A,15);;){const g=receiveMessageOnPort(W);if(!g)break;it(g.message)}}}const a=Date.now(),s=Math.max(0,a-l);l=a;for(const p of C.values())if(p.lane==="graph"&&p.budget&&p.budget.metrics){const A=p.budget.metrics.ioMs;r+=Math.max(0,A-(i.get(p.id)||0)),i.set(p.id,A)}const d=Ot();if(d){o+=s;const p=d.deadline?d.deadline+bt:n+r+t+bt;if(a>=p)throw C.delete(d.id),d.cancelled||d.reject(Rt(d)),je(),V(),Rt(d,e)}else if(a-n-r-o>=t)throw v("Timeout waiting for queued requests before "+e,{timeoutKind:"compute",method:e})}if(K)throw v("Async request failed before synchronous call");return{queueStarted:n,queueIo:r+o}}function Oe(e,t,n=R,r=!1){let o=Date.now(),l=0;if(r||++me.synchronousRequests,ie(e)==="graph"&&at()){const X=Nt(e,n);o=X.queueStarted,l=X.queueIo}const a=++Ye>>>0,s=n-Math.max(0,Date.now()-o-l),d=ae(e)?FRAME_FLAG_FAST_LANE:0,p=d&FRAME_FLAG_FAST_LANE?1:0,A=new RequestBudget(a,e,Le,s,B,{lane:p}),g=e==="graphLoad"&&t.length===1?[t[0],{}]:t,ke=Buffer.from(wire.pack({id:a,method:e,args:g}),"utf8"),U=new Uint8Array(ke.length);for(U.set(ke),Atomics.store(oe,1,a|0),Atomics.store(oe,2,0),Atomics.store(oe,3,0),Atomics.store(oe,0,1),S.postMessage({type:"sync",id:a,channel:CHANNEL_REQ_RESP,flags:d,payload:U},[U.buffer]);;){const X=Atomics.load(oe,0);if(X===2){const Ae=Atomics.load(oe,2);let Z;if(Ae===-1){let O=null;for(;!O;){const ue=_e?receiveMessageOnPort(_e):null;if(ue&&ue.message&&ue.message.payload){if(ue.message.id>>>0===a>>>0){O=ue;break}continue}if(Atomics.load(oe,0)===3||!Q())throw v(J||"Child process terminated");De(A),Atomics.wait(oe,0,2,2)}Z=O.message.payload}else Z=ot.subarray(0,Ae);Atomics.store(oe,0,0);let $;try{$=tt(Z)}catch(O){throw v("Invalid response: "+O.message)}if($.id>>>0!==a>>>0)throw v("Response sequence mismatch");if(A.finish($.runtimeProgress),De(A,!0),$.error)throw et($.error);return $.value}if(X===3||!Q())throw v(J||"Child process terminated");De(A),Atomics.wait(oe,0,1,20)}}function Ft(){if(Se=null,C.size===0){V();return}try{if(!Q()){v(J||"Async child termination"),V();return}const e=Date.now();let t=!1;for(const n of[...C.values()]){if(n.nonKilling){if(n.deadline&&e>=n.deadline){C.delete(n.id),t=!0;const o=n.trait||j(n.method),l=o.timeoutErrorCode||F.defaults.timeoutErrorCode,i=o.timeoutLabel||F.defaults.timeoutLabel,a=Object.assign(new Error(`${i} task ${n.method} exceeded its ${n.taskTimeoutMs} ms budget without completing`),{code:l,timeoutKind:"task",method:n.method});n.cancelled||n.reject(a)}continue}const r=n.budget.check();if(r){v(r.message,r),V();return}}t&&je(),C.size>0?gt():V()}catch(e){K||v(e.message||"Async watchdog failure"),V()}}function qt(e){if(F.concurrentLanes.has(e.lane))return!0;if(e.lane==="fast"){if(e.queueKey===void 0||e.queueKey===null)return!0;for(const t of C.values())if(t.lane==="fast"&&t.queueKey===e.queueKey)return!1;return!0}for(const t of C.values())if(t.lane==="graph")return!1;return!0}function jt(e){try{const t=P(e.method);if(D)throw v("Native runtime unavailable");if(K||!Q()){if(m.defer)throw v("Native runtime changed before dispatch; reload the project");if(isGraphLoad(e.method)||!t)ct();else throw v("Reload the project to restart its parser")}let n,r=e.args;if(t){n=e.args[0];const U=Y.get(n);if(!U)throw new Error("Airtl graph handle is stale or already released");r=[U.native,...e.args.slice(1)]}e.method==="graphLoad"&&r.length===1&&(r=[r[0],{}]);const o=e.trait||j(e.method);r=Ce(o,r);const l=++Ye>>>0,i=!!o.nonKilling;let a=null,s=0,d=0;const p=o.fastLane?FRAME_FLAG_FAST_LANE:0;if(i)s=$e(o,r),d=s>0?Date.now()+s:0;else{const U=ht(e.workflow);if(U<=0)throw v("Workflow non-I/O budget exhausted before "+e.method,{timeoutKind:"compute",method:e.method});const X=p&FRAME_FLAG_FAST_LANE?1:0;a=new RequestBudget(l,e.method,Le,U,B,{lane:X})}const A=Buffer.from(wire.pack({id:l,method:e.method,args:r}),"utf8"),g=new Uint8Array(A.length);g.set(A);const ke={...e,id:l,trait:o,rawArgs:e.args,virtual:n,nonKilling:i,taskTimeoutMs:s,deadline:d,budget:a};C.set(l,ke),e.internal||++me.asyncRequests,V(),S.postMessage({type:"async",id:l,channel:CHANNEL_REQ_RESP,flags:p,payload:g},[g.buffer]),gt()}catch(t){e.reject(t)}}function je(){let e=0;for(;e<ce.length;){const t=ce[e];if(!qt(t)){++e;continue}ce.splice(e,1),jt(t)}V()}function Re(e,t,n,r=!1,o={}){const l=j(e);return new Promise((i,a)=>{ce.push({method:e,args:t,queueKey:n,trait:l,lane:l.lane||F.defaults.lane,internal:r,skipReplayRecord:!!o.skipReplayRecord,resolve:i,reject:a,workflow:ze.getStore()}),je()})}async function kt(){if(D)throw new Error("Airtl native runtime is disposed");if(he)return he;if(S&&Q()&&!K&&E&&Atomics.load(E,0)===1){ye||(ye=await Re("__describe",[],void 0,!0)),await Et();return}he=(async()=>{if(!S||!E||K||Atomics.load(E,0)===2||!Q()){if(Y.clear(),ge.clear(),Be(),D)throw new Error("Airtl native runtime is disposed");K=!1,St()}const t=S;if(await new Promise((n,r)=>{let o=!1;const l=g=>{i(g||new Error("Airtl native runtime closed during startup"))},i=g=>{o||(o=!0,clearTimeout(p),Te===p&&(Te=null),xe===l&&(xe=null),t&&(t.removeListener("message",a),t.removeListener("error",s),t.removeListener("exit",d)),g?r(g):n())},a=g=>{t!==S||!g||typeof g!="object"||(g.type==="ready"?i(null):g.type==="dead"&&i(v(g.reason||"Asynchronous daemon startup failed")))},s=g=>{t===S&&i(v(g&&g.message||J||"Asynchronous daemon worker error"))},d=g=>{t===S&&i(v(J||`Asynchronous daemon worker exited (${g})`))},p=setTimeout(()=>{if(t!==S){i(new Error("Airtl native runtime changed during startup"));return}i(v("Asynchronous runtime startup failed or timed out"))},ee);typeof p.unref=="function"&&p.unref(),Te=p,xe=l,t&&(t.on("message",a),t.on("error",s),t.on("exit",d));const A=E?Atomics.load(E,0):2;A===1?i(null):A===2&&i(v(J||"Asynchronous daemon startup failed"))}),D)throw Be(),new Error("Airtl native runtime is disposed");le=Pe(),Ee||(Ee=`daemon-${le}-${++sessionCounter}`),ye=await Re("__describe",[],void 0,!0),await Et()})(),V();try{return await he}finally{he=null,V()}}function Kt(e){let t=null,n=null,r=null,o=null,l=null,i=null,a=null,s=null,d=0,p="",A=!1,g=!1,ke=0,U=null,X=null,Ae=null,Z=null;const $=[],O=new Map;function ue(){if(d>0)return d;if(n){const f=Atomics.load(n,1);if(f>0)return f}return 0}function fe(){if(!t||!n)return!1;const f=Atomics.load(n,0);if(f===2||f===1&&Atomics.load(n,2)===0)return!1;const u=ue();if(!u)return f===0;try{return process.kill(u,0),!0}catch{return!1}}function te(){t&&(O.size>0||$.length>0||Z?(t.ref(),s&&typeof s.ref=="function"&&s.ref()):(t.unref(),s&&typeof s.unref=="function"&&s.unref()))}function Lt(){U&&(clearTimeout(U),U=null)}function Tt(){U||O.size===0||(U=setTimeout(Gt,25),typeof U.unref=="function"&&U.unref())}function Ne(f,{graceful:u=!1,fromProcessExit:c=!1,keepQueued:h=!1}={}){const y=ue(),T=f||new Error(`Isolated role runtime (${e}) closed`);if(T.code||(T.code="AIRTL_NATIVE_PROCESS_FAILED"),Lt(),X&&(clearTimeout(X),X=null),Ae){const I=Ae;Ae=null,I(T)}const k=[...O.values()];O.clear();for(const I of k)I.cancelled||I.reject(T);if(!h)for(const I of $.splice(0))I.reject(T);if(a){try{a.close()}catch{}a=null}if(s){try{s.close()}catch{}s=null}if(t){const I=t;if(t=null,c)try{I.terminate().catch(()=>{})}catch{}else if(u){try{I.unref()}catch{}setTimeout(()=>{try{I.terminate().catch(()=>{})}catch{}},2500).unref?.()}else{let b=!1;try{I.postMessage({type:"kill"}),I.unref(),b=!0}catch{}if(b)setTimeout(()=>{if(y>0)try{process.kill(y,"SIGKILL")}catch{}try{I.terminate().catch(()=>{})}catch{}},3500).unref?.();else{if(y>0)try{process.kill(y,"SIGKILL")}catch{}try{I.terminate().catch(()=>{})}catch{}}}}else if(!u&&y>0)try{process.kill(y,"SIGKILL")}catch{}if(c&&!u&&y>0)try{process.kill(y,"SIGKILL")}catch{}d=0,n=null,r=null,o=null,l=null,i=null}function M(f,u,c){const h=c&&c.timeoutLabel||e,y=new Error(`Airtl isolated worker (${h}) terminated or timed out.`+(f?" "+f:""));return y.code=u&&u.code||u&&u.timeoutKind&&c&&c.timeoutErrorCode||"AIRTL_NATIVE_PROCESS_FAILED",u&&Object.assign(y,{...u,code:y.code,message:y.message}),A=!0,Ne(y),y}function xt(){const f=new SharedArrayBuffer(16),u=new SharedArrayBuffer(16),c=new SharedArrayBuffer(SYNC_RESP_BUF_BYTES),h=new SharedArrayBuffer(8);i=new SharedArrayBuffer(PROGRESS_SLOT_BYTES),n=new Int32Array(f),r=new Int32Array(u),o=new Uint8Array(c),l=new Int32Array(h);const y=new MessageChannel,T=new MessageChannel;a=y.port1,s=T.port1,typeof a.unref=="function"&&a.unref(),p="",d=0,t=new Worker(IO_WORKER_SOURCE,{eval:!0,workerData:{daemonPath:N,parentPid:process.pid,poolMb:we,extraArgs:[`--role=${e}`],stateCtlBuf:f,syncCtlBuf:u,syncRespBuf:c,asyncNotifyBuf:h,progressSlotBuf:i,syncPort:y.port2,asyncPort:T.port2},transferList:[y.port2,T.port2]});const k=t,I=s;k.on("message",b=>{k!==t||!b||typeof b!="object"||(b.type==="ready"?b.endpoint&&b.endpoint.pid&&(d=b.endpoint.pid):b.type==="dead"&&(p=b.reason||`Isolated worker (${e}) terminated`,!g&&!A&&!Z&&M(p)))}),k.on("error",b=>{k===t&&(p=b?b.message:`Isolated worker (${e}) error`,n&&(Atomics.store(n,0,2),Atomics.notify(n,0)))}),k.on("exit",b=>{k===t&&(n&&Atomics.load(n,0)!==2&&(Atomics.store(n,0,2),Atomics.notify(n,0)),!g&&!A&&!Z&&M(p||`Isolated worker (${e}) exited (${b})`))}),I.on("message",b=>{I===s&&$t(b)}),te()}function $t(f){if(!f||typeof f!="object")return;if(f.type==="dead"){!g&&!A&&!Z&&M(f.reason||`Isolated worker (${e}) terminated`),te();return}const u=f.id>>>0,c=O.get(u);if(c){O.delete(u),O.size===0&&Lt();try{const h=tt(f.payload);if(h.id>>>0!==c.id>>>0)throw M("Async response sequence mismatch",null,c.trait);c.budget.finish(h.runtimeProgress),c.workflow&&Number.isFinite(h.runtimeProgress?.ioMs)&&(c.workflow.ioMs+=h.runtimeProgress.ioMs);const y=c.budget.check(!0);if(y)throw M(y.message,y,c.trait);h.error?c.cancelled||c.reject(et(h.error)):c.cancelled||c.resolve(h.value),nt(),te()}catch(h){c.cancelled||c.reject(h),A||M("Invalid async response: "+h.message,null,c.trait),te()}}}function Gt(){if(U=null,O.size===0){te();return}try{if(!fe()){M(p||`Isolated worker (${e}) terminated`),te();return}for(const f of[...O.values()]){const u=f.budget.check();if(u){M(u.message,u,f.trait),te();return}}O.size>0?Tt():te()}catch(f){A||M(f.message||`Isolated worker (${e}) watchdog failure`),te()}}async function Wt(){if(D||g)throw new Error("Airtl native runtime is disposed");if(Z)return Z;if(!(t&&fe()&&!A&&n&&Atomics.load(n,0)===1)){Z=(async()=>{if(!t||!n||A||Atomics.load(n,0)===2||!fe()){if(Ne(void 0,{keepQueued:!0}),D||g)throw new Error("Airtl native runtime is disposed");A=!1,xt()}const u=t;if(await new Promise((c,h)=>{let y=!1;const T=q=>k(q||new Error(`Isolated worker (${e}) closed during startup`)),k=q=>{y||(y=!0,clearTimeout(de),X===de&&(X=null),Ae===T&&(Ae=null),u&&(u.removeListener("message",I),u.removeListener("error",b),u.removeListener("exit",ne)),q?h(q):c())},I=q=>{u!==t||!q||typeof q!="object"||(q.type==="ready"?k(null):q.type==="dead"&&k(M(q.reason||`Isolated worker (${e}) startup failed`)))},b=q=>{u===t&&k(M(q&&q.message||p||`Isolated worker (${e}) error`))},ne=q=>{u===t&&k(M(p||`Isolated worker (${e}) exited (${q})`))},de=setTimeout(()=>{if(u!==t){k(new Error(`Isolated worker (${e}) changed during startup`));return}k(M(`Isolated worker (${e}) startup timed out`))},ee);typeof de.unref=="function"&&de.unref(),X=de,Ae=T,u&&(u.on("message",I),u.on("error",b),u.on("exit",ne));const Ke=n?Atomics.load(n,0):2;Ke===1?k(null):Ke===2&&k(M(p||`Isolated worker (${e}) startup failed`))}),D||g)throw Ne(),new Error("Airtl native runtime is disposed");d=ue()})(),te();try{return await Z}finally{Z=null,te()}}}function Yt(){if(D||g)throw new Error("Airtl native runtime is disposed");const f=!!(t&&n&&!A&&Atomics.load(n,0)===0&&fe()),u=!!(t&&n&&!A&&Atomics.load(n,0)===1&&fe());!f&&!u&&(Ne(void 0,{keepQueued:!0}),A=!1,xt());const c=Date.now()+ee;for(;n&&Atomics.load(n,0)===0;){const h=c-Date.now();if(h<=0)throw M(`Isolated worker (${e}) startup timed out`);Atomics.wait(n,0,0,Math.min(h,50))}if(!n||Atomics.load(n,0)!==1)throw M(p||`Isolated worker (${e}) failed to start`);d=ue()}function Qt(f){try{if(D||g)throw new Error("Airtl native runtime is disposed");const u=f.trait||j(f.method),c=++ke>>>0,h=u.fastLane?FRAME_FLAG_FAST_LANE:0,y=ht(f.workflow);if(y<=0)throw M("Workflow non-I/O budget exhausted before "+f.method,{timeoutKind:"compute",method:f.method},u);const T=h&FRAME_FLAG_FAST_LANE?1:0,k=new RequestBudget(c,f.method,i,y,B,{lane:T}),I=Buffer.from(wire.pack({id:c,method:f.method,args:f.args}),"utf8"),b=new Uint8Array(I.length);b.set(I);const ne={...f,id:c,trait:u,budget:k};O.set(c,ne),++me.asyncRequests,te(),t.postMessage({type:"async",id:c,channel:CHANNEL_REQ_RESP,flags:h,payload:b},[b.buffer]),Tt()}catch(u){f.reject(u)}}function nt(){if(O.size>0||$.length===0){te();return}if(D||g){const u=new Error("Airtl native runtime is disposed");for(const c of $.splice(0))c.reject(u);return}if(!t||A||!fe()||!n||Atomics.load(n,0)!==1){Z||Wt().then(()=>nt(),u=>{for(const c of $.splice(0))c.reject(u)});return}const f=$.shift();Qt(f)}function zt(f,u,c,h){return new Promise((y,T)=>{$.push({method:f,args:u,queueKey:c,trait:h,resolve:y,reject:T,workflow:ze.getStore()}),nt()})}function Jt(f,u,c){if(D||g)throw new Error("Airtl native runtime is disposed");(A||!fe()||!n||Atomics.load(n,0)!==1)&&Yt(),++me.synchronousRequests;const h=++ke>>>0,y=c.fastLane?FRAME_FLAG_FAST_LANE:0,T=y&FRAME_FLAG_FAST_LANE?1:0,k=new RequestBudget(h,f,i,R,B,{lane:T}),I=Buffer.from(wire.pack({id:h,method:f,args:u}),"utf8"),b=new Uint8Array(I.length);for(b.set(I),Atomics.store(r,1,h|0),Atomics.store(r,2,0),Atomics.store(r,3,0),Atomics.store(r,0,1),t.postMessage({type:"sync",id:h,channel:CHANNEL_REQ_RESP,flags:y,payload:b},[b.buffer]);;){const ne=Atomics.load(r,0);if(ne===2){const Ke=Atomics.load(r,2);let q;if(Ke===-1){let Ue=null;for(;!Ue;){const He=a?receiveMessageOnPort(a):null;if(He&&He.message&&He.message.payload){if(He.message.id>>>0===h>>>0){Ue=He;break}continue}if(Atomics.load(r,0)===3||!fe())throw M(p||`Isolated worker (${e}) terminated`,null,c);const dt=k.check();if(dt)throw M(dt.message,dt,c);Atomics.wait(r,0,2,2)}q=Ue.message.payload}else q=o.subarray(0,Ke);Atomics.store(r,0,0);let Fe;try{Fe=tt(q)}catch(Ue){throw M("Invalid response: "+Ue.message,null,c)}if(Fe.id>>>0!==h>>>0)throw M("Response sequence mismatch",null,c);k.finish(Fe.runtimeProgress);const ft=k.check(!0);if(ft)throw M(ft.message,ft,c);if(Fe.error)throw et(Fe.error);return Fe.value}if(ne===3||!fe())throw M(p||`Isolated worker (${e}) terminated`,null,c);const de=k.check();if(de)throw M(de.message,de,c);Atomics.wait(r,0,1,20)}}function Vt(f,u){let c=0;const h=()=>Object.assign(new Error("Airtl async request superseded"),{code:"AIRTL_REQUEST_SUPERSEDED"});for(let y=$.length-1;y>=0;--y){const T=$[y];T.queueKey===f&&($.splice(y,1),T.reject(h()),++c,++me.cancelledQueuedRequests)}if(u){let y=!1;for(const[T,k]of[...O.entries()])k.queueKey===f&&!k.cancelled&&(k.cancelled=!0,O.delete(T),k.reject(h()),++c,++me.cancelledRunningRequests,y=!0);y&&(A=!1,Ne(h(),{keepQueued:!0}),nt())}return c}function Xt(f=!1){g=!0;const u=t;let c=!1;if(!f&&u&&fe())try{const h=++ke,y=Buffer.from(wire.pack({id:h,method:"__shutdown",args:[]}),"utf8"),T=new Uint8Array(y.length);T.set(y),u.postMessage({type:"shutdown",id:h,payload:T},[T.buffer]),c=!0}catch{}Ne(void 0,{graceful:c&&!f,fromProcessExit:f})}return{enqueueAsync:zt,callSync:Jt,cancelAsync:Vt,shutdown:Xt,info:()=>({pid:ue()||null,alive:fe(),failed:A})}}function It(e){let t=Me.get(e);return t||(t=Kt(e),Me.set(e,t)),t}function H(e,t,n){const r=j(e);return r.isolatedRole?It(r.isolatedRole).enqueueAsync(e,t,n,r):!m.defer&&(!Q()||pe===G)||!he&&S&&Q()&&!K&&E&&Atomics.load(E,0)===1&&pe===G?Re(e,t,n):kt().then(()=>Re(e,t,n))}function lt(e,t=!1){if(e==null)return 0;let n=0;for(const o of Me.values())n+=o.cancelAsync(e,t);const r=()=>Object.assign(new Error("Airtl async request superseded"),{code:"AIRTL_REQUEST_SUPERSEDED"});for(let o=ce.length-1;o>=0;--o){const l=ce[o];l.queueKey===e&&(ce.splice(o,1),l.reject(r()),++n,++me.cancelledQueuedRequests)}if(t)for(const o of C.values())o.queueKey===e&&!o.cancelled&&(o.cancelled=!0,o.reject(r()),++n,++me.cancelledRunningRequests);return n}function ct(){if(D)throw new Error("Airtl native runtime is disposed");const e=!!(S&&E&&!K&&Atomics.load(E,0)===0&&Q()),t=!!(S&&E&&!K&&Atomics.load(E,0)===1&&Q());!e&&!t&&(Y.clear(),ge.clear(),Be(),K=!1,St());const n=Date.now()+ee;for(;E&&Atomics.load(E,0)===0;){const r=n-Date.now();if(r<=0)throw v("Native daemon startup timed out");Atomics.wait(E,0,0,Math.min(r,50))}if(!E||Atomics.load(E,0)!==1)throw v(J||"Native daemon failed to start");le=Pe(),Ee||(Ee=`daemon-${le}-${++sessionCounter}`),(!ye||!t)&&(ye=Oe("__describe",[],ee,!0)),_t()}function ut(e,t){const n=j(e);if(n.isolatedRole)return It(n.isolatedRole).callSync(e,t,n);const r=P(e);if(D)throw new Error("Airtl native runtime is disposed");if(K||!Q()||!E||Atomics.load(E,0)!==1){if(e==="graphFree")return;if(isGraphLoad(e)||!r)ct();else throw v("Reload the project to restart its parser")}else pe!==G&&_t();let o;const l=t;if(r){o=t[0];const a=Y.get(o);if(!a){if(e==="graphFree")return;throw new Error("Airtl graph handle is stale or already released")}t=[a.native,...t.slice(1)]}t=Ce(j(e),t);const i=Oe(e,t);if(isGraphLoad(e)){let a=ge.get(i.handle);return a||(a=pt++,ge.set(i.handle,a),Y.set(a,{native:i.handle,refs:0})),Y.get(a).refs++,{...i,handle:a}}if(e==="graphFree"){const a=Y.get(o);a&&--a.refs===0&&(Y.delete(o),ge.delete(a.native))}return At(e,l,!1,i),i}function Ut(e,t){const n=String(e||"PushState"),r=Object.prototype.hasOwnProperty.call(F.setAccumulatorPushes,n)?F.setAccumulatorPushes[n]:null;if(r&&t&&typeof t=="object"){const o=r.itemsField||"items",l=r.singleItemField||"item",i=r.activeFlagField||"active",a=Array.isArray(t[o])?t[o].filter(Boolean):typeof t[l]=="string"&&t[l]?[t[l]]:[];let s=st.get(n);s||(s=new Set,st.set(n,s));for(const d of a)t[i]===!1?s.delete(d):s.add(d)}else r||Qe.set(n,t===void 0?null:t);return Ze(n,t)}function Ht(e){if(typeof e!="function")throw new TypeError("onDaemonEvent requires a function");return Je.add(e),()=>{Je.delete(e)}}if(m.defer||ct(),!ye)throw new Error("Deferred native runtime requires its build manifest");const _={...ye.values||{}};for(const e of ye.functions||[])_[e]=(...t)=>ut(e,t);if(_.isNative=()=>!0,_.nativeError=()=>null,m.defer&&m.metadata?.version&&(_.version=()=>m.metadata.version),_.readyAsync=kt,_.pushState=Ut,_.onDaemonEvent=Ht,_.onRuntimeReset=e=>{if(typeof e!="function")throw new TypeError("onRuntimeReset requires a function");return Ve.add(e),{dispose:()=>{Ve.delete(e)}}},_.getDaemonEndpoint=()=>We,_.resolveAddonPath=(e={})=>resolveInprocAddonPath(w,e),_.daemonRpcAsync=(e,...t)=>H(String(e),t),_.daemonRpc=(e,...t)=>ut(String(e),t),process.env.AIRTL_TEST_MODE==="1"){const e=["_jvalEcho","_compileScene","_refineScene","_p0DesignStats","_p0ClearSceneLru","_testRetainContext","_testInspectContext","_testPickSimTop","_testCryptoParity","_testSha256Parity","_testCrc32cParity","_testRtlAnalysisVerifyEvidenceFiles","_testRtlAnalysisStableRef","_testRtlAnalysisEnumerate","_testRtlAnalysisReadSource","_testRtlAnalysisBuildManifest","_testRtlAnalysisManifestHash","_testRtlAnalysisReadSlice","_testRtlAnalysisStorePublish","_testRtlAnalysisStorePublishOverview","_testRtlAnalysisStoreGet","_testRtlAnalysisStoreGetOverview","_testRtlAnalysisStoreInvalidateFile","_licenseJudge","_licenseParseDate","_licenseDayDiff","_licenseMac","_licenseSetLayerSamples","_runtimeTestWork"];for(const t of e)_[t]=(...n)=>ut(t,n),_[t+"Async"]=(...n)=>H(t,n)}_.__progressSlot=()=>Le,_.withRequestBudget=(e,t=R)=>ze.run({started:performance.now(),ioMs:0,limit:t},e),_.diskIoAsync=async(e,t,n)=>{const r=ze.getStore(),o=performance.now();let l;try{return await Promise.race([n(),new Promise((i,a)=>{l=setTimeout(()=>a(Object.assign(new Error(`Disk I/O did not respond: ${e} ${t}`),{code:"AIRTL_IO_TIMEOUT",timeoutKind:"io",operation:e,path:t})),B)})])}finally{clearTimeout(l),r&&(r.ioMs+=performance.now()-o)}},_.projectLoadAsync=(...e)=>H("projectLoad",e),_.svParseTextAsync=(...e)=>H("svParseText",e),_.svFormatTokensAsync=(...e)=>H("svFormatTokens",e),_.svParseTextLatestAsync=(e,...t)=>(lt(e),H("svParseText",t,e)),_.svIndexTextAsync=(...e)=>H("svIndexText",e),_.svIndexTextLatestAsync=(e,...t)=>(lt(e,!!j("svIndexText").isolatedRole),H("svIndexText",t,e)),_.cancelAsync=lt,_.graphLoadAsync=(...e)=>H("graphLoad",e),_.graphLoadCheckpointAsync=(...e)=>H("graphLoadCheckpoint",e),_.graphSaveCheckpointAsync=(...e)=>H("graphSaveCheckpoint",e);for(const e of["licenseMachineId","licenseUseDefault","licenseSetLicense"])_[e+"Async"]=(...t)=>H(e,t);for(const e of F.asyncWrappers)_[e+"Async"]=(...t)=>H(e,t);_.renderSceneAsync=(...e)=>H("renderScene",e),_.refineSceneAsync=(...e)=>H("refineScene",e),_.renderSceneQueuedAsync=(e,...t)=>H("renderScene",t,e),_.refineSceneQueuedAsync=(e,...t)=>H("refineScene",t,e),_.__runtimeInfo=()=>({isolated:!0,daemon:!0,pid:Pe()||null,alive:Q(),session:Ee,nativePath:ye&&ye.nativePath||N,addonPath:resolveInprocAddonPath(w),failed:K,disposed:D,queuedRequests:ce.length,runningRequest:C.size>0,inflightRequests:C.size,isolatedRoles:Object.fromEntries([...Me.entries()].map(([e,t])=>[e,t.info()])),...me}),_.__shutdown=()=>{D=!0;for(const n of Me.values())n.shutdown(!1);const e=S;let t=!1;if(e&&Q())try{const n=++Ye,r=Buffer.from(wire.pack({id:n,method:"__shutdown",args:[]}),"utf8"),o=new Uint8Array(r.length);o.set(r),e.postMessage({type:"shutdown",id:n,payload:o},[o.buffer]),t=!0}catch{}Be(void 0,t),process.removeListener("exit",vt)};const vt=()=>{for(const e of Me.values())e.shutdown(!0);Be(void 0,!1,!0)};return process.once("exit",vt),_}module.exports={create,resolveDaemonBinary};
