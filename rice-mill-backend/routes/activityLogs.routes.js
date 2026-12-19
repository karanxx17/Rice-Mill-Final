const router = require('express').Router();
const {DataTypes, Op} = require('sequelize');
const {sequelize, User, Role} = require('../models/index');
const {verifyAccessToken} = require('../helpers/jwt.helper');
const {attachUser, authorize} = require('../middlewares/auth.middleware');
const Log = sequelize.define('ActivityLog', {
 id:{type:DataTypes.BIGINT,primaryKey:true,autoIncrement:true}, actor_id:DataTypes.BIGINT,
 actor_name:DataTypes.STRING, role_name:DataTypes.STRING, module:DataTypes.STRING,
 action:DataTypes.STRING, path:DataTypes.TEXT, details:DataTypes.JSON,
 remarks:DataTypes.JSON
},{tableName:'activity_logs',underscored:true,indexes:[{fields:['module','created_at']},{fields:['actor_id']}]});
// Keep only business reference and quantity fields; never store credentials or uploaded files.
const allowed=/^(id|.*_id|.*_no|.*_qty|.*_quantity|.*_date|.*_name|.*_code|driver_mobile|mobile|license_no|vehicle_number|batch_status|qty|quantity|status|.*_status|action|bags|pack_size|rate|amount|data|items|entries|materials|materials_data|outputs|success|msg)$/i;
function safe(v,depth=0){if(depth>5)return null;if(Array.isArray(v))return v.slice(0,500).map(x=>safe(x,depth+1));if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).filter(([k])=>allowed.test(k)).map(([k,x])=>[k,safe(x,depth+1)]));return typeof v==='string'?v.slice(0,300):v;}
function capture(req,res,next){
 if(!['POST','PUT','PATCH','DELETE'].includes(req.method)||!req.path.startsWith('/api/')||/^\/api\/(auth|activity-logs)(\/|$)/.test(req.path))return next();
 const path=req.path.slice(0,1000), module=path.split('/')[2];let output;
 // Some legacy routers (including production) do not attach a user.
 // Resolve the signed access token for audit attribution only; do not change route authorization.
 const actorPromise=(async()=>{try{const token=/^Bearer\s+(.+)$/i.exec(req.headers.authorization||'')?.[1];if(!token)return null;const payload=require('jsonwebtoken').verify(token,process.env.ACCESS_TOKEN_SECRET);return await User.findByPk(payload.id,{attributes:['id','username','role_id','is_inactive'],include:[{model:Role,as:'role',attributes:['id','role_name']}]});}catch(e){console.error('Audit actor resolution failed:',e.message);return null;}})();
 const json=res.json;res.json=function(body){output=safe(body);return json.call(this,body);};
 res.on('finish',async()=>{if(res.statusCode<200||res.statusCode>=300||output?.success===false)return;const actor=await actorPromise||req.user;if(!actor||actor.is_inactive)return;
 const verb=path.match(/\/(finalize|swap|approve|reject|cancel|close|checkin|checkout|generatetoken|attach-details|review|convert|approval-edit)(?:\/|$)/)?.[1];
 const action=verb==='review'?(req.body?.action==='reject'?'reject':req.body?.action==='adjust'?'adjust':'verify'):verb||(path.endsWith('/status')&&['closed','cancelled','approved','rejected'].includes(req.body?.status)?({closed:'close',cancelled:'cancel',approved:'approve',rejected:'reject'}[req.body.status]):null)||({POST:'create',PUT:'edit',PATCH:'edit',DELETE:'delete'}[req.method]);
 Log.create({actor_id:actor.id,actor_name:actor.username||String(actor.id),role_name:actor.role?.role_name,module,action,path,details:{request:safe(req.body),response:output},remarks:[]}).catch(e=>console.error('Activity log write failed:',e.message));
 });next();
}
router.use(verifyAccessToken,attachUser,authorize('admin'));
router.get('/',async(req,res,next)=>{try{const where={};for(const k of ['module','action','role_name','actor_id'])if(req.query[k])where[k]=String(req.query[k]);if(req.query.from||req.query.to){where.createdAt={};for(const [k,op] of [['from',Op.gte],['to',Op.lt]])if(req.query[k]){const d=new Date(req.query[k]+'T00:00:00');if(!Number.isFinite(+d))return res.status(400).json({message:'Invalid date'});if(k==='to')d.setDate(d.getDate()+1);where.createdAt[op]=d;}}const page=Math.max(1,Math.min(100000,parseInt(req.query.page)||1));if(req.query.q){const q=String(req.query.q).trim().toLowerCase().slice(0,200);if(q){let count=0, rows=[], cursor=null;for(;;){const batch=await Log.findAll({where:{...where,...(cursor?{id:{[Op.lt]:cursor}}:{})},limit:200,order:[["id","DESC"]]});if(!batch.length)break;const extras=await searchReferences(batch);for(const row of batch){const plain=row.toJSON();const hay=JSON.stringify([plain,extras.get(String(row.id))]).toLowerCase();if(!hay.includes(q))continue;if(count>=(page-1)*50&&rows.length<50)rows.push(row);count++;}cursor=batch[batch.length-1].id;}return res.json({rows,count,page});}}const {rows,count}=await Log.findAndCountAll({where,limit:50,offset:(page-1)*50,order:[['id','DESC']]});res.json({rows,count,page});}catch(e){next(e);}});
// Resolve display labels without changing the original audit record.
const models=require('../models/index');
const references={material_id:['MaterialMaster','name','material_name'],warehouse_id:['WarehouseMaster','name','warehouse_name'],driver_id:['Driver','name','driver_name'],vehicle_id:['Vehicle','vehicle_no','vehicle_no'],po_id:['PurchaseOrder','po_no','po_no'],so_id:['SalesOrder','so_no','so_no'],customer_id:['Customer','name','customer_name'],vendor_id:['Vendor','name','vendor_name'],gate_entry_id:['GateEntry','token_no','token_no'],sampling_id:['Sampling','sample_code','sample_code'],batch_id:['ProductionBatch','batch_no','batch_no'],user_id:['User','username','username'],role_id:['Role','role_name','role_name'],created_by:['User','username','created_by_name'],updated_by:['User','username','updated_by_name']};
// Resolve references in batches for global search, including alternate business identifiers.
async function searchReferences(rows){
 const ids=new Map(), perRow=new Map(), labels=new Map();
 const aliases={purchase_order_id:'po_id',sales_order_id:'so_id',production_batch_id:'batch_id',reviewed_by:'user_id',submitted_by:'user_id'};
 const extra={material_id:['material_code'],driver_id:['mobile','license_no'],customer_id:['customer_code'],vendor_id:['vendor_code']};
 function add(refs,k,x){k=aliases[k]||k;if(!references[k])return;for(const id of Array.isArray(x)?x:[x]){if(!/^\d+$/.test(String(id)))continue;const v=String(id);if(!ids.has(k))ids.set(k,new Set());ids.get(k).add(v);refs.push([k,v]);}}
 function walk(v,refs){if(Array.isArray(v))return v.forEach(x=>walk(x,refs));if(!v||typeof v!=='object')return;for(const [k,x] of Object.entries(v)){add(refs,k,x);walk(x,refs);}}
 for(const row of rows){const refs=[];walk(row.details,refs);const match=String(row.path||'').match(/\/api\/(sales-orders|purchase-orders|production|gate|users)\/(?:so\/|po\/)?(\d+)(?:\/|$)/);if(match)add(refs,({'sales-orders':'so_id','purchase-orders':'po_id',production:'batch_id',gate:'gate_entry_id',users:'user_id'})[match[1]],match[2]);perRow.set(String(row.id),refs);}
 await Promise.all([...ids].map(async([k,values])=>{const [model,field]=references[k];const m=models[model];if(!m)return;const attributes=['id',field,...(extra[k]||[])].filter(x=>m.rawAttributes[x]);const found=await m.findAll({where:{id:{[Op.in]:[...values]}},attributes});labels.set(k,new Map(found.map(r=>[String(r.id),r.toJSON()])));}));
 return new Map([...perRow].map(([id,refs])=>[id,refs.map(([k,v])=>labels.get(k)?.get(v))]));
}
async function readableDetails(details){
 const ids=new Map(), labels=new Map();
 function collect(v){if(Array.isArray(v))return v.forEach(collect);if(!v||typeof v!=='object')return;for(const [k,x] of Object.entries(v)){if(references[k]){if(!ids.has(k))ids.set(k,new Set());for(const id of (Array.isArray(x)?x:[x]))if(/^\d+$/.test(String(id)))ids.get(k).add(String(id));}else collect(x);}}
 collect(details);
 await Promise.all([...ids].map(async([k,values])=>{const [model,field]=references[k];if(!values.size)return;try{const rows=await models[model].findAll({where:{id:{[Op.in]:[...values]}},attributes:['id',field]});labels.set(k,new Map(rows.map(r=>[String(r.id),r[field]])));}catch(e){console.error('Audit label lookup:',k,e.message);}}));
 function render(v){if(Array.isArray(v))return v.map(render);if(!v||typeof v!=='object')return v;const out={};for(const [k,x] of Object.entries(v)){const ref=references[k];if(!ref){out[k]=render(x);continue;}const target=ref[2];if(v[target]!=null&&v[target]!=='')continue;const resolve=id=>labels.get(k)?.get(String(id))|| (id==null?'—':`Unavailable reference (#${id})`);out[target]=Array.isArray(x)?x.map(resolve):resolve(x);}return out;}
 return render(details);
}
router.get('/:id/details',async(req,res,next)=>{try{const row=await Log.findByPk(req.params.id);if(!row)return res.status(404).json({message:'Log not found'});const plain=row.toJSON();res.json({...plain,details:await readableDetails(plain.details)});}catch(e){next(e);}});
router.patch('/:id/remarks',async(req,res,next)=>{try{const note=String(req.body.note||'').trim();if(!note||note.length>2000)return res.status(400).json({message:'Enter a remark of 1–2000 characters'});const row=await sequelize.transaction(async t=>{const r=await Log.findByPk(req.params.id,{transaction:t,lock:t.LOCK.UPDATE});if(!r)return null;await r.update({remarks:[...(r.remarks||[]),{note,actor_id:req.user.id,actor_name:req.user.username,at:new Date().toISOString()}]},{transaction:t});return r;});if(!row)return res.status(404).json({message:'Log not found'});res.json(row);}catch(e){next(e);}});
module.exports={router,capture,Log};
