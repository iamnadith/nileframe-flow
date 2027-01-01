// Installation ownership comes from the current application-bound Dashboard
// grant. Keep this list explicit: it must never unlock settings/reset or media.
export function workerControlRoute(method:string,path:string){
  if(method==='GET')return ['/server-workers','/github/accounts','/github/connect','/github/callback','/desktops','/verification'].includes(path)
    ||/^\/verification\/[^/]+(?:\/desktop)?$/.test(path);
  if(method==='DELETE')return /^\/github\/accounts\/[^/]+$/.test(path);
  if(method!=='POST')return false;
  return ['/server-workers','/server-workers/pair','/server-workers/disconnect','/github/refresh','/github/auto','/browse/runner'].includes(path)
    ||/^\/github\/accounts\/[^/]+\/(?:provision|dispatch|control)$/.test(path)
    ||/^\/github\/accounts\/[^/]+\/runs\/[^/]+\/stop$/.test(path)
    ||/^\/desktops\/(?:start\/[1-5]|[^/]+\/(?:connect|stop|forget))$/.test(path)
    ||/^\/verification\/[^/]+\/(?:input|cancel)$/.test(path);
}
