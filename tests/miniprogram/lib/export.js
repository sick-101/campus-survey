const {zipSync,strToU8,wgs84} = require('./vendor/export-tools')
const categories = require('./categories')
const ns = 'http://schemas.openxmlformats.org/'
const sheet = ns+'spreadsheetml/2006/main'
const office = ns+'officeDocument/2006/relationships'
const packages = ns+'package/2006/relationships'
const escape = value => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
function time(value) {
  if (!value) return ''
  const t = new Date(value).getTime()
  return Number.isFinite(t) ? new Date(t+8*3600000).toISOString().slice(0,19).replace('T',' ') : ''
}
function col(index) {
  let result = ''
  for (let n=index+1;n;n=Math.floor((n-1)/26)) result=String.fromCharCode(65+(n-1)%26)+result
  return result
}
function workbook(rows) {
  const fields = [...new Set(rows.flatMap(row=>Object.keys(row)))]
  const table = [fields,...rows.map(row=>fields.map(field=>row[field] == null ? '' : row[field]))]
  const xml = table.map((cells,r)=>'<row r="'+(r+1)+'">'+cells.map((value,i)=>{
    const ref = col(i)+(r+1)
    return typeof value === 'number' ? '<c r="'+ref+'"><v>'+value+'</v></c>' :
      '<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+escape(value)+'</t></is></c>'
  }).join('')+'</row>').join('')
  const files = {
    '[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels':'<Relationships xmlns="'+packages+'"><Relationship Id="rId1" Type="'+office+'/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml':'<workbook xmlns="'+sheet+'" xmlns:r="'+office+'"><sheets><sheet name="校园调研" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':'<Relationships xmlns="'+packages+'"><Relationship Id="rId1" Type="'+office+'/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml':'<worksheet xmlns="'+sheet+'"><cols><col min="1" max="'+fields.length+'" width="22" customWidth="1"/></cols><sheetData>'+xml+'</sheetData><autoFilter ref="A1:'+col(fields.length-1)+table.length+'"/></worksheet>'
  }
  for (const path of Object.keys(files)) files[path]=strToU8(files[path])
  return zipSync(files).buffer
}
function build(format,points,members) {
  if (!points.length) throw new Error('还没有可导出的点位')
  const rows = points.map(p=>({
    点位编号:p._id,类别:(categories.find(c=>c.id===p.category) || {}).name || p.category,
    采集人:(members[p.author] || {}).name || '历史记录（未署名）',采集时间:time(p.createdAt),
    '经度（GCJ-02）':p.longitude,'纬度（GCJ-02）':p.latitude,
    采集方式:p.mode==='gps' ? '当前位置' : '地图选点','定位精度（米）':p.accuracy || '',
    ...p.fields
  }))
  if (format==='xlsx') return workbook(rows)
  return JSON.stringify({type:'FeatureCollection',features:rows.map((properties,i)=>({
    type:'Feature',id:points[i]._id,properties,
    geometry:{type:'Point',coordinates:wgs84(points[i].longitude,points[i].latitude)}
  }))})
}
module.exports = {build,time}
