import test from 'node:test';
import assert from 'node:assert/strict';
import {plan,respond,Failure} from './core.mjs';

const input={role:'fast',question:'What do I need?',source:'returns'};
const env={FAST_MODEL:'fast-id',REASONING_MODEL:'slow-id',MAX_DAILY_UNITS:'4'};
const collect=async gen=>{const rows=[];for await(const r of gen)rows.push(r);return rows};
function fixture(){
  const calls=[];
  const signal=new AbortController();
  return {input,env,signal:signal.signal,controller:signal,calls,
    reserve:async p=>calls.push(p.units),record:async r=>calls.push(r),
    invoke:async function*(request,signal){
      calls.push(request.modelId);
      yield {contentBlockDelta:{delta:{text:'Receipt'}}};
      yield {messageStop:{stopReason:'end_turn'}};
      yield {metadata:{usage:{inputTokens:10,outputTokens:1}}};
    }};
}
test('limits, role and source are server controlled',()=>{
  for(const patch of [{question:' '},{question:'x'.repeat(2049)},{source:'other'},{role:'constructor'},{role:'frontier'},{role:null},{role:{toString:0}}])
    assert.throws(()=>plan({...input,...patch},env),Failure);
  for(const config of [{},{...env,MAX_DAILY_UNITS:'0'},{...env,FAST_MODEL:''}])
    assert.throws(()=>plan(input,config),Failure);
  assert.equal(plan({...input,role:'reasoning'},env).units,4);
  assert.equal(plan({...input,maxTokens:10000},env).request.inferenceConfig.maxTokens,256);
});
test('reserve before inference and attach the selected source after accounting',async()=>{
  const f=fixture();
  assert.deepEqual(await collect(respond(f)),[{text:'Receipt'},{source:'returns',complete:true}]);
  assert.deepEqual(f.calls.slice(0,2),[1,'fast-id']);
  assert.equal(f.calls[2].usage.outputTokens,1);
});
test('exhaustion prevents a call',async()=>{
  const f=fixture();f.reserve=async()=>{throw new Failure(429,'limit')};
  await assert.rejects(collect(respond(f)),{status:429});
  assert.equal(f.calls.length,0);
});
test('cancellation accounts for partial output without declaring success',async()=>{
  const f=fixture(),g=respond(f);
  await g.next();f.controller.abort();
  await assert.rejects(g.next(),{name:'AbortError'});
  assert.equal(f.calls.at(-1).stop,'interrupted');
});
test('incomplete model output never gets a citation',async()=>{
  const f=fixture();
  f.invoke=async function*(){yield {messageStop:{stopReason:'max_tokens'}}};
  await assert.rejects(collect(respond(f)),{status:502});
});
test('bundled handler loads without live AWS calls and rejects missing identity',async()=>{
  Object.assign(process.env,{JWT_ISSUER:'https://example.invalid',AWS_REGION:'us-east-1'});
  let status;
  globalThis.awslambda={streamifyResponse:f=>f,HttpResponseStream:{from:(raw,info)=>{status=info.statusCode;return raw}}};
  const {handler}=await import('./dist/index.mjs');
  await handler({rawPath:'/api/ask',requestContext:{http:{method:'POST'}},headers:{}},{once(){},end(){}},{getRemainingTimeInMillis:()=>12000});
  assert.equal(status,401);
});
