const router = require('express').Router();
const { DataTypes, Op, Transaction } = require('sequelize');
const { randomUUID } = require('crypto');
const { sequelize, WarehouseMaster, MaterialMaster, Inventory, Lot, Packing, FinishedGoods, ProductionBatch, StockMovement, Stack, User } = require('../models/index');
const { verifyAccessToken } = require('../helpers/jwt.helper');
const { attachUser, authorizeRoleOrModule, authorize } = require('../middlewares/auth.middleware');
const error = require('http-errors');
const Register = sequelize.define('StockAdjustmentRegister', {
  id: {type: DataTypes.BIGINT, primaryKey:true, autoIncrement:true},
  warehouse_id: {type:DataTypes.BIGINT, allowNull:false},
  warehouse_name: DataTypes.STRING,
  submitted_by: {type:DataTypes.BIGINT, allowNull:false},
  entries: {type:DataTypes.JSON, allowNull:false},
  status: {type:DataTypes.STRING, defaultValue:'pending'},
  reviewed_by: DataTypes.BIGINT, reviewed_at: DataTypes.DATE,
  reason: DataTypes.TEXT, result: DataTypes.JSON,
}, {tableName:'stock_adjustment_registers', underscored:true});
const {Permission, RolePermission, UserPermission} = require("../models/index");
const admin = req => String(req.user.role?.role_name).toLowerCase()==='admin';
router.use(verifyAccessToken, attachUser);
router.use(async(req,res,next)=>{try{
 const [rg,ug]=await Promise.all([RolePermission.findAll({where:{role_id:req.user.role_id,is_deleted:false}}),UserPermission.findAll({where:{user_id:req.user.id,is_deleted:false}})]);
 const grants=await Permission.findAll({where:{id:{[Op.in]:[...rg,...ug].map(x=>x.permission_id)},is_deleted:false}});
 const codes=new Set(grants.map(x=>x.code));
 req.canSubmit=admin(req)||codes.has('stock_adjustment.submit');
 req.canReview=admin(req)||codes.has('stock_adjustment.verify');
 if(!req.canSubmit&&!req.canReview)return next(error(403,'Stock adjustment permission required'));
 next();}catch(e){next(e);}});
const submitOnly=(req,res,next)=>req.canSubmit?next():next(error(403,'Stock Adjustment permission required'));
const reviewOnly=(req,res,next)=>req.canReview?next():next(error(403,'Stock Verification permission required'));
const wrap = fn => async(req,res,next)=>{try{await fn(req,res);}catch(e){next(e);}};
const round = n => Math.round(n*100)/100;
const key = (m,s)=>`${m}|${Number(s)}`;
const tx = fn => sequelize.transaction({isolationLevel:Transaction.ISOLATION_LEVELS.SERIALIZABLE},fn);
async function snapshotWarehouse(reg,t) {
  const opts={transaction:t,lock:t.LOCK.UPDATE};
  const wh=await WarehouseMaster.findOne({where:{id:reg.warehouse_id,is_deleted:false},...opts});
  if(!wh) throw error(404,'Warehouse not found');
  const groups=new Map();
  for(const e of reg.entries){const k=key(e.material_id,e.pack_size); if(!groups.has(k)) groups.set(k,{...e,warehouse_id:wh.id,warehouse_name:wh.name,physical:0,system:0,raw:[],packed:[]}); const g=groups.get(k);g.physical=round(g.physical+e.qty);}
  const ensure=async(m,size)=>{const k=key(m,size);if(!groups.has(k)&&reg.full){const material=await MaterialMaster.findByPk(m,opts);groups.set(k,{warehouse_id:wh.id,warehouse_name:wh.name,material_id:m,material_name:material?.name||`Material #${m}`,pack_size:Number(size),bags:0,qty:0,physical:0,system:0,raw:[],packed:[]});}return groups.get(k);};
  const raw=await Inventory.findAll({where:{warehouse_id:wh.id,stage:'raw',is_deleted:false,balance_qty:{[Op.gt]:0}},order:[['id','ASC']],...opts});
  const fg=await FinishedGoods.findAll({where:{warehouse_id:wh.id,is_deleted:false,fg_status:{[Op.ne]:'dispatched'},qty:{[Op.gt]:0}},order:[['id','ASC']],...opts});
  for(const r of raw){const lot=await Lot.findByPk(r.lot_id,opts);if(!lot)throw error(409,"Stock lot missing");const g=await ensure(r.material_id,lot.bag_size);if(g){g.raw.push({r,lot});g.system+=Number(r.balance_qty);}}
  for(const r of fg){const p=await Packing.findOne({where:{id:r.packing_id,is_deleted:false},...opts});if(!p)throw error(409,"Packing record missing");const lot=await Lot.findByPk(p.lot_id,opts);if(!lot)throw error(409,"Packed lot missing");const g=await ensure(lot.material_id,p.pack_size);if(g){g.packed.push({r,lot});g.system+=Number(r.qty)/100;}}
  const rows=[...groups.values()];for(const g of rows){g.system=Math.round(g.system*1000)/1000;g.difference=Math.round((g.physical-g.system)*1000)/1000;}
  return {wh,rows};
}
async function snapshot(reg,t) {
  const grouped=new Map();
  for(const e of reg.entries){const id=String(e.warehouse_id||reg.warehouse_id);if(!grouped.has(id))grouped.set(id,[]);grouped.get(id).push(e);}
  const rows=[];const warehouses=new Map();
  for(const id of [...grouped.keys()].sort()){const part=await snapshotWarehouse({warehouse_id:id,entries:grouped.get(id),full:grouped.get(id).every(e=>e.full_reconciliation===true)},t);warehouses.set(id,part.wh);rows.push(...part.rows);}
  return {rows,warehouses};
}
const publicRows=rows=>rows.map(({raw,packed,...g})=>g);
router.get('/lookups',wrap(async(req,res)=>{const [warehouses,materials]=await Promise.all([WarehouseMaster.findAll({where:{is_deleted:false},attributes:['id','name']}),MaterialMaster.findAll({where:{is_deleted:false},attributes:['id','name']})]);res.json({warehouses,materials,canReview:req.canReview,canSubmit:req.canSubmit});}));
router.post('/materials',submitOnly,wrap(async(req,res)=>{
 const name=String(req.body.name||'').trim(),category=String(req.body.category||'').trim().toLowerCase();
 if(!name||name.length>100||!category||category.length>30)throw error(400,'Enter a material name (max 100) and category (max 30)');
 const material=await tx(async t=>{const existing=await MaterialMaster.findOne({where:{name,is_deleted:false},transaction:t,lock:t.LOCK.UPDATE});if(existing)throw error(409,'Material already exists. Select it from the dropdown.');return MaterialMaster.create({name,category,material_code:'SA-'+randomUUID().replace(/-/g,'').slice(0,24),created_by:req.user.id},{transaction:t});});
 res.status(201).json({id:material.id,name:material.name,material_code:material.material_code,category:material.category});
}));
router.get('/',wrap(async(req,res)=>{const rows=await Register.findAll({where:req.canReview?{}:{submitted_by:req.user.id},order:[['id','DESC']]}); const ids=[...new Set(rows.map(r=>r.reviewed_by).filter(Boolean))]; const users=await User.findAll({where:{id:{[Op.in]:ids}},attributes:['id','username']}); const names=new Map(users.map(u=>[String(u.id),u.username])); res.json(rows.map(r=>({...r.toJSON(),reviewed_username:r.reviewed_by?(names.get(String(r.reviewed_by))||'Unavailable user'):null}))); }));
router.post('/',submitOnly,wrap(async(req,res)=>{const {warehouse_id,entries}=req.body;if(!warehouse_id)throw error(400,"Select one warehouse");if(!Array.isArray(entries)||!entries.length||entries.length>500)throw error(400,'Enter 1–500 stock lines');const reg=await tx(async t=>{const clean=[];for(const e of entries){if(e.warehouse_id&&String(e.warehouse_id)!==String(warehouse_id))throw error(400,"Only one warehouse per register");const wh=await WarehouseMaster.findOne({where:{id:e.warehouse_id||warehouse_id,is_deleted:false},transaction:t});if(!wh)throw error(400,'Invalid warehouse');const size=Number(e.pack_size),bags=Number(e.bags);if(!Number.isFinite(size)||size<=0||size>100000||round(size)!==size||!Number.isSafeInteger(bags)||bags<0||bags>10000000||size*bags/100>=1e10||Math.abs(size*bags/100-round(size*bags/100))>1e-7)throw error(400,'Invalid bags or pack size; quantity must be representable to 0.01 Qtl');const m=await MaterialMaster.findOne({where:{id:e.material_id,is_deleted:false},transaction:t});if(!m)throw error(400,'Invalid material');clean.push({full_reconciliation:true,warehouse_id:wh.id,warehouse_name:wh.name,material_id:m.id,material_name:m.name,pack_size:size,bags,qty:round(size*bags/100)});}const names=[...new Set(clean.map(e=>e.warehouse_name))];return Register.create({warehouse_id:clean[0].warehouse_id,warehouse_name:names.length===1?names[0]:`Multiple warehouses (${names.length})`,submitted_by:req.user.id,entries:clean},{transaction:t});});res.status(201).json(reg);}));
router.get('/:id/compare',reviewOnly,wrap(async(req,res)=>{const result=await tx(async t=>{const reg=await Register.findByPk(req.params.id,{transaction:t});if(!reg)throw error(404,'Register not found');if(reg.status!=='pending')return reg.result;return publicRows((await snapshot(reg,t)).rows);});res.json(result);}));
router.post('/:id/review',reviewOnly,wrap(async(req,res)=>{const result=await tx(async t=>{const reg=await Register.findByPk(req.params.id,{transaction:t,lock:t.LOCK.UPDATE});if(!reg||reg.status!=='pending')throw error(409,'Register already reviewed or missing');if(req.body.action==='reject'){const reason=String(req.body.reason||'').trim();if(!reason||reason.length>2000)throw error(400,'Rejection reason required (max 2000 characters)');await reg.update({status:'rejected',reviewed_by:req.user.id,reviewed_at:new Date(),reason,result:[]},{transaction:t});return reg;}const {warehouses,rows}=await snapshot(reg,t);const current=publicRows(rows);if(JSON.stringify(current)!==JSON.stringify(req.body.comparison))throw error(409,'Stock changed. Refresh comparison before reviewing');const differs=rows.some(g=>g.difference!==0);const reason=String(req.body.reason||'').trim();if(differs&&(req.body.action!=='adjust'||!reason))throw error(400,'Adjustment reason required');if(!differs&&req.body.action!=='verify')throw error(400,'Use Verify Stock');const opts={transaction:t,lock:t.LOCK.UPDATE};const actor=req.user.id;
for(const g of rows){if(!g.difference)continue;const wh=warehouses.get(String(g.warehouse_id));
// Avoid changing stock committed to a pending production batch.
const pending=await ProductionBatch.findAll({where:{warehouse_id:wh.id,batch_status:'pending',is_deleted:false},...opts});if(pending.some(b=>String(b.material_id)===String(g.material_id)||(Array.isArray(b.materials_data)&&b.materials_data.some(x=>String(x.material_id)===String(g.material_id)))))throw error(409,'Material has pending production reservations; complete or cancel them first');
if(round(g.difference)!==g.difference)throw error(409,'Difference exceeds inventory decimal precision');
const change=async(r,lot,delta,packed)=>{if(packed){await r.update({qty:round(Number(r.qty)+delta*100),updated_by:actor},{transaction:t});const shadows=await Inventory.findAll({where:{warehouse_id:wh.id,lot_id:lot.id,stage:'fg',is_deleted:false},...opts});let left=delta;for(const s of shadows){const d=left>0?left:-Math.min(-left,Number(s.balance_qty));if(d)await updateInv(s,d);left=round(left-d);if(!left)break;}if(left>0)await Inventory.create({warehouse_id:wh.id,lot_id:lot.id,material_id:g.material_id,stage:'fg',qty_in:left,balance_qty:left,as_of:new Date(),created_by:actor,plant_id:wh.plant_id},{transaction:t});}else await updateInv(r,delta);await lot.update({qty:Math.max(0,round(Number(lot.qty)+delta)),updated_by:actor},{transaction:t});};
const updateInv=async(r,d)=>r.update({balance_qty:round(Number(r.balance_qty)+d),qty_in:round(Number(r.qty_in||0)+Math.max(d,0)),qty_out:round(Number(r.qty_out||0)+Math.max(-d,0)),as_of:new Date(),updated_by:actor},{transaction:t});
if(g.difference<0){let left=-g.difference;for(const [items,packed] of [[g.raw,false],[g.packed,true]])for(const {r,lot} of items){const d=Math.min(left,packed?Number(r.qty)/100:Number(r.balance_qty));if(d){await change(r,lot,-d,packed);left=round(left-d);}if(!left)break;}if(left)throw error(409,'Unable to allocate shortage');}else if(g.packed.length&&!g.raw.length){const {r,lot}=g.packed[0];await change(r,lot,g.difference,true);}else {const lot=await Lot.create({lot_no:'SA-'+randomUUID().replace(/-/g,'').slice(0,24),material_id:g.material_id,warehouse_id:wh.id,qty:g.difference,bag_size:g.pack_size,destination:'warehouse',unloading_status:'completed',created_by:actor,plant_id:wh.plant_id},{transaction:t});await Inventory.create({lot_id:lot.id,material_id:g.material_id,warehouse_id:wh.id,stage:'raw',qty_in:g.difference,balance_qty:g.difference,as_of:new Date(),created_by:actor,plant_id:wh.plant_id},{transaction:t});await Stack.create({stack_code:lot.lot_no,lot_id:lot.id,warehouse_id:wh.id,qty:g.difference,stacked_at:new Date(),created_by:actor,plant_id:wh.plant_id},{transaction:t});}
await StockMovement.create({material_id:g.material_id,qty:Math.abs(g.difference),movement_type:g.difference>0?'in':'out',from_location:g.difference>0?'Stock adjustment':wh.name,to_location:g.difference>0?wh.name:'Stock adjustment',moved_at:new Date(),created_by:actor,plant_id:wh.plant_id},{transaction:t});}
const after=await snapshot(reg,t);if(after.rows.some(g=>g.difference!==0))throw error(409,'Final stock does not match physical count; adjustment rolled back');await reg.update({status:differs?'adjusted_verified':'verified',reviewed_by:actor,reviewed_at:new Date(),reason,result:current},{transaction:t});return reg;});res.json(result);}));
module.exports=router;
