"""Exercise the real local worker adapters; never print ephemeral media URLs.

Run with the worker's Python dependencies and FLOW_CUSTOM_PLAYWRIGHT_ENABLED=1.
--download exercises Worker.download at the lowest advertised quality, with
local progress receipts instead of a production queue. Files are temporary.
This does not verify a hosted runner, Panel upload or registration.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--download', action='store_true')
    parser.add_argument('--probe-bytes', type=int, default=0, help='Stop intentionally after verifying this many streamed bytes; does not claim completion.')
    parser.add_argument('--sites', nargs='+', default=['HQPorner', 'JOSPorn', 'JoysPorn', 'RexPorn', 'FullPorn', 'Porn00', 'FullPorner', 'CzechVideo', 'PornHD8K', 'JAVGuru'])
    args = parser.parse_args()
    if args.probe_bytes < 0:
        parser.error('--probe-bytes must be positive')
    spec = importlib.util.spec_from_file_location('source_worker', Path(__file__).resolve().parents[1] / 'workers/flow-worker.py')
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    failed = False
    for provider in args.sites:
        def report(step, **values):
            print(json.dumps({'provider': provider, 'step': step, **values}), flush=True)
        def browse(**values):
            return worker.browse_listing({'provider': provider, **values}, deadline=time.monotonic() + 60)
        try:
            categories = browse(category='__categories__')['categories']
            report('categories', count=len(categories))
            target = categories[0]
            category = browse(category=target['id'], query=target['url'])
            if not category['items']:raise ValueError('Empty category')
            report('category', count=len(category['items']))
            first = browse(page=1)
            rows = first['items']
            if not rows:
                raise ValueError('Provider returned no catalog items')
            report('listing', count=len(rows), hasNext=first['hasNext'])
            if first['hasNext']:
                second = browse(page=2)['items']
                if not ({r['url'] for r in second} - {r['url'] for r in rows}):
                    raise ValueError('Provider pagination repeats catalog items')
                report('pagination', count=len(second))
            search = browse(query='blonde', page=1)
            report('search', count=len(search['items']))
            detail = browse(category='__details__', query=rows[0]['url'])['items'][0]
            fields=sorted(detail['metadata']['patch'])
            if 'title' not in fields:raise ValueError('Missing title')
            report('metadata',fields=fields,projectFields=sorted(detail['metadata']['projectData']))
            if provider in {'JAVGuru','CzechVideo','PornHD8K'}:
                if detail['quality']['options']:raise ValueError('Unexpected direct file')
                report('external',streams=len(detail.get('streams',[])))
                continue
            quality = browse(category='__quality__', query=rows[0]['url'])['items'][0]['quality']
            if quality['status'] != 'available' or not quality['options']:
                raise ValueError('Provider quality inspection returned no options')
            report('detail', metadata=bool(detail.get('metadata')), qualities=quality['options'])
            if args.download or args.probe_bytes:
                with tempfile.TemporaryDirectory(prefix='flow-source-audit-') as directory:
                    local = worker.Worker('https://local-audit.invalid', 'local-audit', directory)
                    local.deadline = time.monotonic() + 630
                    receipts = []
                    cancel = threading.Event()
                    def checkpoint(_job, stage, **values):
                        counts={k:v for k,v in values.items() if k in {'bytes','totalBytes'}}
                        receipts.append({'stage':stage,**counts})
                        if counts:report('progress',**counts)
                        if args.probe_bytes and counts.get('bytes',0)>=args.probe_bytes:cancel.set()
                    local.checkpoint = checkpoint
                    try:
                        path = local.download({'source_url': rows[0]['url'], 'quality': 'lowest'}, Path(directory), cancel)
                    except worker.StopWork:
                        streamed=max((r.get('bytes',0) for r in receipts),default=0)
                        if not args.probe_bytes or streamed<args.probe_bytes:raise
                        report('stream_verified',bytes=streamed,intentionallyStopped=True,complete=False)
                        continue
                    if not (Path(directory) / 'download-complete.json').is_file():
                        raise ValueError('Missing worker completion receipt')
                    report('download', bytes=path.stat().st_size, progressReceipts=len(receipts), complete=True)
        except Exception as error:
            failed = True
            report('failed', code=error.code if isinstance(error,worker.RemoteError) else worker.custom_download_failure(error), errorType=type(error).__name__)
        finally:
            worker.close_source_browser()
            worker.close_source_http()
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
