// A transport/gateway outage is not a new authentication decision. Keep the
// existing workspace mounted, but inert, until a fresh access check succeeds.
// Never reuse it after an explicit denial or malformed client request.
export function sessionCheckInterrupted(error:{status:number}){
  return [0,408,429,500,502,503,504].includes(error.status);
}
