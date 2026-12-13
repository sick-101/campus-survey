const config = require('../config')
const local = !config.cloudEnv && wx.getAccountInfoSync().miniProgram.envVersion === 'develop'
const cache = 'campus-survey.points.v1'
const key = () => Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12)
const read = (name,fallback) => wx.getStorageSync(name) || fallback
const write = (name,value) => wx.setStorageSync(name,value)
const fs = () => wx.getFileSystemManager()
const folder = () => wx.env.USER_DATA_PATH+'/survey-media'
const ownPath = path => typeof path === 'string' && path.startsWith(folder()+'/')
let session = null
let syncing = null
function error(code,message) { return Object.assign(new Error(message),{code}) }
async function call(action,values={}) {
  const result = (await wx.cloud.callFunction({name:'survey',data:{action,...values}})).result
  if (result.error) {
    if (result.error === 'DENIED') session = null
    throw error(result.error,result.message)
  }
  return result
}
function requireMember() {
  if (!session || !session.allowed) throw error('DENIED','请先验证小组身份')
  return session
}
function localMembers() {
  const names = read('campus-survey.names',['组长','组员一','组员二','组员三'])
  return names.map((name,slot)=>({name,slot,bound:slot===0,joined:slot===0}))
}
async function login() {
  if (local) session = {allowed:true,me:0,owner:'local',members:localMembers()}
  else if (!config.cloudEnv) session = {allowed:false,setup:true}
  else session = await call('login')
  return session
}
async function bind(slot,name,code) {
  if (requireMember().me !== 0) throw error('FORBIDDEN','仅组长可管理成员')
  if (local) {
    const names = localMembers().map(s=>s.name)
    names[slot]=name
    write('campus-survey.names',names)
    return login()
  }
  session = await call('bind',{slot,name,code})
  return session
}
async function list(action='list') {
  if (action === 'export' && requireMember().me !== 0) throw error('FORBIDDEN','仅组长可导出')
  requireMember()
  if (local) return read(cache,[]).map(row=>({...row,version:row.version || 1,author:Number.isInteger(row.author) ? row.author : -1}))
  const rows = []
  let after = ''
  do {
    const page = await call(action,{after})
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}
function queueName() { return 'survey.outbox.'+config.cloudEnv+'.'+requireMember().owner }
function pending() { return session && session.allowed && !local ? read(queueName(),[]) : [] }
function forgetFile(path) {
  if (ownPath(path)) try { fs().unlinkSync(path) } catch (_) {}
}
function removeEntry(op) {
  const queue = pending()
  const entry = queue.find(e=>e.point.op===op)
  write(queueName(),queue.filter(e=>e.point.op!==op))
  if (entry) entry.photos.forEach(p=>{if (!p.stored) forgetFile(p.path)})
}
async function discard(op) {
  if (syncing) await syncing.catch(()=>{})
  removeEntry(op)
}
async function copyPhotos(photos) {
  const copied = []
  try {
    for (const p of photos) {
      if (p.stored) { copied.push({stored:p.stored,path:p.path}); continue }
      try {fs().accessSync(folder())} catch (_) {fs().mkdirSync(folder(),true)}
      const path = folder()+'/'+key()+'.jpg'
      fs().copyFileSync(p.path,path)
      copied.push({key:key(),path})
    }
    return copied
  } catch (err) { copied.forEach(p=>{if (!p.stored) forgetFile(p.path)});throw err }
}
async function save(point,photos,action='save') {
  const me = requireMember()
  const copies = await copyPhotos(photos)
  try {
    if (local) {
      const rows = await list()
      const old = rows.find(r=>r._id===point.id)
      if (point.id && (!old || old.version!==point.version)) throw error('CONFLICT','点位已变更')
      const id = point.id || point.key
      const next = rows.filter(row=>row._id!==id)
      if (action!=='remove') next.push({...point,_id:id,author:old && !(old.author===-1 && point.claim) ? old.author : me.me,
        createdAt:old ? old.createdAt || old.updatedAt || null : point.capturedAt,updatedAt:Date.now(),
        version:old ? old.version+1 : 1,photos:copies.map(p=>p.stored || p.path)})
      write(cache,next)
      if (old) old.photos.forEach(path=>{if (!next.some(r=>r.photos.includes(path))) forgetFile(path)})
      return
    }
    const queue = pending()
    queue.push({point,photos:copies,action})
    write(queueName(),queue)
  } catch (err) { copies.forEach(p=>{if (!p.stored) forgetFile(p.path)}); throw err }
}
function updateEntry(op,update) {
  write(queueName(),pending().map(item=>item.point.op===op ? update(item) : item))
}
async function replacePhoto(op,photoKey,path) {
  if (syncing) await syncing.catch(()=>{})
  const name=queueName()
  const [copy]=await copyPhotos([{path}])
  try {
    const entry=pending().find(item=>item.point.op===op)
    const old=entry && entry.photos.find(photo=>photo.key===photoKey)
    if (name!==queueName() || !old || !entry.failedPhoto || entry.failedPhoto!==photoKey || old.uploaded) {
      throw new Error('草稿状态已更新，请重新查看')
    }
    updateEntry(op,item=>({...item,photos:item.photos.map(photo=>photo.key===photoKey ? copy : photo),
      problem:'',lastError:'',failedPhoto:''}))
    forgetFile(old.path)
  } catch(err) { forgetFile(copy.path);throw err }
}
const readPhoto = filePath => new Promise((resolve,reject)=>fs().readFile({
  filePath,encoding:'base64',success:res=>resolve(res.data),fail:reject
}))
async function jpegData(path,limit) {
  const canvas=wx.createOffscreenCanvas({type:'2d',width:1,height:1})
  try {
    const image=canvas.createImage()
    await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;image.src=path})
    const longest=Math.max(image.width,image.height)
    if (!longest) throw new Error('empty image')
    for (const [edge,quality] of [[1920,0.8],[1440,0.72],[1024,0.65],[768,0.6],[512,0.55],[320,0.5]]) {
      const factor=Math.min(1,edge/longest)
      canvas.width=Math.max(1,Math.round(image.width*factor))
      canvas.height=Math.max(1,Math.round(image.height*factor))
      const ctx=canvas.getContext('2d')
      ctx.fillStyle='#fff'
      ctx.fillRect(0,0,canvas.width,canvas.height)
      ctx.drawImage(image,0,0,canvas.width,canvas.height)
      const url=canvas.toDataURL('image/jpeg',quality)
      const prefix='data:image/jpeg;base64,'
      if (url.startsWith(prefix) && url.length>prefix.length && url.length-prefix.length<=limit) return url.slice(prefix.length)
    }
    throw new Error('image encoder exceeded limit')
  } finally { canvas.width=1;canvas.height=1 }
}
async function photoData(path,limit,forceJpeg=false) {
  const maxEncoded=Math.floor(limit/3)*4
  let bytes
  try {
    const stat=fs().statSync(path)
    bytes=stat.size || (stat.stats && stat.stats.size)
    if (!forceJpeg && (!bytes || bytes<=limit)) {
      const data=await readPhoto(path)
      if (typeof data==='string' && data.length && data.length<=maxEncoded) return data
    }
  } catch(err) {
    throw error('PHOTO_READ','手机未能读取这张照片，可重试或重选照片')
  }
  try { return await jpegData(path,maxEncoded) } catch(_) {}
  // Some devices can decode a camera format with the native compressor only.
  for (const [width,quality] of [[1280,70],[800,55],[480,40]]) {
    try {
      const compressed=await new Promise((resolve,reject)=>wx.compressImage({
        src:path,quality,compressedWidth:width,success:resolve,fail:reject
      }))
      const data=await readPhoto(compressed.tempFilePath)
      if (typeof data==='string' && data.length && data.length<=maxEncoded) return data
      return await jpegData(compressed.tempFilePath,maxEncoded)
    } catch(_) {}
  }
  throw error('PHOTO_SIZE','手机未能转换这张照片，可重试或重选照片')
}
function transportLimit(err) {
  return /too large|exceed.*(size|limit)|payload|413|timed?\s*out|timeout|超时|包体|(?:图片|照片|文件)过大/i.test(String(err.errMsg || err.message || err))
}
async function uploadPhoto(key,photo) {
  const data=await photoData(photo.path,650000)
  const upload=base64=>call('upload',{key,photo:photo.key,base64})
  let result
  try { result=await upload(data) }
  catch(err) {
    if (!transportLimit(err)) throw err
    result=await upload(await photoData(photo.path,48000,true))
  }
  if (!result || !result.id) throw new Error('云端未确认收到照片')
  return result.id
}
function syncIssue(stage,err) {
  if (['PHOTO_READ','PHOTO_SIZE','CONFLICT','INVALID','FORBIDDEN'].includes(err.code)) return stage+' · '+err.message
  const raw=String(err.errMsg || err.message || '')
  const number=err.errCode || (raw.match(/-\d{4,}/) || [])[0]
  const why=/timeout|timed?\s*out|超时/i.test(raw) ? '连接超时' : /network|offline|网络/i.test(raw) ? '网络未连通' : '未成功'
  return stage+' · '+why+(number ? '（'+number+'）' : '')+'，可重试'
}
async function drain(retryBlocked,onProgress) {
  let failure
  for (const entry of pending()) {
    if (entry.problem && entry.blocked && !retryBlocked && !/照片过大|图片过大/.test(entry.problem)) continue
    const p = entry.point
    let stage='提交标注',photoKey=''
    try {
      const photos = []
      for (let i=0;i<entry.photos.length;i++) {
        const photo=entry.photos[i]
        if (photo.stored || photo.uploaded) { photos.push(photo.stored || photo.uploaded);continue }
        photoKey=photo.key
        stage='上传照片 '+(i+1)+'/'+entry.photos.length
        onProgress(p.op,stage)
        const id=await uploadPhoto(p.key,photo)
        updateEntry(p.op,item=>({...item,photos:item.photos.map(v=>v.key===photo.key ? {...v,uploaded:id} : v)}))
        photos.push(id)
      }
      photoKey=''
      stage='提交标注'
      onProgress(p.op,stage)
      const ack=await call(entry.action,{point:{...p,photos}})
      if (!ack || ack.id!==(p.id || requireMember().owner+'-'+p.key)) throw new Error('云端未确认保存')
      removeEntry(p.op)
    } catch (err) {
      if (!session || !session.allowed) throw err
      const blocked=['INVALID','CONFLICT','FORBIDDEN','PHOTO_SIZE','PHOTO_READ'].includes(err.code)
      const issue=syncIssue(stage,err)
      updateEntry(p.op,item=>({...item,blocked,problem:blocked ? issue : '',lastError:issue,
        failedPhoto:['PHOTO_READ','PHOTO_SIZE'].includes(err.code) ? photoKey : ''}))
      if (!blocked) failure=err
    }
  }
  if (failure) throw failure
}
function sync(retryBlocked=false,onProgress=()=>{}) {
  if (local) return Promise.resolve()
  if (syncing && retryBlocked) return syncing.catch(()=>{}).then(()=>sync(true,onProgress))
  if (!syncing) syncing = drain(retryBlocked,onProgress).finally(()=>{syncing=null})
  return syncing
}
function acknowledge(rows) {
  const commits=new Map(rows.map(row=>[row._id,row.lastOp]))
  for (const {point,action} of pending()) {
    const id=point.id || session.owner+'-'+point.key
    if (action==='save' && point.op && commits.get(id)===point.op) removeEntry(point.op)
  }
}
async function photoUrls(point) {
  requireMember()
  return local ? point.photos : call('photos',{id:point._id})
}
module.exports = {local,key,login,bind,list,save,sync,pending,discard,replacePhoto,acknowledge,photoUrls,hasAccess:()=>!!(session && session.allowed)}
