import postgres from 'postgres';
import {Pool,types,type PoolClient} from 'pg';
import { databaseTLS } from './database-tls';

export function connect(url:string, max=1) {
  const address=new URL(url),host=address.hostname,searchPath=address.searchParams.get('search_path');
  if(searchPath&&!/^[a-zA-Z0-9_,]+$/.test(searchPath))throw new Error('Invalid database search path');
  // Serialize commands per socket behind a transaction-pooling proxy.
  const config={
    max, max_pipeline:1, idle_timeout:20, max_lifetime:300, prepare:false, fetch_types:false, connect_timeout:10,
    ...(searchPath?{connection:{options:'-c search_path='+searchPath}}:{}),
    ssl:databaseTLS(host),
    types:{integer64:{to:20,from:[20,1700],serialize:String,parse:(value:string)=>{
      const number=Number(value);
      if(!Number.isSafeInteger(number))throw new RangeError('Integer outside safe range');
      return number;
    }}}
  };
  return postgres(url,config);
}

type Client=PoolClient;
type Value=string|number|boolean|null;
type Result<T>={results:T[];meta:{changes:number}};
type Execute=<T>(query:string,values:Value[],transaction?:Client)=>Promise<Result<T>>;
export class DatabaseTimeoutError extends Error {
  readonly code='FLOW_DATABASE_TIMEOUT';
  constructor(){super('The database request timed out. Retry shortly.');this.name='DatabaseTimeoutError';}
}
export class DatabaseConnectionError extends Error {
  readonly code='FLOW_DATABASE_CONNECTION';
  constructor(readonly databaseCode?:string){super('The database connection was interrupted. Retry shortly.');this.name='DatabaseConnectionError';}
}
function connectionFailure(error:unknown){
  const code=(error as {code?:unknown})?.code;
  return typeof code==='string'&&(/^(?:08[0-9A-Z]{3}|57P0[123])$/.test(code)||[
    'ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','ENETUNREACH','EHOSTUNREACH',
    'CONNECTION_CLOSED','CONNECTION_ENDED','CONNECTION_DESTROYED','CONNECT_TIMEOUT','CONNECTION_CONNECT_TIMEOUT',
  ].includes(code))?code:undefined;
}
class Statement {
  constructor(private executor:Execute, private query:string, private values:Value[]=[]){}
  bind(...values:Value[]){return new Statement(this.executor,this.query,values);}
  // Only for bounded, ordered SELECTs. PostgreSQL compares the exact response
  // in the same snapshot, so an unchanged page costs one short row on the wire.
  poll(revision?:string){
    if(revision===undefined)return this;
    if(!/^(?:[a-f0-9]{64})?$/.test(revision))throw new Error('Invalid polling revision');
    return new Statement(this.executor,`WITH payload AS MATERIALIZED (
      SELECT coalesce(json_agg(page),'[]'::json) AS rows FROM (${this.query}) page
    ), versioned AS MATERIALIZED (
      SELECT rows,encode(sha256(convert_to(rows::text,'UTF8')),'hex') AS revision FROM payload
    ) SELECT revision,CASE WHEN revision<>? THEN rows END AS payload FROM versioned`,[...this.values,revision]);
  }
  async execute<T=Record<string,unknown>>(transaction?:Client) {
    // Only static SQL templates use ? markers. Values always travel separately.
    let count=0;
    const sql=this.query.replace(/\?/g,()=>'$'+(++count));
    if(count!==this.values.length)throw new Error('Incorrect SQL parameter count');
    return this.executor<T>(sql,this.values,transaction);
  }
  run(){return this.execute();}
  all<T=Record<string,unknown>>(){return this.execute<T>();}
  async first<T=Record<string,unknown>>(column?:string):Promise<T|null>{
    const row=(await this.run()).results[0];
    return ((column?row?.[column]:row)??null) as T|null;
  }
}

export function database(url:string,max=1,options:{queryTimeoutMs?:number;transactionTimeoutMs?:number}={}){
  const address=new URL(url),ssl=databaseTLS(address.hostname);
  const searchPath=address.searchParams.get('search_path');
  if(searchPath&&!/^[a-zA-Z0-9_,]+$/.test(searchPath))throw new Error('Invalid database search path');
  // URL SSL parameters must not override our verified CA configuration.
  for(const key of ['sslmode','sslcert','sslkey','sslrootcert'])address.searchParams.delete(key);
  const pool=new Pool({connectionString:address.href,max,idleTimeoutMillis:60000,connectionTimeoutMillis:10000,ssl,
    ...(searchPath?{options:'-c search_path='+searchPath}:{}),
    types:{getTypeParser:(oid:number,format?:'text'|'binary')=>{
      if(format!=='binary'&&[20,1700].includes(oid))return (value:string)=>{
        const number=Number(value);if(!Number.isSafeInteger(number))throw new RangeError('Integer outside safe range');return number;
      };
      return types.getTypeParser(oid,format);
    }}});
  // Count incoming PostgreSQL protocol bytes once per connection, including
  // transaction overhead. Never retain messages, SQL, parameters or result data.
  if(process.env.FLOW_DB_TRAFFIC_LOG==='1'){
    let started=Date.now(),received=0;
    pool.on('connect',client=>{
      const socket=(client as unknown as {connection?:{stream?:NodeJS.ReadableStream}}).connection?.stream;
      socket?.on('data',(chunk:Buffer)=>{
        received+=chunk.length;
        const at=Date.now();
        if(at-started>=900000){
          console.info('Flow PostgreSQL traffic',{receivedBytes:received,elapsedSeconds:Math.round((at-started)/1000)});
          received=0;started=at;
        }
      });
    });
  }
  pool.on('error',error=>console.warn('Idle Flow database connection closed',{code:(error as {code?:string}).code??error.name}));
  const queryTimeout=options.queryTimeoutMs??8000,transactionTimeout=options.transactionTimeoutMs??20000;
  let closed=false;
  async function acquire(){
    try{return await pool.connect();}
    catch(error){
      // No query has been sent when Supavisor rejects socket authentication.
      if((error as {code?:string}).code==='08006'&&error instanceof Error&&error.message.startsWith('(EAUTHTIMEOUT)'))return pool.connect();
      throw error;
    }
  }
  async function run<T>(timeout:number,work:(client:PoolClient)=>Promise<T>):Promise<T>{
    if(closed)throw new DatabaseConnectionError('CONNECTION_ENDED');
    let client:PoolClient|undefined,timer:ReturnType<typeof setTimeout>|undefined,expired=false,released=false;
    const release=(destroy=false)=>{if(client&&!released){released=true;client.release(destroy);}};
    const operation=(async()=>{
      client=await acquire();
      if(expired){release(true);throw new DatabaseTimeoutError();}
      return work(client);
    })();
    try{
      return await Promise.race([operation,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{expired=true;release(true);reject(new DatabaseTimeoutError());},timeout);
      })]);
    }catch(error){
      const code=connectionFailure(error);
      if(code){release(true);throw new DatabaseConnectionError(code);}
      if(error instanceof DatabaseTimeoutError)release(true);
      throw error;
    }finally{clearTimeout(timer);if(!expired)release();}
  }
  const execute:Execute=async<T>(query:string,values:Value[],transaction?:Client)=>{
    const queryClient=async(client:PoolClient)=>{
      const result=await client.query(query,values);
      return {results:result.rows as T[],meta:{changes:result.rowCount??0}};
    };
    return transaction?queryClient(transaction):run(queryTimeout,queryClient);
  };
  return {
    prepare:(query:string)=>new Statement(execute,query),
    batch:(statements:Statement[])=>run(transactionTimeout,async client=>{
      await client.query('BEGIN');
      try{
        const results=[];
        for(const statement of statements)results.push(await statement.execute(client));
        await client.query('COMMIT');return results;
      }catch(error){
        if(!connectionFailure(error))await client.query('ROLLBACK').catch(()=>{});
        throw error;
      }
    }),
    close:()=>{closed=true;return pool.end();}
  };
}
