// Invoked by the compiled Engine smoke test against disposable services.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {Threadify} from '../src/index.js';

const [url,key,rulebook]=process.argv.slice(2);
const connection=await Threadify.connect(url,key,'processor');
const timings=[];
const sent=[];
const originalSend=connection.ws.send.bind(connection.ws);
connection.ws.send=(data,...args)=>{sent.push(JSON.parse(data));return originalSend(data,...args);};
const count=action=>sent.filter(q=>q.action===action).length;
try {
 const thread=await connection.thread(randomUUID(),{label:'SDK waits',rulebook});
 const initialWaits=count('can');
 await assert.rejects(thread.can('charge'),{code:'THREADIFY_PERMISSION_DENIED'});
 assert.equal(count('can')-initialWaits,1,'permission check must be a single request');
 const {result:approval}=await thread.step('approval',ctx=>{ctx.idempotencyKey(randomUUID());ctx.waitFor();return ctx;});
 assert.equal(approval.validation.decision,'passed');
 const grant=await thread.can('charge');assert.equal(grant.decision,'allowed');
 const {result:failed}=await thread.step('charge',ctx=>{ctx.addContext({amount:1});ctx.failed('Provider declined');ctx.waitFor();return ctx;});
 assert.equal(failed.status,'failed');assert.equal(failed.validation.decision,'passed');
 await assert.rejects(thread.can('charge'),{code:'THREADIFY_PERMISSION_DENIED'});
 // Observation still reports a rule violation when a caller bypasses the gate.
 await assert.rejects(thread.step('charge',ctx=>{ctx.idempotencyKey(randomUUID());ctx.addContext({amount:1});ctx.waitFor();}),{code:'THREADIFY_VALIDATION_VIOLATED'});
 // A result from another thread must never satisfy this thread's wait.
 const other=await connection.thread(randomUUID(),{label:'Other thread',rulebook});
 await assert.rejects(other.waitFor('approval',{stepId:approval.stepId}),{code:'THREADIFY_VALIDATION_UNAVAILABLE'});
 for(let i=0;i<20;i++){
  await thread.step('approval',ctx=>{ctx.idempotencyKey(randomUUID());ctx.waitFor();return ctx;});
  const readyRequests=count('can');
  const start=performance.now();const next=await thread.can('charge');timings.push(performance.now()-start);
  assert.equal(count('can')-readyRequests,1);
  assert.equal(next.decision,'allowed');
  if(i===0) await assert.rejects(thread.can('charge',{timeout:75}),{code:'THREADIFY_WAIT_TIMEOUT'});
  const validationRequests=count('waitFor');const reports=count('recordThreadEvent');
  const {result}=await thread.step('charge',ctx=>{ctx.addContext({amount:1});ctx.waitFor();return ctx;});assert.equal(result.validation.decision,'passed');
  assert.equal(count('waitFor'),validationRequests,'report must return validation without a follow-up request');
  assert.equal(count('recordThreadEvent')-reports,1);
 }
 await thread.step('approval',ctx=>{ctx.idempotencyKey(randomUUID());ctx.waitFor();return ctx;});
 const abandoned=await thread.can('charge');await abandoned.cancel();
 const replacement=await thread.can('charge');await replacement.cancel();
 await thread.step('finish',ctx=>ctx.waitFor());
 await assert.rejects(thread.can('approval'),{code:'THREADIFY_PERMISSION_DENIED'});
 timings.sort((a,b)=>a-b);
 console.log(JSON.stringify({passed:true,iterations:timings.length,readyPermissionMs:{median:timings[Math.floor(timings.length/2)],p95:timings[Math.ceil(timings.length*.95)-1],max:timings.at(-1)}}));
} finally {connection.ws.close();}
