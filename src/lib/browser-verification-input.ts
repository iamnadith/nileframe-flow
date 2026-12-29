export type VerificationFrame={id:string;width:number;height:number;frame_version:number};
export function verificationPoint(frame:VerificationFrame|null,selected:string|null,bounds:{left:number;top:number;width:number;height:number},clientX:number,clientY:number){
  if(!frame||frame.id!==selected||![bounds.left,bounds.top,bounds.width,bounds.height,clientX,clientY,frame.width,frame.height].every(Number.isFinite)
    ||bounds.width<=0||bounds.height<=0||frame.width<=0||frame.height<=0
    ||clientX<bounds.left||clientY<bounds.top||clientX>=bounds.left+bounds.width||clientY>=bounds.top+bounds.height)return null;
  return {target:{id:frame.id,width:frame.width,height:frame.height,frame_version:frame.frame_version},
    x:Math.min(frame.width-1,Math.floor((clientX-bounds.left)*frame.width/bounds.width)),
    y:Math.min(frame.height-1,Math.floor((clientY-bounds.top)*frame.height/bounds.height))};
}
