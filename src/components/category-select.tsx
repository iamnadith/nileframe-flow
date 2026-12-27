'use client';
import {useState} from 'react';
import {Check,ChevronsUpDown} from 'lucide-react';
import {Button} from './ui/button';
import {CommandDialog,CommandInput,CommandList,CommandEmpty,CommandGroup,CommandItem} from './ui/command';
export function CategorySelect({id,name,value,onChange,groups,disabled}:{id:string;name?:string;value:string;onChange:(value:string)=>void;groups:{name:string;items:{id:string;name:string}[]}[];disabled?:boolean}){
  const [open,setOpen]=useState(false);
  const selected=groups.flatMap(group=>group.items).find(item=>item.id===value);
  return <>{name&&<input type="hidden" name={name} value={value}/>}<Button type="button" id={id} variant="outline" role="combobox" aria-expanded={open} aria-haspopup="dialog" disabled={disabled} className="w-full justify-between" onClick={()=>setOpen(true)}><span className="truncate">{selected?.name??'Choose a category'}</span><ChevronsUpDown data-icon="inline-end"/></Button><CommandDialog open={open} onOpenChange={setOpen} title="Choose a category" description="Search feeds and site categories by name."><CommandInput placeholder="Search categories…"/><CommandList><CommandEmpty>No matching categories.</CommandEmpty>{groups.filter(group=>group.items.length).map(group=><CommandGroup key={group.name} heading={group.name}>{group.items.map(item=><CommandItem key={item.id} value={item.id+' '+item.name} onSelect={()=>{onChange(item.id);setOpen(false);}}>{item.name}{item.id===value&&<Check className="ml-auto"/>}</CommandItem>)}</CommandGroup>)}</CommandList></CommandDialog></>;
}
