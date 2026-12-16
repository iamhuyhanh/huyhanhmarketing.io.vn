import { HTML, SCHEMA, AGENT_SOURCE, INSTALLER, SSH_INSTALLER } from './assets.mjs';

const VERSION='2.2.1';
const NODE_RE=/^[a-z0-9][a-z0-9_-]{0,47}$/;
const ORIGIN='https://vps.huyhanhmarketing.io.vn';
const encoder=new TextEncoder();
const initialized=new WeakSet();
const keyCache=new Map();
const SEEDS=[['oracle','Oracle Singapore','Oracle',''],['openclaw','Jason OpenClaw','iNET',''],['hermes','Jason Hermes','iNET',''],['n8n','Jason n8n','iNET','']];

export class AppError extends Error { constructor(status,message){super(message);this.status=status;} }
const fail=(status,message)=>{throw new AppError(status,message);};
const now=()=>Math.floor(Date.now()/1000);
export const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(value)))).map(v=>v.toString(16).padStart(2,'0')).join('');
const random=()=>Array.from(crypto.getRandomValues(new Uint8Array(32))).map(v=>v.toString(16).padStart(2,'0')).join('');
export function equal(a,b){if(typeof a!=='string'||typeof b!=='string'||a.length!==b.length)return false;let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);return mismatch===0;}
function response(data,status=200,extra={}){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extra}});}
function textResponse(value,type='text/plain; charset=utf-8'){return new Response(value,{headers:{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});}
function decode(value){if(!/^[A-Za-z0-9_-]+$/.test(value))fail(401,'Phiên đăng nhập không hợp lệ');return Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}
function jsonPart(value){return JSON.parse(new TextDecoder().decode(decode(value)));}
function slug(value){if(typeof value!=='string'||!NODE_RE.test(value))fail(400,'Mã VPS/dịch vụ không hợp lệ');return value;}
function uuid(value){if(typeof value!=='string'||!/^[a-f0-9-]{36}$/.test(value))fail(400,'Mã yêu cầu không hợp lệ');return value;}
async function body(request,max=64000){if(Number(request.headers.get('Content-Length')||0)>max)fail(413,'Dữ liệu quá lớn');const raw=await request.text();if(encoder.encode(raw).length>max)fail(413,'Dữ liệu quá lớn');try{return JSON.parse(raw);}catch{fail(400,'JSON không hợp lệ');}}
export function csrf(request,env){if(request.headers.get('Origin')!==(env.APP_ORIGIN||ORIGIN))fail(403,'Nguồn yêu cầu không hợp lệ');if(!request.headers.get('Content-Type')?.startsWith('application/json'))fail(415,'Cần nội dung JSON');}

export async function operator(request,env){
  const team=env.ACCESS_TEAM_DOMAIN?.replace(/^https:\/\//,'').replace(/\/$/,'');
  if(!team||!env.ACCESS_AUD||!env.OWNER_EMAIL)fail(503,'Chưa cấu hình đăng nhập Cloudflare Access');
  if(!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(team))fail(503,'Cấu hình Access không hợp lệ');
  const raw=request.headers.get('Cf-Access-Jwt-Assertion');if(!raw)fail(401,'Đăng nhập để quản lý VPS');
  try{
    const parts=raw.split('.');if(parts.length!==3)throw Error();const header=jsonPart(parts[0]),claims=jsonPart(parts[1]);
    if(header.alg!=='RS256'||!header.kid)throw Error();
    if(claims.iss!=='https://'+team||!Number.isFinite(claims.exp)||claims.exp<=now()||!Number.isFinite(claims.iat)||claims.iat>now()+60||(claims.nbf&&claims.nbf>now()+30))throw Error();
    const audience=Array.isArray(claims.aud)?claims.aud:[claims.aud];if(!audience.includes(env.ACCESS_AUD)||String(claims.email||'').toLowerCase()!==env.OWNER_EMAIL.toLowerCase()||!claims.sub)throw Error();
    let cache=keyCache.get(team);if(!cache||cache.until<Date.now()||!cache.keys.some(k=>k.kid===header.kid)){
      const res=await fetch('https://'+team+'/cdn-cgi/access/certs');if(!res.ok)throw Error();const data=await res.json();cache={keys:data.keys,until:Date.now()+3600000};keyCache.set(team,cache);
    }
    const jwk=cache.keys.find(k=>k.kid===header.kid&&k.kty==='RSA');if(!jwk)throw Error();
    const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
    if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,decode(parts[2]),encoder.encode(parts[0]+'.'+parts[1])))throw Error();
    return {id:'web:'+claims.sub,email:claims.email};
  }catch{fail(401,'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');}
}

async function init(env){
  if(!env.DB)fail(503,'Chưa kết nối cơ sở dữ liệu');
  if(initialized.has(env.DB))return;
  await env.DB.exec(SCHEMA);
  await env.DB.batch(SEEDS.map(row=>env.DB.prepare('INSERT OR IGNORE INTO nodes(id,name,provider,host) VALUES(?,?,?,?)').bind(...row)));
  initialized.add(env.DB);
}
const setting=async(env,key)=> (await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first())?.value;
const setSetting=async(env,key,value)=>env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key,value).run();
const audit=async(env,actor,action,node='',service='',detail='')=>env.DB.prepare('INSERT INTO audit(at,actor,action,node_id,service,detail) VALUES(?,?,?,?,?,?)').bind(now(),actor,action,node,service,detail).run();
const notify=async(env,id,chat,text)=>{if(chat)await env.DB.prepare('INSERT OR IGNORE INTO notifications(id,chat,text,created) VALUES(?,?,?,?)').bind(id,String(chat),text.slice(0,3500),now()).run();};

export function sanitizeMetrics(input){
  const number=(key,min,max)=>{const n=input?.[key];return typeof n==='number'&&Number.isFinite(n)&&n>=min&&n<=max?n:null;};
  return {cpu:number('cpu',0,100),ram:number('ram',0,100),disk:number('disk',0,100),disk_free_gib:number('disk_free_gib',0,1e9),uptime:number('uptime',0,1e12),cores:number('cores',1,4096),memory_gib:number('memory_gib',0,1e6),hostname:String(input?.hostname||'').replace(/[^a-zA-Z0-9_.-]/g,'').slice(0,100),arch:String(input?.arch||'').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,30)};
}
export function sanitizeServices(input){
  if(!Array.isArray(input)||input.length>40)fail(400,'Danh sách dịch vụ không hợp lệ');
  return input.map(s=>({id:slug(s.id),name:String(s.name||'').slice(0,128),type:['docker','systemd'].includes(s.type)?s.type:'unknown',state:String(s.state||'unknown').slice(0,40),restart_allowed:s.restart_allowed===true,logs_allowed:s.logs_allowed===true}));
}
export function resourceCapacity(metrics){
  const m=metrics||{},finite=n=>typeof n==='number'&&Number.isFinite(n),pct=n=>finite(n)&&n>=0&&n<=100;
  const ram=finite(m.memory_gib)&&m.memory_gib>0&&pct(m.ram)?{used:m.memory_gib*m.ram/100,total:m.memory_gib,free:m.memory_gib*(1-m.ram/100),approximate:true}:null;
  // Legacy agents report rounded percentage + free space, not disk total. Never invent a total at 100%.
  const disk=pct(m.disk)&&m.disk<100&&finite(m.disk_free_gib)&&m.disk_free_gib>0?{used:m.disk_free_gib*m.disk/(100-m.disk),total:m.disk_free_gib/(1-m.disk/100),free:m.disk_free_gib,approximate:true}:null;
  return {ram,disk};
}
export function terminalUrl(env,nodeId){
  try{const raw=JSON.parse(env.SSH_TERMINALS||'{}')[nodeId];if(typeof raw!=='string')return null;const url=new URL(raw),domain=new URL(env.APP_ORIGIN||ORIGIN).hostname.replace(/^vps\./,'');if(url.protocol!=='https:'||!url.hostname.endsWith('.'+domain)||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash)return null;return url.href;}catch{return null;}
}
async function listNodes(env){const data=await env.DB.prepare('SELECT id,name,provider,host,last_seen,metrics,services,version,token_hash IS NOT NULL AS enrolled FROM nodes ORDER BY provider,id').all();return data.results.map(n=>{const metrics=n.metrics?JSON.parse(n.metrics):null;return {...n,metrics,capacity:resourceCapacity(metrics),terminal_url:terminalUrl(env,n.id),services:JSON.parse(n.services),status:!n.last_seen?'pending':now()-n.last_seen>120?'offline':'online',age_seconds:n.last_seen?now()-n.last_seen:null};});}
export async function createJob(env,actor,nodeId,action,service,chat=null){
  slug(nodeId);slug(service);if(!['restart','logs'].includes(action))fail(400,'Thao tác không được phép');
  const node=await env.DB.prepare('SELECT * FROM nodes WHERE id=? AND enabled=1').bind(nodeId).first();
  if(!node||!node.last_seen||now()-node.last_seen>90)fail(409,'VPS chưa kết nối hoặc dữ liệu đã cũ; chưa gửi lệnh');
  const local=JSON.parse(node.services).find(s=>s.id===service);
  if(!local||!local[action==='restart'?'restart_allowed':'logs_allowed'])fail(403,'Dịch vụ chưa được cấp quyền tại VPS');
  await env.DB.prepare("UPDATE jobs SET state='expired' WHERE node_id=? AND expires<=? AND state IN ('prepared','queued')").bind(nodeId,now()).run();
  const existing=await env.DB.prepare("SELECT id FROM jobs WHERE node_id=? AND state IN ('prepared','queued','claimed')").bind(nodeId).first();
  if(existing)fail(409,'VPS đang có yêu cầu chờ; xem lịch sử trước khi gửi thêm');
  const id=crypto.randomUUID(),state=action==='restart'?'prepared':'queued';
  try{await env.DB.prepare('INSERT INTO jobs(id,node_id,action,service,actor,state,created,expires,notify_chat) VALUES(?,?,?,?,?,?,?,?,?)').bind(id,nodeId,action,service,actor,state,now(),now()+120,chat?String(chat):null).run();}catch{fail(409,'VPS đang có yêu cầu chờ hoặc chưa ghi được yêu cầu');}
  await audit(env,actor,action==='restart'?'prepare_restart':'request_logs',nodeId,service);
  return {id,node_id:nodeId,action,service,state,expires:now()+120};
}
export async function confirmJob(env,actor,id){
  uuid(id);const row=await env.DB.prepare("UPDATE jobs SET state='queued' WHERE id=? AND actor=? AND state='prepared' AND expires>? RETURNING id,node_id,service,state").bind(id,actor,now()).first();
  if(!row)fail(409,'Yêu cầu đã dùng, hết hạn hoặc thuộc tài khoản khác');
  await audit(env,actor,'confirm_restart',row.node_id,row.service);return row;
}
export async function claimJob(env,nodeId){
  return env.DB.prepare("UPDATE jobs SET state='claimed',claimed=? WHERE id=(SELECT id FROM jobs WHERE node_id=? AND state='queued' AND expires>? ORDER BY created,id LIMIT 1) AND state='queued' RETURNING id,action,service,expires").bind(now(),nodeId,now()).first();
}
async function agentCycle(request,env,nodeId){
  slug(nodeId);if(!env.DB)fail(503,'Chưa kết nối cơ sở dữ liệu');
  const node=await env.DB.prepare('SELECT id,token_hash FROM nodes WHERE id=? AND enabled=1').bind(nodeId).first();
  const token=request.headers.get('Authorization')?.replace(/^Bearer /,'');
  if(!node?.token_hash||!token||token.length>200||!equal(await digest(token),node.token_hash))fail(401,'Agent chưa được xác thực');
  const data=await body(request);if(data.probe===true)return response({ok:true,probe:true,server_time:now()});
  const metrics=sanitizeMetrics(data.metrics),services=sanitizeServices(data.services||[]),stamp=now();
  const ack=[];
  if(!Array.isArray(data.results||[])||(data.results||[]).length>10)fail(400,'Kết quả không hợp lệ');
  for(const result of data.results||[]){
    uuid(result.id);const safe=JSON.stringify({ok:result.ok===true,message:String(result.message||'').slice(0,10000)});
    const job=await env.DB.prepare("UPDATE jobs SET state=?,finished=?,result=? WHERE id=? AND node_id=? AND state IN ('claimed','unknown') RETURNING id,action,service,notify_chat").bind(result.ok===true?'done':'failed',stamp,safe,result.id,nodeId).first();
    if(job){await audit(env,'agent:'+nodeId,'job_result',nodeId,job.service,result.ok===true?'done':'failed');await notify(env,'job:'+job.id,job.notify_chat,'Kết quả '+job.action+' · '+nodeId+' / '+job.service+'\n'+String(result.message||'').slice(0,3000));}
    const owned=await env.DB.prepare('SELECT id FROM jobs WHERE id=? AND node_id=? AND finished IS NOT NULL').bind(result.id,nodeId).first();if(owned)ack.push(result.id);
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE nodes SET last_seen=?,metrics=?,services=?,version=? WHERE id=?').bind(stamp,JSON.stringify(metrics),JSON.stringify(services),String(data.version||'').slice(0,30),nodeId),
    env.DB.prepare('INSERT OR IGNORE INTO samples(node_id,bucket,cpu,ram,disk) VALUES(?,?,?,?,?)').bind(nodeId,Math.floor(stamp/300)*300,metrics.cpu,metrics.ram,metrics.disk)
  ]);
  return response({ok:true,server_time:stamp,ack,job:await claimJob(env,nodeId),poll_seconds:30});
}

async function telegram(env,method,payload){
  if(!env.TELEGRAM_BOT_TOKEN)fail(503,'Chưa nhập token bot Telegram');
  const result=await fetch('https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const data=await result.json();if(!result.ok||!data.ok)fail(502,'Telegram chưa chấp nhận yêu cầu');return data.result;
}
const send=async(env,chat,text,extra={})=>telegram(env,'sendMessage',{chat_id:chat,text:String(text).slice(0,3800),...extra});
const webhookSecret=env=>digest('jason-vps-webhook-v2:'+env.TELEGRAM_BOT_TOKEN);
async function botUpdate(request,env){
  if(!env.TELEGRAM_BOT_TOKEN||!equal(request.headers.get('X-Telegram-Bot-Api-Secret-Token'),await webhookSecret(env)))fail(401,'Webhook chưa được xác thực');
  await init(env);const update=await body(request,20000);if(!Number.isSafeInteger(update.update_id))fail(400,'Update không hợp lệ');
  const cb=update.callback_query,msg=cb?.message||update.message,from=cb?.from||msg?.from;
  if(!msg||!from||msg.chat?.type!=='private')return response({ok:true});
  if(!Number.isSafeInteger(from.id)||!Number.isSafeInteger(msg.chat.id))return response({ok:true});
  const inserted=await env.DB.prepare('INSERT OR IGNORE INTO telegram_updates(id,created) VALUES(?,?) RETURNING id').bind(update.update_id,now()).first();if(!inserted)return response({ok:true});
  const words=String(msg.text||'').trim().split(/\s+/),command=words[0]?.split('@')[0];
  if(!cb&&command==='/whoami'){await send(env,msg.chat.id,'User ID: '+from.id+'\nChat ID: '+msg.chat.id);return response({ok:true});}
  if(!cb&&command==='/link'&&words.length===2){
    const pair=await env.DB.prepare('UPDATE pairings SET used=1 WHERE hash=? AND used=0 AND expires>? RETURNING actor').bind(await digest(words[1]),now()).first();
    if(pair){await env.DB.batch([env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('telegram_user',String(from.id)),env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('telegram_chat',String(msg.chat.id))]);await audit(env,pair.actor,'pair_telegram');await send(env,msg.chat.id,'Đã liên kết bot VPS với tài khoản quản trị. Dùng /help.');}
    else await send(env,msg.chat.id,'Mã liên kết không hợp lệ hoặc đã hết hạn.');return response({ok:true});
  }
  const user=await setting(env,'telegram_user'),chat=await setting(env,'telegram_chat');
  if(String(from.id)!==user||String(msg.chat.id)!==chat){if(!cb&&['/start','/help'].includes(command))await send(env,msg.chat.id,'Mở web VPS, đăng nhập và lấy mã liên kết Telegram. Dùng /link MA_LIEN_KET.');return response({ok:true});}
  const actor='telegram:'+user+':'+chat;
  if(now()-Number(msg.date||0)>180)return response({ok:true});
  try{
    if(cb){await telegram(env,'answerCallbackQuery',{callback_query_id:cb.id});if(String(cb.data||'').startsWith('confirm:')){const job=await confirmJob(env,actor,cb.data.slice(8));await send(env,chat,'Đã xác nhận '+job.node_id+' / '+job.service+'. Đang chờ agent nhận; chưa coi là hoàn tất.');}return response({ok:true});}
    if(['/start','/help'].includes(command))await send(env,chat,'/status all\n/status oracle\n/services hermes\n/logs hermes TEN_DICH_VU\n/restart hermes TEN_DICH_VU\n/web\n/whoami');
    else if(command==='/web')await send(env,chat,env.APP_ORIGIN||ORIGIN);
    else if(command==='/status'){
      const nodes=await listNodes(env),selected=words[1]&&words[1]!=='all'?nodes.filter(n=>n.id===words[1]):nodes;
      if(!selected.length)fail(404,'Không tìm thấy VPS');
      await send(env,chat,selected.map(n=>n.name+' · '+({pending:'Chưa kết nối',offline:'Mất kết nối',online:'Trực tuyến'}[n.status])+'\n'+(n.metrics?'CPU '+n.metrics.cpu+'% · RAM '+n.metrics.ram+'% · Disk '+n.metrics.disk+'%\nCập nhật '+n.age_seconds+' giây trước':'Chưa có dữ liệu')).join('\n\n'));
    }else if(command==='/services'&&words.length===2){const n=(await listNodes(env)).find(n=>n.id===words[1]);if(!n)fail(404,'Không tìm thấy VPS');await send(env,chat,n.name+'\n'+(n.services.map(s=>s.id+' · '+s.state+' · restart '+(s.restart_allowed?'đã cấp quyền':'tắt')).join('\n')||'Chưa khai báo dịch vụ'));}
    else if(['/logs','/restart'].includes(command)&&words.length===3){const job=await createJob(env,actor,words[1],command.slice(1),words[2],chat);if(job.state==='prepared')await send(env,chat,'Restart '+words[2]+' trên '+words[1]+' sẽ làm gián đoạn dịch vụ. Xác nhận trong 120 giây?',{reply_markup:{inline_keyboard:[[{text:'Xác nhận restart',callback_data:'confirm:'+job.id}]]}});else await send(env,chat,'Đã yêu cầu log, chờ agent trả kết quả.');}
    else await send(env,chat,'Dùng /help để xem các lệnh.');
  }catch(error){await send(env,chat,error instanceof AppError?error.message:'Chưa xử lý được yêu cầu; kiểm tra trên web.');}
  return response({ok:true});
}

async function operatorRoute(request,env,path,who){
  await init(env);
  if(request.method==='GET'){
    if(path==='/api/login')return Response.redirect((env.APP_ORIGIN||ORIGIN)+'/',302);
    if(path==='/api/me')return response({email:who.email,version:VERSION,telegram_configured:!!env.TELEGRAM_BOT_TOKEN,telegram_paired:!!await setting(env,'telegram_user')});
    if(path==='/api/nodes')return response({nodes:await listNodes(env),time:now()});
    if(path==='/api/jobs')return response({jobs:(await env.DB.prepare('SELECT id,node_id,action,service,actor,state,created,expires,claimed,finished,result FROM jobs ORDER BY created DESC LIMIT 60').all()).results});
    if(path==='/api/audit')return response({events:(await env.DB.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 60').all()).results});
    const history=path.match(/^\/api\/history\/([a-z0-9_-]+)$/);if(history)return response({samples:(await env.DB.prepare('SELECT bucket,cpu,ram,disk FROM samples WHERE node_id=? AND bucket>? ORDER BY bucket').bind(slug(history[1]),now()-86400).all()).results});
    fail(404,'Không tìm thấy');
  }
  if(request.method!=='POST')fail(405,'Phương thức không được phép');csrf(request,env);const data=await body(request,4000);
  const enroll=path.match(/^\/api\/nodes\/([a-z0-9_-]+)\/enroll$/);
  if(enroll){
    const id=slug(enroll[1]),token=random();
    const row=await env.DB.prepare('UPDATE nodes SET token_hash=? WHERE id=? AND token_hash IS NULL RETURNING id,name').bind(await digest(token),id).first();
    if(!row)fail(409,'VPS đã có khóa hoặc không tồn tại; cần thu hồi có chủ đích trước khi cấp lại');
    await audit(env,who.id,'enroll_node',id);return response({node:row,token,install_url:(env.APP_ORIGIN||ORIGIN)+'/agent/install.py',note:'Khóa chỉ hiển thị một lần. Chỉ nhập trực tiếp trên đúng VPS.'});
  }
  const revoke=path.match(/^\/api\/nodes\/([a-z0-9_-]+)\/revoke$/);
  if(revoke){const id=slug(revoke[1]);if(data.confirm!==id)fail(400,'Cần xác nhận đúng mã VPS');await env.DB.batch([env.DB.prepare("UPDATE nodes SET token_hash=NULL,last_seen=NULL,metrics=NULL,services='[]' WHERE id=?").bind(id),env.DB.prepare("UPDATE jobs SET state='expired' WHERE node_id=? AND state IN ('prepared','queued')").bind(id)]);await audit(env,who.id,'revoke_agent',id);return response({ok:true,note:'Khóa cũ bị thu hồi. Lệnh agent đã nhận trước đó có thể vẫn đang thực thi.'});}
  if(path==='/api/jobs')return response(await createJob(env,who.id,data.node_id,data.action,data.service));
  const confirmation=path.match(/^\/api\/jobs\/([a-f0-9-]+)\/confirm$/);if(confirmation)return response(await confirmJob(env,who.id,confirmation[1]));
  if(path==='/api/telegram/pair'){
    const code=random().slice(0,20);await env.DB.prepare('UPDATE pairings SET used=1 WHERE used=0').run();await env.DB.prepare('INSERT INTO pairings(hash,actor,expires) VALUES(?,?,?)').bind(await digest(code),who.id,now()+600).run();
    await audit(env,who.id,'prepare_telegram_pair');return response({command:'/link '+code,expires_seconds:600});
  }
  if(path==='/api/telegram/setup'){
    const bot=await telegram(env,'getMe',{}),old=await telegram(env,'getWebhookInfo',{}),target=(env.APP_ORIGIN||ORIGIN)+'/telegram/webhook';
    if(old.url&&old.url!==target)fail(409,'Bot này có webhook ở hệ thống khác. Dùng token bot quản trị mới; hệ thống không ghi đè.');
    await telegram(env,'setWebhook',{url:target,secret_token:await webhookSecret(env),allowed_updates:['message','callback_query']});await audit(env,who.id,'configure_telegram');
    return response({username:bot.username,url:'https://t.me/'+bot.username});
  }
  fail(404,'Không tìm thấy');
}

// Persist the hourly cleanup claim in D1 so cold starts and overlapping cron runs
// cannot turn retention back into a full cleanup every minute. Retention windows
// stay unchanged; a failed transaction releases its claim for the next cron tick.
export async function cleanupHistory(env,stamp=now()){
  const claim=await env.DB.prepare("INSERT INTO settings(key,value) VALUES('last_history_cleanup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<=? RETURNING key").bind(String(stamp),stamp-3600).first();
  if(!claim)return false;
  try{
    await env.DB.batch([
      env.DB.prepare('DELETE FROM samples WHERE bucket<?').bind(stamp-7*86400),
      env.DB.prepare('DELETE FROM telegram_updates WHERE created<?').bind(stamp-7*86400),
      env.DB.prepare('DELETE FROM pairings WHERE expires<?').bind(stamp-86400),
      env.DB.prepare('DELETE FROM audit WHERE at<?').bind(stamp-30*86400),
      env.DB.prepare('DELETE FROM jobs WHERE created<?').bind(stamp-30*86400),
      env.DB.prepare('DELETE FROM notifications WHERE created<? AND sent IS NOT NULL').bind(stamp-7*86400)
    ]);
    return true;
  }catch(error){
    await env.DB.prepare("DELETE FROM settings WHERE key='last_history_cleanup' AND value=?").bind(String(stamp)).run();
    throw error;
  }
}

export async function maintenance(env){
  await init(env);const stamp=now(),chat=await setting(env,'telegram_chat'),nodes=await listNodes(env);
  for(const node of nodes){
    if(!node.last_seen)continue;
    const conditions=[['offline',node.status==='offline',0],['cpu',node.status==='online'&&node.metrics?.cpu>85,300],['ram',node.status==='online'&&node.metrics?.ram>85,300],['disk',node.status==='online'&&node.metrics?.disk>80,0]];
    for(const[kind,bad,delay]of conditions){
      let row=await env.DB.prepare('SELECT * FROM alerts WHERE node_id=? AND kind=?').bind(node.id,kind).first();
      if(kind!=='offline'&&(node.status==='offline'||typeof node.metrics?.[kind]!=='number')){if(row&&!row.active)await env.DB.prepare('DELETE FROM alerts WHERE node_id=? AND kind=?').bind(node.id,kind).run();continue;}
      if(bad){if(!row){await env.DB.prepare('INSERT INTO alerts(node_id,kind,since) VALUES(?,?,?)').bind(node.id,kind,stamp).run();row={since:stamp,active:0};}
        if(!row.active&&stamp-row.since>=delay){await env.DB.prepare('UPDATE alerts SET active=1 WHERE node_id=? AND kind=?').bind(node.id,kind).run();await notify(env,'alert:'+node.id+':'+kind+':'+row.since,chat,'CẢNH BÁO · '+node.name+'\n'+({offline:'Agent mất kết nối hơn 2 phút.',cpu:'CPU trên 85% kéo dài ít nhất 5 phút.',ram:'RAM trên 85% kéo dài ít nhất 5 phút.',disk:'Ổ đĩa sử dụng trên 80%.'}[kind])+'\n'+(env.APP_ORIGIN||ORIGIN));}
      }else if(row){await env.DB.prepare('DELETE FROM alerts WHERE node_id=? AND kind=?').bind(node.id,kind).run();if(row.active)await notify(env,'recovery:'+node.id+':'+kind+':'+row.since,chat,'PHỤC HỒI · '+node.name+'\n'+kind+' đã trở lại ngưỡng bình thường.');}
    }
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE jobs SET state='expired' WHERE expires<? AND state IN ('prepared','queued')").bind(stamp),
    env.DB.prepare("UPDATE jobs SET state='unknown',finished=?,result=? WHERE state='claimed' AND claimed<?").bind(stamp,JSON.stringify({ok:false,message:'Agent chưa xác nhận kết quả. Không tự chạy lại; kiểm tra trực tiếp.'}),stamp-300)
  ]);
  await cleanupHistory(env,stamp);
  if(env.TELEGRAM_BOT_TOKEN){const outbox=(await env.DB.prepare('SELECT id,chat,text FROM notifications WHERE sent IS NULL ORDER BY created LIMIT 10').all()).results;for(const item of outbox){try{await send(env,item.chat,item.text);await env.DB.prepare('UPDATE notifications SET sent=? WHERE id=? AND sent IS NULL').bind(now(),item.id).run();}catch{break;}}}
}

export async function handler(request,env){
  const url=new URL(request.url),path=url.pathname;
  try{
    if(path==='/health'&&request.method==='GET')return response({ok:true,service:'huyhanh-vps',version:VERSION,database_bound:!!env.DB,access_configured:!!env.ACCESS_TEAM_DOMAIN&&!!env.ACCESS_AUD,telegram_configured:!!env.TELEGRAM_BOT_TOKEN});
    if(path==='/telegram/webhook'&&request.method==='POST')return await botUpdate(request,env);
    const agent=path.match(/^\/agent\/([a-z0-9_-]+)\/cycle$/);if(agent&&request.method==='POST')return await agentCycle(request,env,agent[1]);
    if(path==='/agent/agent.py'&&request.method==='GET')return textResponse(AGENT_SOURCE);
    if(path==='/agent/install.py'&&request.method==='GET')return textResponse(INSTALLER);
    if(path==='/ssh/install.py'&&request.method==='GET')return textResponse(SSH_INSTALLER);
    if(path.startsWith('/api/'))return await operatorRoute(request,env,path,await operator(request,env));
    if(path==='/'&&request.method==='GET')return new Response(HTML,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}});
    if(path==='/favicon.ico')return new Response(null,{status:204});
    return response({error:'Không tìm thấy'},404);
  }catch(error){return response({error:error instanceof AppError?error.message:'Chưa xử lý được yêu cầu. Kiểm tra cấu hình dịch vụ.'},error instanceof AppError?error.status:500);}
}
export default {fetch:handler,scheduled(event,env,ctx){ctx.waitUntil(maintenance(env));}};
