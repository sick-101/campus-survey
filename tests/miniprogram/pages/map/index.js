const config = require('../../config')
const categories = require('../../lib/categories')
const survey = require('../../lib/survey')
const byId = Object.fromEntries(categories.map(item => [item.id,item]))
const {time,build} = require('../../lib/export')
const notify = title => wx.showToast({title, icon:'none'})
const locate = () => new Promise((resolve,reject) => wx.getLocation({
  type:'gcj02', isHighAccuracy:true, highAccuracyExpireTime:4500, success:resolve, fail:reject
}))
const getCenter = map => new Promise((resolve,reject) => {
  const timer=setTimeout(()=>reject(new Error('地图尚未就绪，等底图显示后再保存')),8000)
  map.getCenterLocation({
    success:position=>{clearTimeout(timer);resolve(position)},
    fail:()=>{clearTimeout(timer);reject(new Error('未能读取地图中心，请重试'))}
  })
})
const newState = () => ({
  editing:false, mode:'', busy:false, locating:false, locationError:'', accuracy:null, more:false,
  expanded:false, fields:{}, photoItems:[], detail:null, detailUrls:[], detailFields:[]
})

Page({
  data:{
    ...config.campus, ...newState(), mapKey:config.mapKey, scale:17, screen:'home',
    allowed:false,authNote:'正在核对小组身份…',loginCode:'',me:-1,members:[],joined:0,pendingCount:0,queue:[],manage:null,exporting:false,
    categories, quick:categories.slice(0,3), extra:categories.slice(3),
    selected:categories[0], markers:[], count:0, local:survey.local,
    status:survey.local ? '本机体验' : '微信登录中', loadFailed:false, gpsAllowed:false,
    syncBusy:false,syncOp:'',syncStage:'',syncFailure:''
  },
  onLoad() {
    this.rows = []
    this.cloudRows = []
    this.networkHandler = state => { if (state.isConnected && this.visible) this.refresh() }
    wx.onNetworkStatusChange(this.networkHandler)
    this.idMap = new Map()
    this.byMarker = new Map()
    this.locationRequest = 0
    this.detailRequest = 0
    const recent = wx.getStorageSync('campus-survey.last-category')
    if (byId[recent]) this.setData({selected:byId[recent]})
  },
  onShow() {
    this.visible = true
    this.refresh()
    this.timer = setInterval(() => this.refresh(), 30000)
  },
  onHide() {
    this.visible = false
    clearInterval(this.timer)
  },
  onUnload() {
    this.onHide()
    wx.offNetworkStatusChange(this.networkHandler)
    this.locationRequest++
    this.detailRequest++
  },
  async refresh(retry=false) {
    if (!this.visible) return
    if (this.refreshing) {this.refreshAgain=true;if(retry===true)this.retryAgain=true;return}
    this.refreshing = true
    this.setData({syncBusy:true,syncFailure:''})
    try {
      const user = await survey.login()
      if (!user.allowed) {
        this.lock(user.setup ? '请先配置小组云环境' : '仅限小组成员使用',user.code)
        return
      }
      this.owner=user.owner
      this.setData({allowed:true,me:user.me,members:user.members,joined:user.members.filter(s=>s.joined).length})
      this.renderRows()
      try {
        await survey.sync(retry===true,(syncOp,syncStage)=>this.setData({syncOp,syncStage}))
      } catch(err) {
        if (!survey.hasAccess()) throw err
        console.warn('survey sync',err)
      }
      const rows = await survey.list()
      survey.acknowledge(rows)
      this.cloudRows = rows
      this.renderRows()
      const waiting=survey.pending().length>0
      this.setData({status:survey.local ? '本机体验' : waiting ? '待同步' : '小组已同步',loadFailed:waiting})
    } catch (err) {
      console.warn('survey refresh',err)
      if (!survey.hasAccess()) this.lock('暂时无法验证身份，联网后重试')
      else this.renderRows()
      this.setData({status:'同步失败 · 重试',loadFailed:true,syncFailure:'暂时无法连接小组，请联网后重试'})
    } finally {
      this.refreshing = false
      this.setData({syncBusy:false,syncOp:'',syncStage:''})
      if (this.refreshAgain) {
        const again=this.retryAgain===true
        this.refreshAgain=false;this.retryAgain=false;this.refresh(again)
      }
    }
  },
  lock(authNote,code='') {
    this.cloudRows=[]
    this.rows=[]
    this.byMarker.clear()
    this.locationRequest++
    this.detailRequest++
    this.setData({...newState(),allowed:false,authNote,loginCode:code || '',markers:[],count:0,members:[],queue:[],pendingCount:0,screen:'home'})
  },
  copyCode() { if (this.data.loginCode) wx.setClipboardData({data:this.data.loginCode}) },
  renderRows() {
    const queue = survey.pending()
    const rows = new Map(this.cloudRows.map(r=>[r._id,r]))
    const names = this.data.members
    queue.forEach(entry=>{
      const p=entry.point
      const id=p.id || this.owner+'-'+p.key
      const old=rows.get(id)
      if (entry.action==='remove') rows.delete(id)
      else rows.set(id,{...old,...p,_id:id,author:old ? old.author : this.data.me,createdAt:(old && old.createdAt) || p.capturedAt,
        photos:entry.photos.map(v=>v.stored || v.path),pending:true,
        draftPhotos:entry.photos.filter(v=>!v.stored).map(v=>v.path)})
    })
    this.showRows([...rows.values()])
    this.setData({members:names.map(m=>({...m,count:this.rows.filter(p=>p.author===m.slot).length})),
      joined:names.filter(m=>m.joined).length,pendingCount:queue.length,
      queue:queue.map(e=>({op:e.point.op,name:((byId[e.point.category] || {}).name || '点位')+(e.action==='remove' ? ' · 撤销' : ''),
        problem:e.lastError || e.problem || '',photoCount:e.photos.length,failedPhoto:e.failedPhoto || '',time:time(e.point.capturedAt)}))})
  },
  showRows(rows) {
    this.rows = rows.filter(row => byId[row.category])
    this.byMarker.clear()
    const markers = this.rows.map(row => {
      if (!this.idMap.has(row._id)) this.idMap.set(row._id,this.idMap.size + 1)
      const id = this.idMap.get(row._id)
      this.byMarker.set(id,row)
      return { id, latitude:row.latitude, longitude:row.longitude, iconPath:byId[row.category].icon,
        width:23, height:23, anchor:{x:0.5,y:0.5} }
    })
    this.setData({markers,count:markers.length})
  },
  start() {
    if (!this.data.allowed) return
    this.original=null
    this.locationRequest++
    this.draftKey = survey.key()
    this.gps = null
    this.setData({...newState(),screen:'add'})
  },
  close() {
    if (this.data.busy) return
    this.locationRequest++
    this.detailRequest++
    this.setData({...newState(),screen:'home'})
  },
  manual() {
    if (this.data.busy) return
    this.locationRequest++
    this.setData({mode:'manual',locating:false,locationError:'',accuracy:null})
  },
  async useGps() {
    if (this.data.busy) return
    const request = ++this.locationRequest
    this.gps = null
    this.setData({mode:'gps',locating:true,locationError:'',accuracy:null})
    try {
      const fix = await locate()
      if (request !== this.locationRequest) return
      this.gps = fix
      this.setData({latitude:fix.latitude,longitude:fix.longitude,scale:19,gpsAllowed:true,
        locating:false,accuracy:fix.accuracy > 0 ? Math.max(1,Math.round(fix.accuracy)) : null}, () => {
        if (request === this.locationRequest) wx.createMapContext('survey-map',this).moveToLocation({latitude:fix.latitude,longitude:fix.longitude})
      })
    } catch (err) {
      if (request !== this.locationRequest) return
      this.setData({locating:false,locationError:'定位未成功，可重试或切换到地图选点'})
    }
  },
  async recenter() {
    const request = ++this.locationRequest
    try {
      const fix = await locate()
      if (request !== this.locationRequest || this.data.screen !== 'home') return
      this.setData({latitude:fix.latitude,longitude:fix.longitude,scale:19,gpsAllowed:true})
      wx.createMapContext('survey-map',this).moveToLocation({latitude:fix.latitude,longitude:fix.longitude})
    } catch (err) {
      if (request === this.locationRequest) notify('无法定位，仍可在地图上手动选点')
    }
  },
  chooseCategory(e) {
    if (this.data.busy) return
    const selected = byId[e.currentTarget.dataset.id]
    if (!selected) return
    this.setData({selected, more:false})
  },
  toggleMore() { if (!this.data.busy) this.setData({more:!this.data.more}) },
  toggleExtras() { if (!this.data.busy) this.setData({expanded:!this.data.expanded}) },
  fieldInput(e) {
    this.setData({['fields.' + e.currentTarget.dataset.key]:e.detail.value})
  },
  addPhotos() {
    if (this.data.busy || this.data.photoItems.length >= 3) return
    wx.chooseMedia({
      mediaType:['image'],sourceType:['camera','album'],sizeType:['compressed'],
      count:3-this.data.photoItems.length,
      success:res => {
        const items = res.tempFiles.map(file => ({key:survey.key(),path:file.tempFilePath}))
        this.setData({photoItems:this.data.photoItems.concat(items)})
      }
    })
  },
  removePhoto(e) {
    if (this.data.busy) return
    this.setData({photoItems:this.data.photoItems.filter(photo => photo.key !== e.currentTarget.dataset.key)})
  },
  async save() {
    const d = this.data
    if (d.busy || !d.mode || (d.mode === 'gps' && !this.gps)) return
    this.setData({busy:true})
    try {
      const fix = d.mode === 'keep' ? this.original : d.mode === 'gps' ? this.gps : await getCenter(wx.createMapContext('survey-map',this))
      const fields = {}
      for (const name of [...d.selected.fields,'备注']) {
        if ((d.fields[name] || '').trim()) fields[name] = d.fields[name].trim()
      }
      const orig = this.original
      const point = {key:this.draftKey,op:this.draftKey,id:(orig && orig._id) || '',version:(orig && orig.version) || 0,
        category:d.selected.id,mode:d.mode==='keep' ? orig.mode : d.mode,latitude:fix.latitude,
        longitude:fix.longitude,accuracy:d.mode==='keep' ? orig.accuracy : d.mode==='gps' ? d.accuracy : null,
        capturedAt:Date.now(),fields}
      await survey.save(point,this.data.photoItems)
      if (survey.local) this.cloudRows=await survey.list()
      this.renderRows()
      this.setData({...newState(),screen:'home',latitude:fix.latitude,longitude:fix.longitude,scale:19})
      notify(survey.local ? '已存到本机' : '已存草稿，准备同步')
      try { wx.setStorageSync('campus-survey.last-category',point.category) } catch (err) { console.warn(err) }
      this.refresh()
    } catch (err) {
      console.warn('survey save',err)
      this.setData({busy:false})
      notify(err.message || '保存失败，资料仍在表单中')
    }
  },
  async inspect(e) {
    if (this.data.screen !== 'home') return
    const point = this.byMarker.get(Number(e.detail.markerId))
    if (!point) return
    const request = ++this.detailRequest
    this.setData({screen:'detail',detail:{...point,kind:byId[point.category],authorName:(this.data.members[point.author] || {}).name || '历史记录（未署名）',when:time(point.createdAt),canEdit:!point.pending && (this.data.me===0 || this.data.me===point.author)},detailUrls:point.draftPhotos || [],
      detailFields:Object.entries(point.fields || {}).map(([name,value]) => ({name,value}))})
    if (!point.photos.length || point.pending) return
    try {
      const urls = await survey.photoUrls(point)
      if (request === this.detailRequest) this.setData({detailUrls:urls})
    } catch (err) { if (request === this.detailRequest) notify('照片加载失败，请重新打开标注') }
  },
  editPoint() {
    const p=this.data.detail
    if (!p || !p.canEdit || this.data.busy) return
    this.detailRequest++
    this.original=p
    this.draftKey=survey.key()
    const photos=p.photos.map((stored,i)=>({key:survey.key(),stored,path:this.data.detailUrls[i] || ''}))
    this.setData({...newState(),screen:'add',editing:true,mode:'keep',latitude:p.latitude,longitude:p.longitude,
      scale:19,selected:p.kind,fields:{...p.fields},photoItems:photos,expanded:true})
  },
  async claimPoint() {
    const p=this.data.detail
    if (!survey.local || !p || p.author!==-1 || this.data.busy) return
    const answer=await wx.showModal({title:'认领历史点位',content:'确认这个点位是你采集的吗？确认后会写入你的署名。',confirmText:'确认认领'})
    if (!answer.confirm) return
    this.setData({busy:true})
    try {
      const {kind,canEdit,when,authorName,...record}=p
      await survey.save({...record,id:p._id,claim:true},p.photos.map(stored=>({stored})))
      this.cloudRows=await survey.list()
      this.renderRows()
      this.setData({...newState(),screen:'home'})
    } catch (err) {this.setData({busy:false});notify(err.message || '认领失败')}
  },
  async removePoint() {
    const p=this.data.detail
    if (!p || !p.canEdit || this.data.busy) return
    const answer=await wx.showModal({title:'撤销这个标注？',content:'该点位将从小组地图和导出结果中移除。',confirmText:'撤销标注',confirmColor:'#aa403c'})
    if (!answer.confirm || this.data.busy) return
    this.setData({busy:true})
    try {
      const op=survey.key()
      await survey.save({id:p._id,category:p.category,version:p.version,key:op,op,capturedAt:Date.now()},[],'remove')
      if (survey.local) this.cloudRows=await survey.list()
      this.renderRows()
      this.setData({...newState(),screen:'home'})
      this.refresh()
    } catch(err) {this.setData({busy:false});notify(err.message || '撤销失败')}
  },
  group() { if(this.data.allowed && this.data.screen==='home') this.setData({screen:'group',manage:null}) },
  openDrafts() {
    if (!['home','group'].includes(this.data.screen)) return
    this.draftsFrom=this.data.screen
    this.setData({screen:'drafts'})
  },
  closeDrafts() { this.setData({screen:this.draftsFrom || 'home'}) },
  syncBadge() {
    if (this.data.pendingCount && ['home','group'].includes(this.data.screen)) return this.openDrafts()
    this.refresh(true)
  },
  retryDrafts() { this.refresh(true) },
  async replaceDraftPhoto(e) {
    const {op,photo}=e.currentTarget.dataset
    try {
      const result=await wx.chooseMedia({mediaType:['image'],count:1,sizeType:['compressed'],sourceType:['album','camera']})
      await survey.replacePhoto(op,photo,result.tempFiles[0].tempFilePath)
      this.renderRows()
      this.refresh(true)
    } catch(err) {
      if (!String(err.errMsg || '').includes('cancel')) notify(err.message || '未能替换，原草稿已保留')
    }
  },
  manageMember(e) {
    if (this.data.me!==0) return
    const member=this.data.members[e.currentTarget.dataset.slot]
    this.setData({manage:{...member,code:''}})
  },
  manageField(e) {this.setData({['manage.'+e.currentTarget.dataset.field]:e.detail.value})},
  backGroup() {if (!this.data.busy) this.setData({manage:null})},
  async saveMember() {
    const m=this.data.manage
    if (!m || this.data.busy) return
    const name=m.name.trim(),code=m.code.trim().toLowerCase()
    if (!name) return notify('请填写组内称呼')
    if (code && !/^[a-f0-9]{32}$/.test(code)) return notify('请粘贴成员的完整绑定码')
    this.setData({busy:true})
    try {
      const user=await survey.bind(m.slot,name,code)
      this.setData({members:user.members,manage:null})
      this.renderRows()
    } catch(err) {notify(err.message || '保存失败')}
    finally {this.setData({busy:false})}
  },
  async discardDraft(e) {
    const op=e.currentTarget.dataset.op
    const answer=await wx.showModal({title:'丢弃待同步草稿？',content:'仅删除本机这次待提交的修改。',confirmText:'丢弃'})
    if (!answer.confirm) return
    try {await survey.discard(op);this.renderRows();this.refresh()} catch(err){notify('请稍后重试')}
  },
  async exportData() {
    if (this.data.me!==0 || this.data.exporting) return
    const choice=await wx.showActionSheet({itemList:['Excel 工作簿（.xlsx）','GeoJSON 地图数据']}).catch(()=>null)
    if (!choice) return
    const format=choice.tapIndex===0 ? 'xlsx' : 'geojson'
    this.setData({exporting:true})
    try {
      await survey.sync()
      if (survey.pending().length) throw new Error('请先处理待同步草稿')
      const rows=await survey.list('export')
      const output=build(format,rows,this.data.members)
      const name='校园调研.'+format
      const filePath=wx.env.USER_DATA_PATH+'/'+name
      wx.getFileSystemManager().writeFileSync(filePath,output,format==='geojson' ? 'utf8' : undefined)
      if (format==='xlsx') await wx.openDocument({filePath,fileType:'xlsx',showMenu:true})
      else await wx.shareFileMessage({filePath,fileName:name})
    } catch(err){if(!String(err.errMsg).includes('cancel')) notify(err.message || '无法打开文件，请在手机上导出')}
    finally {this.setData({exporting:false})}
  },
  preview(e) {
    wx.previewImage({urls:this.data.detailUrls,current:e.currentTarget.dataset.url})
  }
})
