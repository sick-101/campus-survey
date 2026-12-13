const test = require('node:test')
const assert = require('node:assert/strict')
const {readFileSync} = require('node:fs')
const vm = require('node:vm')
const {resolve} = require('node:path')

function backend() {
  const collections={survey_groups:new Map(),survey_points:new Map()}
  const getCollection=name=>{
    const records=collections[name]
    return {
      where:filter=>({limit:()=>({get:async()=>({data:[...records.values()].filter(r=>r._id===filter._id)})})}),
      orderBy:()=>({limit:()=>({get:async()=>({data:[...records.values()]})})}),
      doc:id=>({
        get:async()=>({data:structuredClone(records.get(id) || null)}),
        set:async({data})=>records.set(id,structuredClone({...data,_id:id})),
        update:async({data})=>records.set(id,structuredClone({...records.get(id),...data}))
      })
    }
  }
  const db={collection:getCollection,runTransaction:fn=>fn({collection:getCollection})}
  let caller
  const sdk={init(){},database:()=>db,getWXContext:()=>({OPENID:caller}),getTempFileURL:async()=>({fileList:[]})}
  const context={require:id=>id==='wx-server-sdk' ? sdk : require(id),exports:{},process:{env:{}},Buffer}
  vm.runInNewContext(readFileSync(resolve(__dirname,'../cloudfunctions/survey/index.js'),'utf8'),context)
  return {env:context.process.env,async run(user,action,values={}){caller=user;return context.exports.main({action,...values})}}
}

test('四个名额逐人绑定，身份、照片、修改和导出在云端复核',async()=>{
  const app=backend()
  const run=app.run.bind(app)
  const leader=await run('leader','login')
  assert.equal(leader.allowed,false)
  app.env.SURVEY_LEADER_CODE=leader.code
  assert.equal((await run('leader','login')).me,0)
  for(let slot=1;slot<=3;slot++) {
    const name='member'+slot
    const {code}=await run(name,'login')
    const bound=await run('leader','bind',{slot,code,name})
    assert.equal(bound.members[slot].joined,false)
    assert.equal((await run(name,'login')).members[slot].joined,true)
  }
  assert.equal((await run('leader','login')).members.filter(m=>m.joined).length,4)
  for(const action of ['list','photos','export','upload','save','remove','bind']) {
    assert.equal((await run('fifth',action,{me:0})).error,'DENIED')
  }
  const fifth=await run('fifth','login')
  assert.equal((await run('leader','bind',{slot:1,code:fifth.code,name:'替代'})).error,'INVALID')
  assert.equal((await run('leader','bind',{slot:4,code:fifth.code,name:'第五人'})).error,'INVALID')
  assert.equal((await run('member1','bind',{slot:0,name:'标题'})).error,'FORBIDDEN')
  assert.equal((await run('member1','export')).error,'FORBIDDEN')
  const p={key:'point-1234',op:'create-1234',mode:'gps',latitude:30.31,longitude:120.36,category:'tree',fields:{备注:'树'},photos:[],capturedAt:123456}
  const {id}=await run('member1','save',{point:p})
  assert.ok(id)
  assert.equal((await run('member1','save',{point:p})).id,id)
  assert.equal((await run('leader','list')).rows.length,1)
  const edit={...p,id,op:'update-1234',version:1,category:'cover'}
  assert.equal((await run('member2','save',{point:edit})).error,'FORBIDDEN')
  assert.equal((await run('leader','save',{point:edit})).id,id)
  const saved=(await run('leader','export')).rows[0]
  assert.equal(saved.author,1)
  assert.equal(saved.createdAt,123456)
  assert.equal(saved.version,2)
  assert.equal((await run('member1','save',{point:{...edit,op:'update-5678'}})).error,'CONFLICT')
  const deletion={id,op:'remove-1234',version:2}
  assert.equal((await run('member3','remove',{point:deletion})).error,'FORBIDDEN')
  assert.equal((await run('member1','remove',{point:deletion})).id,id)
  assert.equal((await run('member1','remove',{point:deletion})).id,id)
  assert.equal((await run('leader','list')).rows.length,0)
  assert.equal((await run('member1','save',{point:p})).error,'CONFLICT')
})
