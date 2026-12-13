const definitions = [
  ['cover','井盖','类型 编号 厂商'],
  ['tree','树木','树种 编号'],
  ['lamp','路灯','类型 编号 高度'],
  ['bin','垃圾桶','类型 数据'],
  ['sculpture','塑像','名称 描述 导游词'],
  ['bench','长椅','类型 材质'],
  ['building','建筑','名称 用途 楼层数 面积'],
  ['road','道路中心线','名称 路宽 铺砖类型'],
  ['river','河流中心线','名称 水质等级 水位等级'],
  ['square','广场','名称 用途 面积'],
  ['field','操场','名称 用途 面积'],
  ['grass','草地','名称 类型'],
  ['woods','林地','名称 类型'],
  ['parking','停车场','名称'],
  ['lake','湖泊','名称'],
  ['landmark','其他地标','名称 描述']
]
module.exports = definitions.map(([id, name, fields]) => ({
  id, name, fields: fields.split(' '), icon: '/icons/' + id + '.png'
}))
