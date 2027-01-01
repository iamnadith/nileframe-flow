'use client';

import Link from 'next/link';
import {Field,FieldLabel} from './ui/field';
import {Input} from './ui/input';

export function AuthHeading({title,email}:{title:string;email?:string}){
  return <header className="flex w-full flex-col items-center gap-2 text-center">
    <Link href="/" prefetch={false} aria-label="Nileframe Flow home" className="mb-2 flex items-center justify-center">
      <svg width="48" height="41" viewBox="0 0 28 24" fill="none" stroke="currentColor" aria-hidden="true"><rect x="5.5" y="6.5" width="17" height="11" rx="1"/><path d="M5 3.5h18M5 20.5h18"/></svg>
    </Link>
    <h1 className="text-2xl font-semibold leading-tight tracking-[-.035em]">{title}</h1>
    {email&&<p className="max-w-full break-all text-sm text-muted-foreground">{email}</p>}
  </header>;
}

// Match Media Panel's grouped six-digit field while retaining a single native
// input for keyboard navigation, paste, password managers and one-time-code autofill.
export function AuthCodeField({value,onChange,disabled=false}:{value:string;onChange:(value:string)=>void;disabled?:boolean}){
  return <Field className="items-center text-center"><FieldLabel htmlFor="flow-code" className="justify-center">Verification code</FieldLabel>
    <div className="relative mx-auto flex max-w-full items-center justify-center gap-2 rounded-md focus-within:outline-2 focus-within:outline-offset-4 focus-within:outline-ring">
      <Input id="flow-code" name="code" value={value} onChange={event=>onChange(event.target.value.replace(/\D/g,'').slice(0,6))}
        type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6}
        disabled={disabled} required autoFocus className="absolute inset-0 z-10 h-full w-full cursor-text opacity-0"/>
      {[0,1,2,3,4,5].map(index=><span key={index} className="contents">
        {index===3&&<span aria-hidden="true" className="text-muted-foreground">−</span>}
        <span aria-hidden="true" className="grid h-11 w-9 place-items-center rounded-md border bg-background text-lg tabular-nums sm:w-10">{value[index]??''}</span>
      </span>)}
    </div>
  </Field>;
}
