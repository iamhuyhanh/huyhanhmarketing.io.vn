// Keep the database resource identifier in private Cloudflare Build variables.
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
const id=process.env.D1_DATABASE_ID;
if(!id||!(/^[a-f0-9-]{36}$/i).test(id))throw Error('Set private Build variable D1_DATABASE_ID before deployment');
const config=JSON.parse(await readFile('wrangler.jsonc','utf8'));
delete config.$schema;
config.main=resolve('dist/worker.mjs');
config.d1_databases=[{binding:'DB',database_name:'huyhanh-vps-db',database_id:id}];
await writeFile('dist/wrangler.runtime.json',JSON.stringify(config,null,2));
// Public CI logs must not print Dashboard variable values in Wrangler's config diff.
const result=spawnSync('npx',['--yes','wrangler@4.173.1','deploy','--config','dist/wrangler.runtime.json'],{stdio:'inherit',env:{...process.env,WRANGLER_LOG:'error',WRANGLER_SEND_METRICS:'false'}});
if(result.error)throw result.error;
if(result.status===0)console.log('Deployed huyhanh-vps successfully; private Dashboard variables preserved.');
process.exit(result.status??1);
