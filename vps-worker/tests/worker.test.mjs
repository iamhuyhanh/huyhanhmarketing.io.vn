import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker,{handler,operator,digest,createJob,confirmJob,claimJob,sanitizeMetrics,sanitizeServices,maintenance,cleanupHistory,csrf,resourceCapacity,terminalUrl} from '../dist/worker.mjs';

class Statement{
  constructor(db,sql,values=[]){this.db=db;this.sql=sql;this.values=values;}
  bind(...values){return new Statement(this.db,this.sql,values);}
  async first(){return this.db.prepare(this.sql).get(...this.values)||null;}
  async all(){return {results:this.db.prepare(this.sql).all(...this.values)};}
  async run(){const result=this.db.prepare(this.sql).run(...this.values);return {success:true,meta:{changes:Number(result.changes)}};}
}
class D1{
  constructor(){this.db=new DatabaseSync(':memory:');this.db.exec(readFileSync('schema.sql','utf8'));}
  prepare(sql){return new Statement(this.db,sql);}
  async exec(sql){this.db.exec(sql);}
  async batch(statements){this.db.exec('BEGIN');try{const result=[];for(const statement of statements)result.push(await statement.run());this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
}
function env(){const DB=new D1();for(const id of ['oracle','n8n','hermes','openclaw'])DB.db.prepare('INSERT INTO nodes(id,name,provider,host) VALUES(?,?,?,?)').run(id,id,'test','127.0.0.1');return {DB,APP_ORIGIN:'https://vps.huyhanhmarketing.io.vn',OWNER_EMAIL:'owner@example.com',ACCESS_TEAM_DOMAIN:'vps-test.cloudflareaccess.com',ACCESS_AUD:'test-audience'};}
const stamp=()=>Math.floor(Date.now()/1000);
function online(e,id='hermes',permissions={restart_allowed:true,logs_allowed:true}){e.DB.db.prepare('UPDATE nodes SET last_seen=?,services=? WHERE id=?').run(stamp(),JSON.stringify([{id:'hermes',name:'hermes.service',type:'systemd',state:'active',...permissions}]),id);}
const req=(path,body,headers={})=>new Request('https://vps.huyhanhmarketing.io.vn'+path,body===undefined?{headers}:{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://vps.huyhanhmarketing.io.vn',...headers},body:JSON.stringify(body)});

test('public shell and health expose no node inventory',async()=>{const e=env();const res=await handler(req('/'),e);assert.equal(res.status,200);const html=await res.text();assert(!html.includes('Jason Hermes'));const health=await(await handler(req('/health'),e)).json();assert.equal(health.ok,true);assert(!JSON.stringify(health).includes('token_hash'));});
test('operator API fails closed before Access configuration',async()=>{assert.equal((await handler(req('/api/nodes'),{DB:new D1()})).status,503);});
test('forged email header and missing JWT cannot authorize',async()=>{const e=env();const res=await handler(req('/api/nodes',undefined,{'Cf-Access-Authenticated-User-Email':'owner@example.com'}),e);assert.equal(res.status,401);});
test('JWT validates signature issuer audience owner and expiry',async()=>{
  const e=env(),pair=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',hash:'SHA-256',modulusLength:2048,publicExponent:new Uint8Array([1,0,1])},true,['sign','verify']);
  const jwk=await crypto.subtle.exportKey('jwk',pair.publicKey);jwk.kid='test-key';
  const saved=globalThis.fetch;globalThis.fetch=async url=>{assert.equal(url,'https://vps-test.cloudflareaccess.com/cdn-cgi/access/certs');return Response.json({keys:[jwk]});};
  const encode=obj=>Buffer.from(JSON.stringify(obj)).toString('base64url');
  async function token(changes={},key=pair.privateKey){const value=encode({alg:'RS256',kid:'test-key'})+'.'+encode({iss:'https://vps-test.cloudflareaccess.com',aud:['test-audience'],email:'owner@example.com',sub:'owner',iat:stamp(),exp:stamp()+300,...changes});return value+'.'+Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,new TextEncoder().encode(value))).toString('base64url');}
  try{const valid=await token();assert.equal((await operator(req('/api/me',undefined,{'Cf-Access-Jwt-Assertion':valid}),e)).email,'owner@example.com');for(const changes of[{aud:['other']},{email:'attacker@example.com'},{exp:stamp()-1},{iss:'https://evil.invalid'}])await assert.rejects(operator(req('/api/me',undefined,{'Cf-Access-Jwt-Assertion':await token(changes)}),e));const tampered=valid.slice(0,-8)+'AAAAAAAA';await assert.rejects(operator(req('/api/me',undefined,{'Cf-Access-Jwt-Assertion':tampered}),e));}finally{globalThis.fetch=saved;}
});
test('CSRF requires exact origin and JSON',()=>{assert.throws(()=>csrf(req('/api/jobs',{}, {Origin:'https://evil.invalid'}),env()));assert.throws(()=>csrf(new Request('https://vps.huyhanhmarketing.io.vn/api/jobs',{method:'POST',headers:{Origin:'https://vps.huyhanhmarketing.io.vn','Content-Type':'text/plain'},body:'{}'}),env()));});
test('metrics never retain arbitrary host payload or invalid numbers',()=>{const m=sanitizeMetrics({cpu:Infinity,ram:-1,disk:101,token:'secret',hostname:'host<script>'});assert.equal(m.cpu,null);assert.equal(m.ram,null);assert.equal(m.disk,null);assert(!('token'in m));assert.equal(m.hostname,'hostscript');});
test('capacity conversion preserves usage/free totals and marks rounded legacy data as approximate',()=>{const c=resourceCapacity({memory_gib:24,ram:25,disk:60,disk_free_gib:80});assert.deepEqual(c.ram,{used:6,total:24,free:18,approximate:true});assert.equal(c.disk.used,120);assert.equal(c.disk.total,200);assert.equal(c.disk.free,80);assert.equal(c.disk.approximate,true);});
test('missing or full disk never fabricates a capacity or divides by zero',()=>{for(const m of [null,{}, {disk:100,disk_free_gib:0},{disk:99.9,disk_free_gib:0},{disk:NaN,disk_free_gib:4},{disk:50,disk_free_gib:Infinity}])assert.equal(resourceCapacity(m).disk,null);assert.equal(resourceCapacity({memory_gib:24,ram:0}).ram.used,0);assert.equal(resourceCapacity({memory_gib:24,ram:100}).ram.free,0);assert.equal(resourceCapacity({memory_gib:24,ram:-1}).ram,null);});
test('terminal links stay disabled until explicitly configured on a dedicated owned HTTPS hostname',()=>{const e=env();assert.equal(terminalUrl(e,'oracle'),null);for(const url of ['javascript:alert(1)','https://evil.invalid/','https://ssh.example.com/','https://ssh.huyhanhmarketing.io.vn.evil.invalid/','https://user:pass@ssh.huyhanhmarketing.io.vn/','https://ssh.huyhanhmarketing.io.vn:8443/','https://ssh.huyhanhmarketing.io.vn/path','https://ssh.huyhanhmarketing.io.vn/?token=secret','http://ssh.huyhanhmarketing.io.vn/'])assert.equal(terminalUrl({...e,SSH_TERMINALS:JSON.stringify({oracle:url})},'oracle'),null);assert.equal(terminalUrl({...e,SSH_TERMINALS:JSON.stringify({oracle:'https://ssh-oracle.huyhanhmarketing.io.vn'})},'oracle'),'https://ssh-oracle.huyhanhmarketing.io.vn/');});
test('service list rejects path traversal and truthy string permissions',()=>{assert.throws(()=>sanitizeServices([{id:'../../etc/passwd'}]));const [s]=sanitizeServices([{id:'hermes',restart_allowed:'true'}]);assert.equal(s.restart_allowed,false);});
test('restart disabled locally cannot prepare and offline node cannot receive jobs',async()=>{const e=env();online(e,'hermes',{restart_allowed:false});await assert.rejects(createJob(e,'owner','hermes','restart','hermes'),/cấp quyền/);await assert.rejects(createJob(e,'owner','n8n','restart','hermes'),/chưa kết nối/);});
test('restart preparation does not queue a command',async()=>{const e=env();online(e);const job=await createJob(e,'owner','hermes','restart','hermes');assert.equal(job.state,'prepared');assert.equal(await claimJob(e,'hermes'),null);});
test('confirmation is identity bound and one time',async()=>{const e=env();online(e);const job=await createJob(e,'owner','hermes','restart','hermes');await assert.rejects(confirmJob(e,'intruder',job.id));await confirmJob(e,'owner',job.id);await assert.rejects(confirmJob(e,'owner',job.id));});
test('expired confirmation cannot become queued',async()=>{const e=env();online(e);const job=await createJob(e,'owner','hermes','restart','hermes');e.DB.db.prepare('UPDATE jobs SET expires=? WHERE id=?').run(stamp()-1,job.id);await assert.rejects(confirmJob(e,'owner',job.id));});
test('atomic claim never returns command twice',async()=>{const e=env();online(e);const job=await createJob(e,'owner','hermes','restart','hermes');await confirmJob(e,'owner',job.id);const [a,b]=await Promise.all([claimJob(e,'hermes'),claimJob(e,'hermes')]);assert.equal([a,b].filter(Boolean).length,1);});
test('one active job per node is enforced in the database',async()=>{const e=env();online(e);await createJob(e,'owner','hermes','restart','hermes');await assert.rejects(createJob(e,'owner','hermes','logs','hermes'));assert.throws(()=>e.DB.db.prepare('INSERT INTO jobs(id,node_id,action,service,actor,state,created,expires) VALUES(?,?,?,?,?,?,?,?)').run(crypto.randomUUID(),'hermes','logs','hermes','owner','queued',stamp(),stamp()+120));});
test('wrong agent token cannot change metrics or claim jobs',async()=>{const e=env();e.DB.db.prepare('UPDATE nodes SET token_hash=? WHERE id=?').run(await digest('correct'),'hermes');const result=await handler(req('/agent/hermes/cycle',{metrics:{cpu:42},services:[]},{Authorization:'Bearer incorrect'}),e);assert.equal(result.status,401);assert.equal(e.DB.db.prepare('SELECT last_seen FROM nodes WHERE id=?').get('hermes').last_seen,null);});
test('agent probe validates key without publishing fake live metrics or consuming work',async()=>{const e=env();e.DB.db.prepare('UPDATE nodes SET token_hash=? WHERE id=?').run(await digest('correct'),'hermes');const result=await handler(req('/agent/hermes/cycle',{probe:true},{Authorization:'Bearer correct'}),e);assert.equal(result.status,200);assert.equal(e.DB.db.prepare('SELECT last_seen FROM nodes WHERE id=?').get('hermes').last_seen,null);});
test('agent cannot acknowledge results for another node',async()=>{const e=env();online(e);const job=await createJob(e,'owner','hermes','logs','hermes');await claimJob(e,'hermes');e.DB.db.prepare('UPDATE nodes SET token_hash=? WHERE id=?').run(await digest('correct'),'n8n');const result=await(await handler(req('/agent/n8n/cycle',{metrics:{cpu:10},services:[],results:[{id:job.id,ok:true,message:'forged'}]},{Authorization:'Bearer correct'}),e)).json();assert.deepEqual(result.ack,[]);assert.equal(e.DB.db.prepare('SELECT state FROM jobs WHERE id=?').get(job.id).state,'claimed');});
test('Telegram requires secret header before any database changes',async()=>{const e=env();e.TELEGRAM_BOT_TOKEN='123:example';assert.equal((await handler(req('/telegram/webhook',{update_id:1}),e)).status,401);assert.equal(e.DB.db.prepare('SELECT count(*) AS n FROM telegram_updates').get().n,0);});
test('maintenance expires stale queue and preserves ambiguous executed command',async()=>{const e=env();online(e);const job=await createJob(e,'owner','hermes','logs','hermes');e.DB.db.prepare('UPDATE jobs SET expires=? WHERE id=?').run(stamp()-1,job.id);await maintenance(e);assert.equal(e.DB.db.prepare('SELECT state FROM jobs WHERE id=?').get(job.id).state,'expired');const next=await createJob(e,'owner','hermes','logs','hermes');await claimJob(e,'hermes');e.DB.db.prepare('UPDATE jobs SET claimed=? WHERE id=?').run(stamp()-400,next.id);await maintenance(e);assert.equal(e.DB.db.prepare('SELECT state FROM jobs WHERE id=?').get(next.id).state,'unknown');assert.equal(await claimJob(e,'hermes'),null);});
test('disconnect does not falsely emit metric recovery',async()=>{const e=env();e.DB.db.prepare('UPDATE nodes SET last_seen=? WHERE id=?').run(stamp()-400,'hermes');e.DB.db.prepare('INSERT INTO alerts(node_id,kind,since,active) VALUES(?,?,?,?)').run('hermes','cpu',stamp()-1000,1);await maintenance(e);assert.equal(e.DB.db.prepare('SELECT active FROM alerts WHERE node_id=? AND kind=?').get('hermes','cpu').active,1);});

test('retention keeps seven-day samples, thirty-day audit and unsent notifications',async()=>{
  const e=env(),at=stamp(),week=7*86400,month=30*86400;
  for(const bucket of [at-week-1,at-week,at])e.DB.db.prepare('INSERT INTO samples(node_id,bucket) VALUES(?,?)').run('oracle',bucket);
  for(const created of [at-week-1,at-week])e.DB.db.prepare('INSERT INTO telegram_updates(id,created) VALUES(?,?)').run(created,created);
  for(const time of [at-month-1,at-month])e.DB.db.prepare('INSERT INTO audit(at,actor,action) VALUES(?,?,?)').run(time,'test','test');
  for(const [id,created,sent] of [['old-sent',at-week-1,at],['boundary',at-week,at],['unsent',at-month,null]])e.DB.db.prepare('INSERT INTO notifications(id,chat,text,created,sent) VALUES(?,?,?,?,?)').run(id,'test','test',created,sent);
  assert.equal(await cleanupHistory(e,at),true);
  assert.deepEqual(e.DB.db.prepare('SELECT bucket FROM samples ORDER BY bucket').all().map(r=>r.bucket),[at-week,at]);
  assert.equal(e.DB.db.prepare('SELECT count(*) AS n FROM telegram_updates').get().n,1);
  assert.equal(e.DB.db.prepare('SELECT at FROM audit').get().at,at-month);
  assert.deepEqual(e.DB.db.prepare('SELECT id FROM notifications ORDER BY id').all().map(r=>r.id),['boundary','unsent']);
});
test('hourly retention survives cold-start equivalents and overlapping invocations',async()=>{
  const e=env(),at=stamp();let batches=0;const batch=e.DB.batch.bind(e.DB);e.DB.batch=async sql=>{batches++;return batch(sql)};
  const results=await Promise.all([cleanupHistory(e,at),cleanupHistory({...e},at)]);
  assert.equal(results.filter(Boolean).length,1);assert.equal(batches,1);
  assert.equal(await cleanupHistory(e,at+3599),false);assert.equal(batches,1);
  assert.equal(await cleanupHistory(e,at+3600),true);assert.equal(batches,2);
});
test('failed cleanup releases its hourly claim and can retry on the next minute',async()=>{
  const e=env(),at=stamp(),batch=e.DB.batch.bind(e.DB);e.DB.batch=async()=>{throw Error('temporary database failure')};
  await assert.rejects(cleanupHistory(e,at),/temporary database failure/);
  assert.equal(e.DB.db.prepare("SELECT value FROM settings WHERE key='last_history_cleanup'").get(),undefined);
  e.DB.batch=batch;assert.equal(await cleanupHistory(e,at+60),true);
});
test('retention and outbox queries use time indexes instead of full-table scans',()=>{
  const e=env();for(const [sql,index] of [
    ['DELETE FROM samples WHERE bucket<?','samples_retention'],
    ['DELETE FROM telegram_updates WHERE created<?','telegram_updates_retention'],
    ['DELETE FROM pairings WHERE expires<?','pairings_retention'],
    ['DELETE FROM audit WHERE at<?','audit_retention'],
    ['DELETE FROM jobs WHERE created<?','jobs_retention'],
    ['DELETE FROM notifications WHERE created<? AND sent IS NOT NULL','notifications_retention'],
    ['SELECT id,chat,text FROM notifications WHERE sent IS NULL ORDER BY created LIMIT ?','notifications_outbox']
  ])assert(e.DB.db.prepare('EXPLAIN QUERY PLAN '+sql).all(1).some(row=>row.detail.includes(index)),sql);
});
