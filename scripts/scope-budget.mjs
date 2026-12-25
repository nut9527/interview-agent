import assert from 'node:assert/strict';

// 回执触线即停。只允许一笔在途，在途的实际计量可能跨过阈值。
export const ceilings=Object.freeze({requests:46,tokens:138000,miss:63000,output:11000});
export function meter() {
  const state={requests:0,tokens:0,miss:0,output:0,events:0,unknown:0};
  let pending=null;
  const available=()=>!pending && !state.unknown && Object.entries(ceilings).every(([k,v])=>state[k]<v);
  return {state,available,admit(){
    assert(available(),'Shared study budget stopped');
    state.requests++;
    pending=true;
  },record(row){
    state.events++;
    if(row.kind==='RESERVED') {
      assert.equal(pending,true);
      assert(row.attemptId);
      pending=row.attemptId;
      return;
    }
    assert.equal(pending,row.attemptId);
    const {prompt_tokens:input,completion_tokens:output,total_tokens:tokens,
      prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss}=row;
    if(row.kind!=='REPORTED'||![input,output,tokens,hit,miss].every(n=>Number.isSafeInteger(n)&&n>=0)||
      hit+miss!==input||input+output!==tokens) {
      state.unknown++;
    } else {
      state.miss+=miss;
      state.output+=output;
      state.tokens+=tokens;
    }
    pending=null;
  }};
}
