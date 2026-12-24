import postgres from 'postgres';
import { databaseTLS } from './database-tls';

export function connect(url:string, max=1) {
  const host=new URL(url).hostname;
  // Serialize commands per socket behind a transaction-pooling proxy.
  const config={
    max, max_pipeline:1, idle_timeout:20, max_lifetime:300, prepare:false, fetch_types:false, connect_timeout:10,
    ssl:databaseTLS(host),
    types:{integer64:{to:20,from:[20,1700],serialize:String,parse:(value:string)=>{
      const number=Number(value);
      if(!Number.isSafeInteger(number))throw new RangeError('Integer outside safe range');
      return number;
    }}}
  };
  return postgres(url,config);
}

type Client=Pick<ReturnType<typeof connect>,'unsafe'>;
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
  let sql=connect(url,max),closed=false;
  const queryTimeout=options.queryTimeoutMs??8000,transactionTimeout=options.transactionTimeoutMs??20000;
  function retire(owner:ReturnType<typeof connect>){
    if(!closed&&sql===owner){sql=connect(url,max);void owner.end({timeout:0}).catch(()=>{});}
  }
  async function bounded<T>(work:PromiseLike<T>,owner:ReturnType<typeof connect>,timeout:number):Promise<T>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      return await Promise.race([work,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{
          reject(new DatabaseTimeoutError());
          // A canceled HTTP request does not release a stalled driver socket.
          // Retire only this application's pool and lazily reconnect. Existing
          // transactions roll back when their sockets close.
          retire(owner);
        },timeout);
      })]);
    }catch(error){
      // Pool retirement also rejects sibling operations before their own timer.
      // Surface these as connection failures, without replaying an ambiguous
      // statement/COMMIT or masking real SQL/constraint errors.
      const code=connectionFailure(error);
      if(code){retire(owner);throw new DatabaseConnectionError(code);}
      throw error;
    }finally{clearTimeout(timer);}
  }
  const execute:Execute=async<T>(query:string,values:Value[],transaction?:Client)=>{
    const owner=sql;
    const operation=(transaction??owner).unsafe(query,values);
    const rows=transaction?await operation:await bounded(operation,owner,queryTimeout);
    return {results:Array.from(rows) as T[],meta:{changes:rows.count}};
  };
  return {
    prepare:(query:string)=>new Statement(execute,query),
    batch:(statements:Statement[])=>{
      const owner=sql;
      return bounded((async()=>{
        // reserve waits for ReadyForQuery after a previous statement error.
        // A subsequent begin() can otherwise race that driver state when
        // max_pipeline is one behind a transaction pooler.
        // Warm a new socket as well: postgres 3.4.7 does not resolve a cold
        // reserve with fetch_types disabled until a normal query has run.
        await owner.unsafe('SELECT 1').simple();
        const tx=await owner.reserve();
        try{
          await tx.unsafe('BEGIN').simple();
          const results=[];
          for(const statement of statements)results.push(await statement.execute(tx));
          await tx.unsafe('COMMIT').simple();
          return results;
        }catch(error){
          if(!connectionFailure(error))await tx.unsafe('ROLLBACK').simple().catch(()=>{});
          throw error;
        }finally{tx.release();}
      })(),owner,transactionTimeout);
    },
    close:()=>{closed=true;return sql.end({timeout:1});}
  };
}
