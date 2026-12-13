const cloud = require('wx-server-sdk')
const crypto = require('crypto')
cloud.init({ env:cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database({throwOnNotFound:false})
const points = db.collection('survey_points')
const groups = 'survey_groups'
const categories = new Set('cover tree lamp bin sculpture bench building road river square field grass woods parking lake landmark'.split(' '))
const codePattern = /^[a-f0-9]{32}$/
const validKey = v => typeof v === 'string' && /^[a-z0-9-]{8,64}$/.test(v)
const finite = (v,max) => Number.isFinite(v) && Math.abs(v) <= max
function reject(code,message) {
  const error = new Error(message)
  error.business = code
  throw error
}
function roster(doc) {
  const slots = doc && doc.slots
  if (!Array.isArray(slots) || slots.length !== 4 || slots.some(s => !s || typeof s.name !== 'string' || (s.code && !codePattern.test(s.code)))) throw new Error('请配置四人名单')
  const bound = slots.map(s=>s.code).filter(Boolean)
  if (!slots[0].code || new Set(bound).size !== bound.length) throw new Error('请核对名单绑定码')
  return slots
}
function session(slots,code) {
  const index = slots.findIndex(s=>s.code === code)
  if (index < 0) return {allowed:false,code}
  return {allowed:true,me:index,owner:code,members:slots.map((s,i)=>({
    slot:i,name:s.name,bound:!!s.code,joined:!!s.joinedAt
  }))}
}
function author(row,slots) {
  return slots.findIndex(s=>s.code && row._id.startsWith(s.code+'-'))
}
function publicRow(row,slots) {
  return {...row,author:author(row,slots),version:row.version || 1}
}
function validate(p) {
  if (!p || !validKey(p.key) || !validKey(p.op) || !categories.has(p.category) ||
      !finite(p.latitude,90) || !finite(p.longitude,180) || !['gps','manual'].includes(p.mode) ||
      !Array.isArray(p.photos) || p.photos.length > 3) reject('INVALID','标注数据无效')
  const fields = {}
  for (const [key,value] of Object.entries(p.fields || {})) {
    if (/^[\u3400-\u9fff]{1,8}$/.test(key) && typeof value === 'string' && value.trim()) fields[key] = value.trim().slice(0,300)
  }
  return fields
}
async function mutate(event,code,slots,me) {
  const p = event.point || {}
  const isDelete = event.action === 'remove'
  const fields = isDelete ? {} : validate(p)
  const id = p.id || code + '-' + p.key
  if (typeof id !== 'string' || !/^[a-f0-9]{32}-[a-z0-9-]{8,64}$/.test(id) || !validKey(p.op)) reject('INVALID','无效的标注编号')
  return db.runTransaction(async tx => {
    const ref = tx.collection('survey_points').doc(id)
    const old = (await ref.get()).data
    if (old && me !== 0 && author({...old,_id:id},slots) !== me) reject('FORBIDDEN','只能修改自己的点位')
    if (old && old.lastOp === p.op) return {id}
    if (old && old.deleted || (p.id && !old) || (old && (old.version || 1) !== p.version) || (!old && (isDelete || p.id))) reject('CONFLICT','点位已变更，请重新打开')
    const version = old ? (old.version || 1)+1 : 1
    if (isDelete) {
      await ref.update({data:{deleted:true,lastOp:p.op,version,updatedAt:Date.now()}})
      return {id}
    }
    const folder = '/survey/' + code + '/' + p.key + '/'
    if (p.photos.some(file => {
      if (old && old.photos.includes(file)) return false
      if (typeof file !== 'string' || !file.startsWith('cloud://')) return true
      const path = file.slice(file.indexOf('/',8))
      return !path.startsWith(folder) || !/^[a-z0-9-]+\.jpg$/.test(path.slice(folder.length))
    })) reject('INVALID','照片不属于这次采集')
    const data = {category:p.category,latitude:p.latitude,longitude:p.longitude,mode:p.mode,
      accuracy:p.mode === 'gps' && finite(p.accuracy,100000) && p.accuracy > 0 ? p.accuracy : null,
      fields,photos:p.photos,createdAt:old ? old.createdAt || old.updatedAt : p.capturedAt || Date.now(),
      updatedAt:Date.now(),lastOp:p.op,version}
    await ref.set({data})
    return {id}
  })
}
async function handle(event) {
  const {OPENID} = cloud.getWXContext()
  if (!OPENID) reject('DENIED','需要微信身份')
  const code = crypto.createHash('sha256').update(OPENID).digest('hex').slice(0,32)
  // 首次建组前也能取得本人的绑定码。客户端无法指定调用者。
  if (event.action === 'identity') return {code}
  const group = await db.collection(groups).where({_id:'campus'}).limit(1).get()
  if (!group.data.length && event.action === 'login' && code === process.env.SURVEY_LEADER_CODE) {
    const slots = await db.runTransaction(async tx => {
      const ref = tx.collection(groups).doc('campus')
      const old = (await ref.get()).data
      if (old) return roster(old)
      const slots = ['组长','组员一','组员二','组员三'].map((name,i)=>({
        name,code:i===0 ? code : '',joinedAt:i===0 ? Date.now() : null
      }))
      await ref.set({data:{slots}})
      return slots
    })
    return session(slots,code)
  }
  if (!group.data.length) {
    if (event.action === 'login') return {allowed:false,code}
    reject('DENIED','仅限小组成员使用')
  }
  const slots = roster(group.data[0])
  const current = session(slots,code)
  if (!current.allowed) {
    if (event.action === 'login') return current
    reject('DENIED','仅限小组成员使用')
  }
  if (event.action === 'bind' || (event.action === 'login' && !slots[current.me].joinedAt)) {
    return db.runTransaction(async tx => {
      const ref = tx.collection(groups).doc('campus')
      const latest = roster((await ref.get()).data)
      const me = latest.findIndex(s=>s.code === code)
      if (me < 0) reject('DENIED','成员身份已变更')
      if (event.action === 'bind') {
        const i = event.slot
        const name = String(event.name || '').trim()
        if (me !== 0) reject('FORBIDDEN','仅组长可管理名单')
        if (!Number.isInteger(i) || i<0 || i>3 || !name || name.length>16) reject('INVALID','请填写成员称呼（最多16字）')
        const slot = latest[i]
        if (event.code && (!codePattern.test(event.code) || latest.some((s,j)=>j!==i && s.code===event.code) || (slot.code && slot.code!==event.code))) reject('INVALID','绑定码无效或已被使用')
        latest[i] = {...slot,name,code:slot.code || event.code || ''}
      } else latest[me].joinedAt = latest[me].joinedAt || Date.now()
      await ref.update({data:{slots:latest}})
      return session(latest,code)
    })
  }
  if (event.action === 'login') return current
  if (event.action === 'list' || event.action === 'export') {
    if (event.action === 'export' && current.me !== 0) reject('FORBIDDEN','仅组长可导出')
    const query = event.after ? points.where({_id:db.command.gt(String(event.after))}) : points
    const {data} = await query.orderBy('_id','asc').limit(100).get()
    return {rows:data.filter(row=>!row.deleted).map(row=>publicRow(row,slots)),next:data.length===100 ? data[99]._id : ''}
  }
  if (event.action === 'photos') {
    const {data} = await points.doc(String(event.id)).get()
    if (!data || data.deleted) reject('CONFLICT','点位已撤销')
    if (!data.photos.length) return []
    const result = await cloud.getTempFileURL({fileList:data.photos.map(fileID=>({fileID,maxAge:300}))})
    return result.fileList.map(file=>file.tempFileURL || '')
  }
  if (event.action === 'upload') {
    if (!validKey(event.key) || !validKey(event.photo) || typeof event.base64 !== 'string' || event.base64.length > 880000) reject('INVALID','图片过大或无效')
    const fileContent = Buffer.from(event.base64,'base64')
    if (!fileContent.length) reject('INVALID','图片为空')
    const file = await cloud.uploadFile({cloudPath:'survey/'+code+'/'+event.key+'/'+event.photo+'.jpg',fileContent})
    return {id:file.fileID}
  }
  if (['save','remove'].includes(event.action)) return mutate(event,code,slots,current.me)
  reject('INVALID','未知操作')
}
exports.main = async event => {
  try { return await handle(event) }
  catch (err) {
    if (err.business) return {error:err.business,message:err.message}
    throw err
  }
}
