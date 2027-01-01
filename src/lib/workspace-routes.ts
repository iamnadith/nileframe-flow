export const workspacePaths={overview:'/overview',transfers:'/transfers',browse:'/browse',watchers:'/watchers',metadata:'/metadata',mappings:'/mappings',library:'/library',workers:'/workers',connections:'/connections',account:'/profile',settings:'/settings'} as const;
export type WorkspaceView=keyof typeof workspacePaths;
export function workspacePath(view:string){return workspacePaths[view as WorkspaceView]??'/transfers';}
export function workspaceView(path:string):WorkspaceView{
  return (Object.entries(workspacePaths).find(([,value])=>value===path)?.[0]??'transfers') as WorkspaceView;
}
