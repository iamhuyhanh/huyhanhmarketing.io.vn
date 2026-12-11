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
const result=spawnSync('npx',['--yes','wrangler','deploy','--config','dist/wrangler.runtime.json'],{stdio:'inherit',env:process.env});
if(result.error)throw result.error;
process.exit(result.status??1);
