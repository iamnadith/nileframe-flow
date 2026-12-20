import { readFile, readdir } from 'node:fs/promises';
import { connect } from '../src/server/database';
import nextEnv from '@next/env';

nextEnv.loadEnvConfig(process.cwd(), process.argv.includes('--dev'));

const url=process.env.DATABASE_URL;
if(!url)throw new Error('Set DATABASE_URL to a dedicated PostgreSQL database for Flow.');
const sql=connect(url);
const dir=new URL('../migrations/',import.meta.url);
try{
  await sql.begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(217500354)`;
    await tx`CREATE TABLE IF NOT EXISTS flow_migrations(name text PRIMARY KEY, applied_at timestamptz DEFAULT now())`;
    for(const name of (await readdir(dir)).filter(n=>n.endsWith('.sql')).sort()){
      if((await tx`SELECT 1 FROM flow_migrations WHERE name=${name}`).length)continue;
      await tx.unsafe(await readFile(new URL(name,dir),'utf8')).simple();
      await tx`INSERT INTO flow_migrations(name) VALUES(${name})`;
    }
  });
  console.log('Flow PostgreSQL schema is current.');
}finally{await sql.end();}
