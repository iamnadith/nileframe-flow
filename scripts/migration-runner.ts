import type { connect } from '../src/server/database';

type Client=ReturnType<typeof connect>;
type ReservedClient=Awaited<ReturnType<Client['reserve']>>;
export type Migration={name:string;sql:string};
type Options={
  statementTimeoutMs?:number;
  lockTimeoutMs?:number;
  retryWindowMs?:number;
  retryDelayMs?:number;
  log?:(message:string)=>void;
};

class MigrationBusy extends Error {}
export class MigrationError extends Error {
  constructor(readonly phase:string,readonly code:string|undefined){
    const detail=code==='57014'?'A database statement exceeded the migration time limit.':
      code==='55P03'||code==='migration_busy'?'Another build or database transaction kept the migration locked.':
      code==='42501'?'The build database role needs permission to create and update the Flow tables.':
      'The database operation failed.';
    super('Flow migration failed during '+phase+(code?' ['+code+']':'')+'. '+detail+
      ' Uncommitted migration changes were rolled back.');
    this.name='MigrationError';
  }
}

async function transaction<T>(sql:Client,run:(tx:ReservedClient)=>Promise<T>){
  // A server-canceled query rejects before its ReadyForQuery frame arrives.
  // Reserving waits for an idle socket, avoiding postgres.js beginning a
  // transaction while that socket is still recovering from the earlier error.
  // With fetch_types disabled, this driver also needs a completed first query
  // before reserving a newly opened socket. Simple protocol includes the idle
  // boundary in the await, covering both a cold connection and error recovery.
  await sql.unsafe('SELECT 1').simple();
  const tx=await sql.reserve();
  try{
    await tx.unsafe('BEGIN').simple();
    const result=await run(tx);
    // Simple-protocol transaction boundaries resolve after ReadyForQuery, so a
    // released connection has finished committing or rolling back completely.
    await tx.unsafe('COMMIT').simple();
    return result;
  }catch(error){
    try{await tx.unsafe('ROLLBACK').simple();}catch{}
    throw error;
  }finally{tx.release();}
}

export async function migrate(sql:Client,migrations:Migration[],options:Options={}){
  const statementTimeoutMs=options.statementTimeoutMs??60000;
  const lockTimeoutMs=options.lockTimeoutMs??5000;
  const retryWindowMs=options.retryWindowMs??120000;
  const retryDelayMs=options.retryDelayMs??1000;
  const log=options.log??(()=>{});
  for(const value of [statementTimeoutMs,lockTimeoutMs,retryWindowMs,retryDelayMs]){
    if(!Number.isSafeInteger(value)||value<1)throw new Error('Invalid migration timeout.');
  }
  if(lockTimeoutMs>=statementTimeoutMs)throw new Error('Migration lock timeout must be shorter than statement timeout.');
  const deadline=Date.now()+retryWindowMs;
  let attempt=0;
  for(;;){
    let phase='starting the migration transaction';
    try{
      const applied=await transaction(sql,async tx=>{
        phase='configuring transaction timeouts';
        // Transaction-local settings stay with this transaction on Supavisor.
        // They cannot change the role defaults or leak to pooled app requests.
        await tx`SELECT set_config('statement_timeout', ${statementTimeoutMs+'ms'}, true),
          set_config('lock_timeout', ${lockTimeoutMs+'ms'}, true)`;
        phase='acquiring the migration lock';
        const [lock]=await tx`SELECT pg_try_advisory_xact_lock(217500354) AS acquired`;
        if(!lock.acquired)throw new MigrationBusy();
        phase='initializing the migration ledger';
        await tx`CREATE TABLE IF NOT EXISTS flow_migrations(name text PRIMARY KEY, applied_at timestamptz DEFAULT now())`;
        phase='reading the migration ledger';
        const recorded=await tx<{name:string}[]>`SELECT name FROM flow_migrations`;
        const known=new Set(recorded.map(row=>row.name));
        const changed:string[]=[];
        for(const migration of migrations){
          if(known.has(migration.name))continue;
          phase=migration.name;
          log('Applying Flow migration '+migration.name+'.');
          await tx.unsafe(migration.sql).simple();
          phase='recording '+migration.name;
          await tx`INSERT INTO flow_migrations(name) VALUES(${migration.name})`;
          changed.push(migration.name);
          known.add(migration.name);
        }
        phase='committing the migration transaction';
        return changed;
      });
      log('Flow PostgreSQL schema is current. Committed '+applied.length+' migration(s).');
      return applied;
    }catch(error){
      const rawCode=error&&typeof error==='object'&&'code' in error?String(error.code):undefined;
      const code=error instanceof MigrationBusy?'migration_busy':rawCode;
      const retryable=code&&['migration_busy','55P03','40P01','40001','57014'].includes(code);
      if(!retryable||Date.now()+retryDelayMs>=deadline)throw new MigrationError(phase,code);
      attempt++;
      log('Flow migration retry '+attempt+' after '+phase+' ['+code+']. Waiting for the database.');
      // The transaction rolled back and released its socket before this wait.
      await new Promise(resolve=>setTimeout(resolve,retryDelayMs));
    }
  }
}
