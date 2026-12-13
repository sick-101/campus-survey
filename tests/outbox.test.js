const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {build} = require('../miniprogram/lib/export')
const code=fs.readFileSync(path.join(__dirname,'../miniprogram/lib/survey.js'),'utf8')

test('离线照片与草稿跨重启保留，回包丢失后重试同一操作',async()=>{
  const storage=new Map(), files=new Map([['tmp1','image']]), committed=new Set()
  let online=true,loseResponse=true,user='first',uploads=0
  const fileAPI={
    accessSync(){},mkdirSync(){},statSync:p=>({size:files.get(p).length}),
    copyFileSync:(src,dst)=>files.set(dst,files.get(src)),
    readFile:({filePath,success})=>success({data:files.get(filePath)}),
    unlinkSync:p=>files.delete(p)
  }
  const wx={
    getStorageSync:k=>structuredClone(storage.get(k)),setStorageSync:(k,v)=>storage.set(k,structuredClone(v)),
    env:{USER_DATA_PATH:'/data'},getFileSystemManager:()=>fileAPI,cloud:{async callFunction({data}){
      if(!online) throw Error('offline')
      if(data.action==='login')return {result:{allowed:true,me:1,owner:user,members:[]}}
      if(data.action==='upload'){uploads++;assert.equal(data.base64,'image');return {result:{id:'stored-photo'}}}
      if(data.action==='save'){
        assert.equal(data.point.photos[0],'stored-photo')
        committed.add(data.point.op)
        if(loseResponse){loseResponse=false;throw Error('network timeout')}
        return {result:{id:user+'-'+data.point.key}}
      }
      return {result:{}}
    }}
  }
  function boot() {
    const context={module:{exports:{}},require:()=>({cloudEnv:'test'}),wx}
    vm.runInNewContext(code,context)
    return context.module.exports
  }
  let service=boot()
  await service.login()
  online=false
  await service.save({key:'sample-key',op:'sample-op'},[{key:'pic-1234',path:'tmp1'}])
  files.delete('tmp1')
  assert.equal(service.pending().length,1)
  await assert.rejects(()=>service.sync())
  assert.match(service.pending()[0].lastError,/上传照片 1\/1/)
  online=true
  service=boot()
  user='second'
  await service.login()
  assert.equal(service.pending().length,0)
  user='first'
  await service.login()
  assert.equal(service.pending().length,1)
  await assert.rejects(()=>service.sync())
  assert.equal(service.pending()[0].photos[0].uploaded,'stored-photo')
  assert.equal(files.size,1)
  service=boot()
  await service.login()
  await Promise.all([service.sync(),service.sync()])
  assert.equal(service.pending().length,0)
  assert.equal(committed.size,1)
  assert.equal(uploads,1)
  assert.equal(files.size,0)
})

test('旧版带照片草稿可恢复，失败说明、指定照片替换和云端确认匹配原操作',async()=>{
  const entry={action:'save',point:{op:'original-op',key:'first-key'},photos:[{key:'old-photo',path:'/data/survey-media/missing.jpg'}],problem:'标注数据无效'}
  const storage=new Map([['survey.outbox.test.member',[entry]]]),files=new Map([['picker','new-image']])
  const fileAPI={accessSync(){},statSync:p=>({size:files.get(p).length}),
    readFile:({filePath,success})=>success({data:files.get(filePath)}),
    copyFileSync:(a,b)=>files.set(b,files.get(a)),unlinkSync:p=>files.delete(p)}
  let allowSave=false,uploadCount=0
  const wx={env:{USER_DATA_PATH:'/data'},getFileSystemManager:()=>fileAPI,
    getStorageSync:k=>structuredClone(storage.get(k)),setStorageSync:(k,v)=>storage.set(k,structuredClone(v)),
    cloud:{async callFunction({data}){
      if(data.action==='login')return {result:{allowed:true,owner:'member'}}
      if(data.action==='upload'){uploadCount++;assert.equal(data.base64,'new-image');return {result:{id:'stored'}}}
      assert.equal(data.point.op,'original-op')
      return {result:allowSave ? {id:'member-first-key'} : {error:'CONFLICT',message:'点位已变更'}}
    }}}
  const ctx={module:{exports:{}},require:()=>({cloudEnv:'test'}),wx}
  vm.runInNewContext(code,ctx)
  const s=ctx.module.exports
  await s.login()
  await s.sync()
  assert.equal(s.pending()[0].failedPhoto,'old-photo')
  assert.match(s.pending()[0].problem,/读取这张照片/)
  await s.replacePhoto('original-op','old-photo','picker')
  await s.sync(true)
  assert.match(s.pending()[0].problem,/点位已变更/)
  allowSave=true
  await s.sync()
  assert.equal(s.pending().length,1)
  s.acknowledge([{_id:'member-other-key',lastOp:'original-op'},{_id:'member-first-key',lastOp:'other-op'}])
  assert.equal(s.pending().length,1)
  await s.sync(true)
  assert.equal(s.pending().length,0)
  assert.equal(uploadCount,1)
  storage.set('survey.outbox.test.member',[entry])
  s.acknowledge([{_id:'member-first-key',lastOp:'original-op'}])
  assert.equal(s.pending().length,0)
})

test('大图草稿自动恢复，云端限制单次请求时再次缩图并保留原文件直至确认',async()=>{
  const path='/data/survey-media/large.jpg'
  const entry={action:'save',point:{key:'large-key',op:'large-op'},photos:[{key:'first-img',path}],blocked:true,problem:'照片过大'}
  const storage=new Map([['survey.outbox.test.member',[entry]]])
  const widths=[],uploads=[]
  let removed=false
  const fileAPI={statSync:()=>({size:6000000}),unlinkSync:p=>{assert.equal(p,path);removed=true}}
  const wx={env:{USER_DATA_PATH:'/data'},getFileSystemManager:()=>fileAPI,
    getStorageSync:k=>structuredClone(storage.get(k)),setStorageSync:(k,v)=>storage.set(k,structuredClone(v)),
    createOffscreenCanvas:()=>({
      createImage(){return {width:3840,height:2160,set src(v){assert.equal(v,path);this.onload()}}},
      getContext:()=>({fillRect(){},drawImage(){}}),
      toDataURL(type){assert.equal(type,'image/jpeg');widths.push(this.width)
        return 'data:image/jpeg;base64,'+'A'.repeat(this.width>1024 ? 900000 : this.width>512 ? 260000 : 48000)}
    }),
    cloud:{async callFunction({data}){
      if(data.action==='login')return {result:{allowed:true,owner:'member'}}
      assert.equal(removed,false)
      if(data.action==='upload'){
        uploads.push(data.base64.length)
        return {result:uploads.length===1 ? {error:'INVALID',message:'图片过大或无效'} : {id:'photo-id'}}
      }
      assert.equal(data.point.op,'large-op')
      assert.deepEqual(Array.from(data.point.photos),['photo-id'])
      return {result:{id:'member-large-key'}}
    }}}
  const ctx={module:{exports:{}},require:()=>({cloudEnv:'test'}),wx}
  vm.runInNewContext(code,ctx)
  const s=ctx.module.exports
  await s.login()
  await s.sync()
  assert.deepEqual(uploads,[260000,48000])
  assert.equal(widths.at(-1),512)
  assert.equal(removed,true)
  assert.equal(s.pending().length,0)
})

test('导出分别保留 GCJ-02 属性及 WGS84 图形坐标',()=>{
  const row={_id:'a',category:'tree',author:1,createdAt:Date.UTC(2026,0,1),mode:'manual',fields:{编号:'001'},
    latitude:30.32,longitude:120.36}
  const members=[{name:'组长'},{name:'组员甲'}]
  const feature=JSON.parse(build('geojson',[row],members)).features[0]
  assert.equal(feature.properties['采集人'],'组员甲')
  assert.equal(feature.properties['经度（GCJ-02）'],row.longitude)
  assert.ok(Math.abs(feature.geometry.coordinates[0]-120.355426)<0.000001)
  assert.ok(Math.abs(feature.geometry.coordinates[1]-30.322302)<0.000001)
  assert.equal(Buffer.from(build('xlsx',[row],members)).readUInt32LE(0),0x04034b50)
})
