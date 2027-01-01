'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { api, ApiError, useResource } from '@/lib/api';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Field, FieldGroup, FieldLabel } from './ui/field';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Alert, AlertDescription, AlertTitle } from './ui/alert';

type Group = { id: string; label: string; scope: string; source: string; enabled?: boolean; removed?: boolean };
type Snapshot = { supported: boolean; revision: number | null; groups: Group[]; mappings: Record<string, string>; version: number; sources: { id: string; label: string }[] };
type Baseline = { revision: number | null; version: number; mappings: Record<string, string> };
const NONE = '__none__';
const pathFor = (id: string) => '/panels/' + encodeURIComponent(id) + '/metadata-groups';
const equal = (a: Record<string, string>, b: Record<string, string>) => JSON.stringify(a) === JSON.stringify(b);

export function PanelMetadataGroups({ panelId }: { panelId: string }) {
  return <PanelMetadataGroupsDialog key={panelId} panelId={panelId} />;
}

function PanelMetadataGroupsDialog({ panelId }: { panelId: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [baseline, setBaseline] = useState<Baseline | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const [stale, setStale] = useState(false);
  const operation = useRef(0);
  const resource = useResource<Snapshot>(pathFor(panelId), open, 10000);
  const data = resource.data;
  const groups = useMemo(() => (data?.groups ?? []).filter(group => group.enabled !== false && group.removed !== true), [data]);
  const values = draft ?? data?.mappings ?? {};
  const dirty = draft !== null && baseline !== null && !equal(draft, baseline.mappings);
  useEffect(() => () => { operation.current++; }, []);

  function changeMapping(sourceId: string, value: string) {
    if (!data) return;
    if (!baseline) setBaseline({ revision: data.revision, version: data.version, mappings: { ...data.mappings } });
    setDraft(previous => {
      const next = { ...(previous ?? data.mappings) };
      if (value === NONE) delete next[sourceId];
      else next[sourceId] = value;
      return next;
    });
    setFailure('');
  }

  function reviewLatest() {
    if (!data || !baseline || draft === null) return;
    const merged = { ...data.mappings };
    const keys = new Set([...Object.keys(baseline.mappings), ...Object.keys(draft)]);
    for (const key of keys) {
      if ((baseline.mappings[key] ?? '') === (draft[key] ?? '')) continue;
      if (draft[key]) merged[key] = draft[key]; else delete merged[key];
    }
    setDraft(merged);
    setBaseline({ revision: data.revision, version: data.version, mappings: { ...data.mappings } });
    setStale(false);
  }

  async function save(override?: Record<string, string>) {
    if (!data || (!baseline && data.supported)) return;
    const currentOperation = operation.current;
    const expected = baseline ?? { revision: data.revision, version: data.version, mappings: data.mappings };
    const mappings = override ?? (data.supported ? values : {});
    setSaving(true); setFailure('');
    try {
      await api<Snapshot>(pathFor(panelId), { revision: expected.revision, expectedVersion: expected.version, mappings }, 'PUT');
      if (operation.current === currentOperation) {
        setDraft(null); setBaseline(null); setStale(false);
        resource.refresh();
      }
    } catch (error) {
      if (operation.current === currentOperation && error instanceof ApiError && error.status === 409) {
        setStale(true);
        resource.refresh();
      } else if (operation.current === currentOperation) setFailure(error instanceof Error ? error.message : 'Could not save metadata groups.');
    } finally { if (operation.current === currentOperation) setSaving(false); }
  }

  function close(openNow: boolean) {
    operation.current++;
    setOpen(openNow);
    if (!openNow) { setDraft(null); setBaseline(null); setStale(false); setFailure(''); setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={close}>
    <Button variant="ghost" size="sm" onClick={() => { operation.current++; setDraft(null); setBaseline(null); setFailure(''); setStale(false); setSaving(false); setOpen(true); }}>Metadata groups</Button>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
      <DialogHeader><DialogTitle>Metadata groups</DialogTitle><DialogDescription>Map Flow metadata fields to the library groups enabled in this Media Panel.</DialogDescription></DialogHeader>
      {!data && resource.error && <p role="status" className="text-sm text-muted-foreground">{resource.error.message}</p>}
      {!data && !resource.error && <p role="status" className="text-sm text-muted-foreground">Loading metadata groups…</p>}
      {data?.supported && groups.length > 0 && <FieldGroup>
        {data.sources.map(source => <Field key={source.id}>
          <FieldLabel htmlFor={'metadata-group-' + source.id}>{source.label}</FieldLabel>
          <Select value={values[source.id] || NONE} onValueChange={value => changeMapping(source.id, value)}>
            <SelectTrigger id={'metadata-group-' + source.id} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent><SelectGroup><SelectItem value={NONE}>None</SelectItem>{groups.map(group => <SelectItem key={group.id} value={group.id}>{group.label}</SelectItem>)}</SelectGroup></SelectContent>
          </Select>
          {(source.id === 'release'||source.id === 'referenceCode') && <p className="text-xs text-muted-foreground">Choose the built-in Release group to add this field to Library browsing.</p>}
        </Field>)}
      </FieldGroup>}
      {data?.supported && groups.length === 0 && <p className="text-sm text-muted-foreground">No library groups are enabled. Enable Release or another group in Media Panel, then reopen this dialog.</p>}
      {data && !data.supported && <><p className="text-sm text-muted-foreground">This Panel does not support metadata group mapping. You can disable existing mappings.</p>{Object.keys(data.mappings).length > 0 && <Button variant="outline" disabled={saving} onClick={() => void save({})}>Disable existing mappings</Button>}</>}
      {stale && <Alert><AlertTitle>Metadata groups changed</AlertTitle><AlertDescription><p>Your selections are preserved. Review the latest mappings to merge your edits with the current settings.</p><Button type="button" variant="outline" size="sm" disabled={!data || saving || !!baseline && data.version === baseline.version && data.revision === baseline.revision} onClick={reviewLatest}>Review latest mappings</Button></AlertDescription></Alert>}
      {failure && <Alert variant="destructive"><AlertTitle>Could not save</AlertTitle><AlertDescription>{failure}</AlertDescription></Alert>}
      {data?.supported && groups.length > 0 && <DialogFooter><Button variant="outline" disabled={saving} onClick={() => { setDraft(null); setBaseline(null); setStale(false); setFailure(''); }}>Discard changes</Button><Button disabled={!dirty || saving} onClick={() => void save()}>{saving && <LoaderCircle className="animate-spin" data-icon="inline-start" />}Save mappings</Button></DialogFooter>}
    </DialogContent>
  </Dialog>;
}
