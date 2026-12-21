import { readFile, readdir } from 'node:fs/promises';
import { connect } from '../src/server/database';
import { migrate } from './migration-runner';
import nextEnv from '@next/env';

nextEnv.loadEnvConfig(process.cwd(), process.argv.includes('--dev'));

const url=process.env.DATABASE_URL;
if(!url)throw new Error('Set DATABASE_URL to a dedicated PostgreSQL database for Flow.');
const sql=connect(url);
const dir=new URL('../migrations/',import.meta.url);
try{
  const names=(await readdir(dir)).filter(name=>name.endsWith('.sql')).sort();
  const migrations=await Promise.all(names.map(async name=>({name,sql:await readFile(new URL(name,dir),'utf8')})));
  console.log('Checking Flow migrations with a 60s statement limit and a 5s lock limit.');
  await migrate(sql,migrations,{log:console.log});
}catch(error){
  // Database errors can contain query parameters. Emit only our safe phase summary.
  console.error(error instanceof Error&&error.name==='MigrationError'?error.message:'Flow could not start migrations. Check build-time DATABASE_URL, database connectivity and migration files.');
  process.exitCode=1;
}finally{await sql.end();}
