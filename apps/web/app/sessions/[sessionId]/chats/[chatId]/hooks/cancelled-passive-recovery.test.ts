import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

function actualHook(code: string) {
  const result = spawnSync(process.execPath, ["-e", code], {
    cwd: new URL("../../../../../../", import.meta.url),
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

test("remote cancelled receipt retries passive snapshot, observes later completion without attaching", () => {
  expect(
    actualHook(`
import { mock } from "bun:test";
const layouts=[],effects=[];
mock.module("react",()=>({useRef:v=>({current:v}),useCallback:v=>v,useLayoutEffect:f=>layouts.push(f),useEffect:f=>effects.push(f)}));
let poll, probes=0, retries=0, now=100000;
const attempts=[], stored=new Map();
Date.now=()=>now;
globalThis.window={addEventListener(){},removeEventListener(){},setInterval(f){poll=f;return 1},clearInterval(){},sessionStorage:{getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)}};
globalThis.document={visibilityState:"visible",addEventListener(){},removeEventListener(){}};
globalThis.fetch=async()=>{
  probes++;
  const status=probes<=5?"cancelled":probes<=7?"running":"completed";
  return new Response(JSON.stringify({chats:[{id:"fixture-chat",status,isStreaming:status==="running",assistantCheckpointRevision:status==="completed"?12:9,activeStreamId:status==="running"?"wrun_new":null,lastSettledStreamId:status==="completed"?"wrun_new":"wrun_old"}]}))
};
const latch=await import("./lib/chat/stop-latch.ts");
const {useStreamRecovery}=await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-stream-recovery.ts");
useStreamRecovery({sessionId:"fixture-session",chatId:"fixture-chat",status:"ready",isChatInFlight:false,hasAssistantRenderableContent:true,hasPendingTurn:false,retryChatStream(){retries++;return true},onReconcileSnapshot(expected){attempts.push({now,status:expected.status,revision:expected.minimumRevision});return attempts.length>1}});
layouts.forEach(f=>f());effects.forEach(f=>f());
for(let i=0;i<10;i++){now+=2500;poll();await new Promise(r=>setTimeout(r,0))}
const remote=latch.hasRemoteChatCancellation("fixture-chat");
const persisted=latch.isChatStoppedByUser("fixture-chat");
latch.markChatStoppedByUser("fixture-chat");
now+=2500;poll();await new Promise(r=>setTimeout(r,0));
console.log(JSON.stringify({probes,retries,attempts,remote,persisted,explicit:latch.isChatStoppedByUser("fixture-chat")}));
`),
  ).toEqual({
    probes: 10,
    retries: 0,
    attempts: [
      { now: 102500, status: "cancelled", revision: 9 },
      { now: 112500, status: "cancelled", revision: 9 },
      { now: 120000, status: "completed", revision: 12 },
    ],
    remote: true,
    persisted: false,
    explicit: true,
  });
});

test.each(["ssr-cancel", "mount", "retry-cancel", "retry-recheck"] as const)(
  "actual runtime %s remote cancellation blocks auto resume and submit without setting old Stop latch",
  (mode) => {
    expect(
      actualHook(`
import {mock} from "bun:test";
const layouts=[],effects=[];
mock.module("react",()=>({useRef:v=>({current:v}),useCallback:v=>v,useMemo:f=>f(),useState:v=>[v,()=>{}],useSyncExternalStore:(_s,g)=>g(),useLayoutEffect:f=>layouts.push(f),useEffect:f=>effects.push(f)}));
const mode = ${JSON.stringify(mode)};
let config,reads=0,resumes=0,sends=0,regenerates=0,stops=0,posts=0;
const store=new Map([["entry:user-stopped-chats", JSON.stringify(["old-ambiguous"])]]);
globalThis.window={sessionStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}};
const instance={status:"ready",messages:[],stop:async()=>{stops++},setMessages(){},clearError(){},resumeStream:async()=>{resumes++},sendMessage:async()=>{sends++},regenerate:async()=>{regenerates++},addToolOutput:async()=>{},addToolApprovalResponse:async()=>{}};
mock.module("@ai-sdk/react",()=>({useChat:()=>instance}));
mock.module("sonner",()=>({toast:{error(){}}}));
class Transport{getActiveWorkflowRunId(){return null}hasActiveSendMessages(){return false}getLastChunkReceivedAt(){return 0}getLastUiChunkReceivedAt(){return 0}}
mock.module("@/lib/abortable-chat-transport",()=>({AbortableChatTransport:Transport}));
mock.module("@/components/sidebar-billing-widget",()=>({triggerBillingSync(){}}));
mock.module("@/lib/chat-instance-manager",()=>({getOrCreateChatInstance:(_id,c)=>{config=c;return {instance,transport:new Transport(),alreadyExisted:false}},abortChatInstanceTransport(){}}));
mock.module("@/lib/chat-route-cleanup",()=>({cleanupChatRouteOnUnmount(){}}));
mock.module("@/lib/team/role-models-store",()=>({getTeamRoleModelsSnapshot(){return {}}}));
mock.module("@/lib/workspace-status-store",()=>({clearChatWorkspaceStatus(){},getChatWorkspaceStatusSnapshot(){return null},setChatWorkspaceStatus(){},subscribeChatWorkspaceStatus(){return ()=>{}}}));
globalThis.fetch=async(url,init)=>{if(init?.method==="POST"){posts++;return new Response("{}")}reads++;const running=mode==="retry-recheck"&&reads===1;return new Response(JSON.stringify({status:running?"running":"cancelled",isStreaming:running,messages:[]}))};
const latch=await import("./lib/chat/stop-latch.ts");
const {useSessionChatRuntime,shouldAutoSubmit}=await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-session-chat-runtime.ts");
const runtime=useSessionChatRuntime({sessionId:"fixture-session",chatId:"fixture-chat",initialMessages:[],initialChatActiveStreamId:null,initialChatStatus:mode==="ssr-cancel"?"cancelled":"completed",contextLimit:null});
layouts.forEach(f=>f());if(mode==="mount"||mode==="ssr-cancel")effects.forEach(f=>f());else runtime.retryChatStream({auto:true});
for(let i=0;i<5;i++)await new Promise(r=>setTimeout(r,0));
const approval=[{id:"m",role:"assistant",parts:[{type:"tool-ask_user_question",toolCallId:"t",state:"output-available",input:{},output:{}}]}];
const observed={reads,remote:latch.hasRemoteChatCancellation("fixture-chat"),persisted:latch.isChatStoppedByUser("fixture-chat"),baseline:shouldAutoSubmit({messages:approval}),auto:config.sendAutomaticallyWhen({messages:approval}),retry:runtime.retryChatStream({auto:true})};
await runtime.chat.resumeStream();await runtime.chat.sendMessage({text:"implicit"});await runtime.chat.regenerate();
const blocked={resumes,sends,regenerates,posts};
// Same explicit clear invoked by composer submission: it does not clear
// any other ambiguous persisted stop; normal SDK interaction can proceed.
await runtime.sendExplicitMessage({text:"explicit new prompt"});
const cleared={remote:latch.hasRemoteChatCancellation("fixture-chat"),sends,auto:config.sendAutomaticallyWhen({messages:approval})};
await runtime.stopChatStream();
const explicit={stops,posts,local:latch.isChatStoppedByUser("fixture-chat"),oldLatch:latch.isChatStoppedByUser("old-ambiguous")};
console.log(JSON.stringify({observed,blocked,cleared,explicit}));
`),
    ).toEqual({
      observed: {
        reads: mode === "retry-recheck" ? 2 : 1,
        remote: true,
        persisted: false,
        baseline: true,
        auto: false,
        retry: false,
      },
      blocked: {
        resumes: mode === "retry-recheck" ? 1 : 0,
        sends: 0,
        regenerates: 0,
        posts: 0,
      },
      cleared: { remote: false, sends: 1, auto: true },
      explicit: { stops: 1, posts: 1, local: true, oldLatch: true },
    });
  },
);

test("cancellation probe begun before a new explicit action cannot mark the new turn", () => {
  expect(
    actualHook(`
import { mock } from "bun:test";
const layouts=[],effects=[];
mock.module("react",()=>({useRef:v=>({current:v}),useCallback:v=>v,useLayoutEffect:f=>layouts.push(f),useEffect:f=>effects.push(f)}));
let poll, complete, probes=0, retries=0, now=100000;
const attempts=[];
Date.now=()=>now;
globalThis.window={addEventListener(){},removeEventListener(){},setInterval(f){poll=f;return 1},clearInterval(){},sessionStorage:{getItem(){return null},setItem(){},removeItem(){}}};
globalThis.document={visibilityState:"visible",addEventListener(){},removeEventListener(){}};
const response=status=>new Response(JSON.stringify({chats:[{id:"fixture-race",status,isStreaming:false,assistantCheckpointRevision:status==="completed"?11:9,lastSettledStreamId:status==="completed"?"wrun_new":"wrun_old"}]}));
globalThis.fetch=()=>{probes++;return probes===1?new Promise(resolve=>{complete=resolve}):Promise.resolve(response("completed"))};
const latch=await import("./lib/chat/stop-latch.ts");
const {useStreamRecovery}=await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-stream-recovery.ts");
useStreamRecovery({sessionId:"fixture-session",chatId:"fixture-race",status:"ready",isChatInFlight:false,hasAssistantRenderableContent:true,hasPendingTurn:false,retryChatStream(){retries++;return true},onReconcileSnapshot(expected){attempts.push(expected.status);return true}});
layouts.forEach(f=>f());effects.forEach(f=>f());
now+=2500;poll();await Promise.resolve(); // Ensure the scheduled read has dispatched.
latch.clearChatStoppedByUser("fixture-race");
complete(response("cancelled"));await new Promise(r=>setTimeout(r,0));
now+=2500;poll();await new Promise(r=>setTimeout(r,0));
console.log(JSON.stringify({probes,retries,attempts,remote:latch.hasRemoteChatCancellation("fixture-race")}));
`),
  ).toEqual({
    probes: 2,
    retries: 0,
    attempts: ["completed"],
    remote: false,
  });
});

test.each(["success", "stop", "sdk-error", "unmount"] as const)(
  "queued explicit send preserves one-shot intent through old reader replacement (%s)",
  (mode) => {
    expect(
      actualHook(`
import {mock} from "bun:test";
const layouts=[],effects=[];
mock.module("react",()=>({useRef:v=>({current:v}),useCallback:v=>v,useMemo:f=>f(),useState:v=>[v,()=>{}],useSyncExternalStore:(_s,g)=>g(),useLayoutEffect:f=>layouts.push(f),useEffect:f=>effects.push(f)}));
let release, sends=0, resumes=0, posts=0, config;
const old=new Promise(r=>release=r);
const store=new Map();globalThis.window={sessionStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}};
const instance={status:"ready",messages:[],stop:async()=>{},setMessages(){},clearError(){},resumeStream:async()=>{resumes++;await old},sendMessage:async()=>{sends++;if(${JSON.stringify(mode === "sdk-error")})throw Error("synthetic SDK failure")},regenerate:async()=>{},addToolOutput:async()=>{},addToolApprovalResponse:async()=>{}};
mock.module("@ai-sdk/react",()=>({useChat:()=>instance}));mock.module("sonner",()=>({toast:{error(){}}}));class Transport{getActiveWorkflowRunId(){return null}hasActiveSendMessages(){return false}getLastChunkReceivedAt(){return 0}getLastUiChunkReceivedAt(){return 0}}
mock.module("@/lib/abortable-chat-transport",()=>({AbortableChatTransport:Transport}));mock.module("@/components/sidebar-billing-widget",()=>({triggerBillingSync(){}}));mock.module("@/lib/chat-instance-manager",()=>({getOrCreateChatInstance:(_id,c)=>{config=c;return {instance,transport:new Transport(),alreadyExisted:false}},abortChatInstanceTransport(){}}));mock.module("@/lib/chat-route-cleanup",()=>({cleanupChatRouteOnUnmount(){}}));mock.module("@/lib/team/role-models-store",()=>({getTeamRoleModelsSnapshot(){return {}}}));mock.module("@/lib/workspace-status-store",()=>({clearChatWorkspaceStatus(){},getChatWorkspaceStatusSnapshot(){return null},setChatWorkspaceStatus(){},subscribeChatWorkspaceStatus(){return ()=>{}}}));
globalThis.fetch=async(_url,init)=>{if(init?.method==="POST")posts++;return new Response("{}")};
const latch=await import("./lib/chat/stop-latch.ts");const {useSessionChatRuntime}=await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-session-chat-runtime.ts");
const runtime=useSessionChatRuntime({sessionId:"fixture",chatId:"fixture-race",initialMessages:[],initialChatActiveStreamId:null,initialChatStatus:"completed",contextLimit:null});const cleanups=layouts.map(f=>f());
const reader=runtime.chat.resumeStream();await Promise.resolve();
const explicit=runtime.sendExplicitMessage({text:"explicit"}).then(()=>true,()=>false);
await new Promise(r=>setTimeout(r,0));
const pending=latch.hasPendingExplicitChatSend("fixture-race");
const duplicate=await runtime.sendExplicitMessage({text:"duplicate explicit"}).then(()=>true,()=>false);
const cancelAccepted=latch.markRemoteChatCancellation("fixture-race");
const approval=[{id:"m",role:"assistant",parts:[{type:"tool-ask_user_question",toolCallId:"t",state:"output-available",input:{},output:{}}]}];
const automatic=config.sendAutomaticallyWhen({messages:approval});
await runtime.chat.sendMessage({text:"implicit"});
if(${JSON.stringify(mode === "stop")})await runtime.stopChatStream();
if(${JSON.stringify(mode === "unmount")})cleanups.forEach(f=>f?.());
release();await reader;const sent=await explicit;
console.log(JSON.stringify({pending,duplicate,cancelAccepted,automatic,sends,resumes,posts,sent,remote:latch.hasRemoteChatCancellation("fixture-race"),local:latch.isChatStoppedByUser("fixture-race"),pendingAfter:latch.hasPendingExplicitChatSend("fixture-race")}));
`),
    ).toEqual({
      pending: true,
      duplicate: false,
      cancelAccepted: false,
      automatic: false,
      sends: mode === "stop" || mode === "unmount" ? 0 : 1,
      resumes: 1,
      posts: mode === "stop" ? 1 : 0,
      sent: mode === "success",
      remote: false,
      local: mode === "stop",
      pendingAfter: false,
    });
  },
);

test("awaited cancelled reader detach cannot apply stale transcript after a new explicit submit", () => {
  expect(
    actualHook(`
import {mock} from "bun:test";
const layouts=[],effects=[];
mock.module("react",()=>({useRef:v=>({current:v}),useCallback:v=>v,useMemo:f=>f(),useState:v=>[v,()=>{}],useSyncExternalStore:(_s,g)=>g(),useLayoutEffect:f=>layouts.push(f),useEffect:f=>effects.push(f)}));
let release, entered, sends=0, resumes=0, merges=0, posts=0;
const detached=new Promise(r=>release=r), stopping=new Promise(r=>entered=r);
const store=new Map();globalThis.window={sessionStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}};
const instance={status:"streaming",messages:[],stop:async()=>{entered();await detached},setMessages(){merges++},clearError(){},resumeStream:async()=>{resumes++},sendMessage:async()=>{sends++},regenerate:async()=>{},addToolOutput:async()=>{},addToolApprovalResponse:async()=>{}};
mock.module("@ai-sdk/react",()=>({useChat:()=>instance}));mock.module("sonner",()=>({toast:{error(){}}}));class Transport{getActiveWorkflowRunId(){return null}hasActiveSendMessages(){return false}getLastChunkReceivedAt(){return 0}getLastUiChunkReceivedAt(){return 0}}
mock.module("@/lib/abortable-chat-transport",()=>({AbortableChatTransport:Transport}));mock.module("@/components/sidebar-billing-widget",()=>({triggerBillingSync(){}}));mock.module("@/lib/chat-instance-manager",()=>({getOrCreateChatInstance:()=>({instance,transport:new Transport(),alreadyExisted:false}),abortChatInstanceTransport(){}}));mock.module("@/lib/chat-route-cleanup",()=>({cleanupChatRouteOnUnmount(){}}));mock.module("@/lib/team/role-models-store",()=>({getTeamRoleModelsSnapshot(){return {}}}));mock.module("@/lib/workspace-status-store",()=>({clearChatWorkspaceStatus(){},getChatWorkspaceStatusSnapshot(){return null},setChatWorkspaceStatus(){},subscribeChatWorkspaceStatus(){return ()=>{}}}));
globalThis.fetch=async(_url,init)=>{if(init?.method==="POST")posts++;return new Response(JSON.stringify({status:"cancelled",isStreaming:false,messages:[{id:"stale",role:"assistant",parts:[{type:"text",text:"old transcript"}]}]}))};
const latch=await import("./lib/chat/stop-latch.ts");const {useSessionChatRuntime}=await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-session-chat-runtime.ts");
const runtime=useSessionChatRuntime({sessionId:"fixture",chatId:"fixture-detach",initialMessages:[],initialChatActiveStreamId:"wrun_old",initialChatStatus:"running",contextLimit:null});layouts.forEach(f=>f());
runtime.retryChatStream({auto:true});await stopping;
const observed=latch.hasRemoteChatCancellation("fixture-detach");
await runtime.sendExplicitMessage({text:"new explicit"});
release();for(let i=0;i<5;i++)await new Promise(r=>setTimeout(r,0));
console.log(JSON.stringify({observed,sends,resumes,merges,posts,remote:latch.hasRemoteChatCancellation("fixture-detach")}));
`),
  ).toEqual({
    observed: true,
    sends: 1,
    resumes: 0,
    merges: 0,
    posts: 0,
    remote: false,
  });
});
