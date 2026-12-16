import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Connection, ThreadInstance } from '../src/Thread.js';

function fixture(t, respond) {
 const rpc=new EventEmitter(); rpc.readyState=1;
 const cancelled=[];
 rpc.cancelRequest=id=>cancelled.push(id);
 const send=(q,body)=>rpc.emit('message',Buffer.from(JSON.stringify({action:q.action,requestId:q.requestId,status:'success',...body})));
 rpc.send=raw=>{const q=JSON.parse(raw);setImmediate(()=>respond(q,body=>send(q,body),send));};
 const connection=new Connection(rpc,'key','test');connection.isConnected=true;
 t.after(()=>rpc.emit('close'));
 return {thread:new ThreadInstance(connection,'thread-a','rulebook','processor','owner',{}),connection,rpc,cancelled};
}
test('can waits for eligibility and attaches its invocation to the next report',async t=>{
 let requests=0;
 const {thread}=fixture(t,(q,send)=>{
  if(q.action==='can'){requests++;assert.equal(q.await,true);setTimeout(()=>send({decision:'allowed',invocationId:q.invocationId}),30);}
  else if(q.action==='recordThreadEvent'){assert.ok(q.invocationId);assert.equal(q.idempotencyKey,q.invocationId);assert.equal(q.waitFor,true);send({stepId:'event-1',validation:{decision:'passed',stepId:'event-1'}});}
  else send({decision:'passed',stepId:q.stepId});
 });
 await thread.can('charge');const {result}=await thread.step('charge',ctx=>{ctx.waitFor();return ctx;});
 assert.equal(result.stepId,'event-1');assert.equal(result.validation.decision,'passed');assert.equal(requests,1);
});
test('same-name concurrent reports resolve only their own event validation',async t=>{
 let n=0;const {thread}=fixture(t,(q,send,reply)=>{
  if(q.action==='recordThreadEvent'){const id=`event-${++n}`;reply({...q,requestId:'unrelated'},{stepId:'wrong',validation:{decision:'passed',stepId:'wrong'}});setTimeout(()=>send({stepId:id,validation:{decision:id==='event-1'?'violated':'passed',stepId:id}}),n===1?15:0);}
  else{reply({...q,requestId:'unrelated'},{decision:'passed',stepId:'wrong'});send({decision:q.stepId==='event-1'?'violated':'passed',stepId:q.stepId});}
 });
 const results=await Promise.allSettled([thread.step('same',ctx=>ctx.waitFor()),thread.step('same',ctx=>{ctx.failed();ctx.waitFor();return ctx;})]);
 assert.equal(results[0].status,'rejected');assert.equal(results[0].reason.code,'THREADIFY_VALIDATION_VIOLATED');assert.equal(results[0].reason.stepId,'event-1');
 assert.equal(results[1].value.result.validation.stepId,'event-2');assert.equal(results[1].value.result.status,'failed');
});
test('default reporting remains asynchronous',async t=>{
 const {thread}=fixture(t,(q,send)=>{assert.equal(q.action,'recordThreadEvent');send({stepId:'event'});});
 assert.equal((await thread.step('event',ctx=>ctx)).result.validation,undefined);
});
for(const decision of ['denied','unavailable','unvalidated']) test(`permission never resolves for ${decision}`,async t=>{
 const {thread}=fixture(t,(_q,send)=>send({decision}));await assert.rejects(thread.can('charge'),{code:'THREADIFY_PERMISSION_DENIED'});
});
test('timeout removes listeners and retains invocation ID for recovery',async t=>{
 const {thread,connection}=fixture(t,()=>{});await assert.rejects(thread.can('charge',{timeout:15}),e=>e.code==='THREADIFY_WAIT_TIMEOUT'&&!!e.invocationId);assert.equal(connection._pendingResponseHandlers.length,0);
});
test('cancellation removes listeners',async t=>{
 const {thread,connection}=fixture(t,()=>{});const controller=new AbortController();const pending=thread.can('charge',{signal:controller.signal});controller.abort();await assert.rejects(pending,{code:'THREADIFY_WAIT_CANCELLED'});assert.equal(connection._pendingResponseHandlers.length,0);
});
test('disconnect and transport policy errors reject waits',async t=>{
 const {thread,connection,rpc}=fixture(t,()=>{});const pending=thread.can('charge');rpc.readyState=3;rpc.emit('close','UNAVAILABLE','RPC session closed');await assert.rejects(pending,{code:'THREADIFY_CONNECTION_CLOSED',status:502});assert.equal(connection._pendingResponseHandlers.length,0);
 const {thread:policyThread,connection:policyConn,rpc:policyRpc}=fixture(t,()=>{});const pendingPolicy=policyThread.can('charge');policyRpc.emit('error',Object.assign(new Error('accounting unavailable'),{code:'UNAVAILABLE'}));await assert.rejects(pendingPolicy,{code:'THREADIFY_ACCOUNTING_UNAVAILABLE',status:503});assert.equal(policyConn._pendingResponseHandlers.length,0);
});
test('explicit cancellation closes an unreported grant',async t=>{
 const {thread}=fixture(t,(q,send)=>send({decision:q.cancel?'cancelled':'allowed',invocationId:q.invocationId}));const grant=await thread.can('charge');assert.equal((await grant.cancel()).decision,'cancelled');assert.equal(thread.invocationGrants.size,0);
});
test('sync reporting never treats duplicate as a validated event',async t=>{
 const {thread}=fixture(t,(_q,send)=>send({status:'error',isDuplicate:true,message:'duplicate'}));await assert.rejects(thread.step('charge',ctx=>ctx.waitFor()),{isDuplicate:true});
});


test('validation timeout retains the acknowledged event ID and cleans listeners',async t=>{
 const {thread,connection}=fixture(t,(q,send)=>{assert.equal(q.action,'recordThreadEvent');send({stepId:'recorded-event',validation:{decision:'timed_out',stepId:'recorded-event'}});});
 await assert.rejects(thread.step('charge',ctx=>ctx.waitFor({timeout:30})),e=>e.code==='THREADIFY_WAIT_TIMEOUT'&&e.stepId==='recorded-event');
 assert.equal(connection._pendingResponseHandlers.length,0);
});


test('pending snapshot from an older Engine is not treated as synchronous support',async t=>{
 let requests=0;
 const {thread}=fixture(t,(_q,send)=>{requests++;send({decision:'pending'});});
 await assert.rejects(thread.can('charge'),{code:'THREADIFY_SYNC_WAIT_UNSUPPORTED'});assert.equal(requests,1);
});
test('sync report never issues a follow-up validation request',async t=>{
 let requests=0;
 const {thread}=fixture(t,(q,send)=>{requests++;assert.equal(q.action,'recordThreadEvent');assert.equal(q.waitFor,true);setTimeout(()=>send({stepId:'reported',validation:{decision:'passed',stepId:'reported'}}),30);});
 assert.equal((await thread.step('charge',ctx=>{ctx.waitFor();return ctx;})).result.validation.decision,'passed');assert.equal(requests,1);
});
test('abort cancels the pending RPC request via cancelRequest without sending a cancelWait frame',async t=>{
 const sent=[];
 const {thread,cancelled}=fixture(t,q=>{sent.push(q);});
 const controller=new AbortController();const pending=thread.can('charge',{signal:controller.signal});
 controller.abort();await assert.rejects(pending,{code:'THREADIFY_WAIT_CANCELLED'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(sent.length,1);assert.deepEqual(cancelled,[sent[0].requestId]);
});

test('caller deadline rejects a late permission without transport grace', async t => {
 const sent=[];
 const {thread,connection,cancelled}=fixture(t,(q,reply)=>{
  sent.push(q);
  if(q.action==='can') setTimeout(()=>reply({decision:'allowed',invocationId:q.invocationId}),150);
 });
 const started=performance.now();
 await assert.rejects(thread.can('charge',{timeout:30}), e=>e.code==='THREADIFY_WAIT_TIMEOUT'&&!!e.invocationId);
 assert(performance.now()-started<140,'deadline must beat the late permission');
 await new Promise(resolve=>setTimeout(resolve,170));
 assert.equal(thread.invocationGrants.size,0);
 assert.equal(connection._pendingResponseHandlers.length,0);
 assert.equal(sent.length,1);
 assert.deepEqual(cancelled,[sent[0].requestId]);
});

test('timed-out report retains its idempotency key and rejects a late acknowledgement',async t=>{
 const sent=[];
 const {thread,connection}=fixture(t,(q,reply)=>{
  sent.push(q);
  if(q.action==='recordThreadEvent') setTimeout(()=>reply({stepId:'late-event',validation:{decision:'passed',stepId:'late-event'}}),100);
 });
 await assert.rejects(thread.step('charge',ctx=>{ctx.idempotencyKey('recover-same-report');ctx.waitFor({timeout:20});}),e=>e.code==='THREADIFY_WAIT_TIMEOUT'&&e.idempotencyKey==='recover-same-report');
 await new Promise(resolve=>setTimeout(resolve,120));
 assert.equal(sent.filter(q=>q.action==='recordThreadEvent').length,1);
 assert.equal(connection._pendingResponseHandlers.length,0);
});

test('a delayed event loop cannot accept permission after the deadline',async t=>{
 const {thread,connection,cancelled}=fixture(t,(q,reply)=>{
  if(q.action!=='can') return;
  // Deliver inside this same callback before the overdue timeout can execute.
  const until=performance.now()+40;
  while(performance.now()<until) {}
  reply({decision:'allowed',invocationId:q.invocationId});
 });
 await assert.rejects(thread.can('charge',{timeout:15}),{code:'THREADIFY_WAIT_TIMEOUT'});
 assert.equal(thread.invocationGrants.size,0);
 assert.equal(connection._pendingResponseHandlers.length,0);
 assert.equal(cancelled.length,1);
});

test('can sends the step data for before rules and cancels on the can action',async t=>{
 const sent=[];
 const {thread}=fixture(t,(q,send)=>{sent.push(q);send({decision:q.cancel?'cancelled':'allowed',invocationId:q.invocationId});});
 const grant=await thread.can('issue_refund',{context:{amount:250}});
 assert.equal(sent[0].action,'can');assert.deepEqual(sent[0].context,{amount:250});assert.equal(sent[0].await,true);
 await grant.cancel();
 assert.equal(sent[1].action,'can');assert.equal(sent[1].cancel,true);assert.equal(sent[1].invocationId,sent[0].invocationId);assert.equal(sent[1].context,undefined);
 await assert.rejects(thread.can('issue_refund',{context:[1]}),TypeError);
});
test('waitFor looks back at the latest report of a step and resolves when it passed',async t=>{
 const sent=[];
 const {thread}=fixture(t,(q,send)=>{sent.push(q);setTimeout(()=>send({decision:'passed',stepId:'event-9',stepName:q.stepName}),20);});
 const result=await thread.waitFor('funds_settled');
 assert.equal(sent[0].action,'waitFor');assert.equal(sent[0].stepName,'funds_settled');assert.equal(sent[0].stepId,undefined);assert.equal(sent[0].invocationId,undefined);assert.equal(sent[0].await,true);
 assert.equal(result.stepId,'event-9');assert.equal(thread.invocationGrants.size,0);
});
test('waitFor with stepId waits on that exact event',async t=>{
 const {thread}=fixture(t,(q,send)=>{assert.equal(q.stepId,'event-1');send({decision:'passed',stepId:'event-1'});});
 assert.equal((await thread.waitFor('charge',{stepId:'event-1'})).stepId,'event-1');
});
test('waitFor rejects a different event than the one asked for',async t=>{
 const {thread}=fixture(t,(_q,send)=>send({decision:'passed',stepId:'other'}));
 await assert.rejects(thread.waitFor('charge',{stepId:'event-1'}),{code:'THREADIFY_INVALID_WAIT_RESPONSE'});
});
for(const [decision,code] of [['violated','THREADIFY_VALIDATION_VIOLATED'],['failed','THREADIFY_STEP_FAILED'],['unavailable','THREADIFY_VALIDATION_UNAVAILABLE'],['unvalidated','THREADIFY_VALIDATION_UNAVAILABLE']]) test(`waitFor rejects a ${decision} step`,async t=>{
 const {thread}=fixture(t,(_q,send)=>send({decision,stepId:'event-1'}));
 await assert.rejects(thread.waitFor('charge'),e=>e.code===code&&e.stepId==='event-1'&&e.stepName==='charge');
});
test('waitFor timeout cleans listeners',async t=>{
 const {thread,connection}=fixture(t,()=>{});
 await assert.rejects(thread.waitFor('charge',{timeout:15}),{code:'THREADIFY_WAIT_TIMEOUT'});
 assert.equal(connection._pendingResponseHandlers.length,0);
});
