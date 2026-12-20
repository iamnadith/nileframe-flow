import postgres from 'postgres';

export function connect(url:string, max=1) {
  const host=new URL(url).hostname;
  const local=['localhost','127.0.0.1','[::1]'].includes(host);
  return postgres(url,{
    max, idle_timeout:20, max_lifetime:300, prepare:false, fetch_types:false, connect_timeout:10,
    ssl:local ? false : {rejectUnauthorized:true},
    types:{integer64:{to:20,from:[20,1700],serialize:String,parse:(value:string)=>{
      const number=Number(value);
      if(!Number.isSafeInteger(number))throw new RangeError('Integer outside safe range');
      return number;
    }}}
  });
}

type Client=Pick<ReturnType<typeof connect>,'unsafe'>;
type Value=string|number|boolean|null;
class Statement {
  constructor(private client:Client, private query:string, private values:Value[]=[]){}
  bind(...values:Value[]){return new Statement(this.client,this.query,values);}
  async execute<T=Record<string,unknown>>(client:Client) {
    // Only static SQL templates use ? markers. Values always travel separately.
    let count=0;
    const sql=this.query.replace(/\?/g,()=>'$'+(++count));
    if(count!==this.values.length)throw new Error('Incorrect SQL parameter count');
    const rows=await client.unsafe(sql,this.values);
    return {results:Array.from(rows) as T[],meta:{changes:rows.count}};
  }
  run(){return this.execute(this.client);}
  all<T=Record<string,unknown>>(){return this.execute<T>(this.client);}
  async first<T=Record<string,unknown>>(column?:string):Promise<T|null>{
    const row=(await this.run()).results[0];
    return ((column?row?.[column]:row)??null) as T|null;
  }
}

export function database(url:string,max=1){
  const sql=connect(url,max);
  return {
    prepare:(query:string)=>new Statement(sql,query),
    batch:(statements:Statement[])=>sql.begin(async tx=>{
      const results=[];
      for(const statement of statements)results.push(await statement.execute(tx));
      return results;
    }),
    close:()=>sql.end({timeout:5})
  };
}
