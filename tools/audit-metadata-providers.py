"""Read-only audit that mirrors Flow's current exact-release metadata provider pass."""
import argparse
import contextlib
import importlib.util
import json
from pathlib import Path
import re
import sys
import time
import urllib.error

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('flow_metadata', ROOT / 'workers/flow-worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

PROVIDERS = (
    'libredmm', 'r18dev', 'avdanyu', 'jav321', 'javdatabase', 'javmost',
    'avchecker', 'javtrailers', 'javlibrary', 'javdb', 'javbus', 'javguru',
)


def error_summary(error):
    result = {'errorClass': type(error).__name__}
    if isinstance(error, urllib.error.HTTPError):
        result['http'] = error.code
    elif isinstance(error, worker.TranslationValidationError):
        result['reason'] = error.reason
    elif str(error) in {
        'This code format needs a configured metadata provider',
        'The provider did not return a recognized metadata page',
        'The provider did not return one exact reference-code match',
        'The provider did not return a matching release identifier',
        'The provider returned a different reference code',
        'The provider returned no title',
        'The metadata provider redirected outside trusted hosts',
    }:
        result['reason'] = str(error)
    return result


def text_signal(value, reference):
    if not isinstance(value, str) or not value.strip():
        return {'present': False}
    clean = value.strip()
    return {
        'present': True,
        'length': len(clean),
        'latin': worker.latin_text(clean),
        'equalsReferenceCode': clean.casefold() == reference.casefold(),
        'sentenceLike': len(clean) > 180 or bool(re.search(r'[.!?。！？].{12,}', clean)),
    }


def source_row(code, candidate, include_text):
    patch = candidate.get('patch', {})
    project = candidate.get('projectData', {})
    original = project.get('original', {})
    row = {
        'code': code,
        'provider': candidate.get('provider'),
        'verifiedExactCode': str(candidate.get('referenceCode', '')).upper() == code.upper(),
        'fields': sorted(patch),
        'fieldProviders': {field: proof.get('provider') for field, proof in candidate.get('provenance', {}).items()},
        'performerCount': len(patch.get('performers', [])) if isinstance(patch.get('performers'), list) else 0,
        'performerCredits': patch.get('performers', []),
        'entityCounts': {},
        'titleSignal': text_signal(patch.get('title') or original.get('title'), code),
        'descriptionSignal': text_signal(patch.get('semanticDescription') or original.get('semanticDescription'), code),
        'captionSignal': text_signal(patch.get('caption') or original.get('caption'), code),
    }
    for entity in project.get('entities', []):
        if isinstance(entity, dict) and isinstance(entity.get('kind'), str):
            kind = entity['kind']
            row['entityCounts'][kind] = row['entityCounts'].get(kind, 0) + 1
    if include_text:
        row['text'] = {
            'title': patch.get('title') or original.get('title'),
            'description': patch.get('semanticDescription') or original.get('semanticDescription'),
            'caption': patch.get('caption') or original.get('caption'),
            'studio': patch.get('studio') or original.get('studio'),
            'tags': patch.get('tags') or original.get('tags', []),
            'categories': patch.get('categories') or original.get('categories', []),
            'director': project.get('director'),
            'series': project.get('series'),
            'label': project.get('label'),
            'releaseDate': project.get('releaseDate'),
            'durationMinutes': project.get('durationMinutes'),
        }
    return row


def build_lookups(code, candidates):
    return [
        ('libredmm', worker.libredmm_metadata),
        ('r18dev', lambda value: worker.r18dev_metadata(value, identity=next((item for item in candidates if item.get('provider') == 'libredmm'), None))),
        ('avdanyu', lambda value: worker.avdanyu_metadata(value, identity=worker.avdanyu_identity_candidate(value, candidates))),
        ('jav321', worker.jav321_metadata),
        ('javdatabase', lambda value: worker.english_catalog_metadata(value, 'javdatabase')),
        ('javmost', lambda value: worker.english_catalog_metadata(value, 'javmost')),
        ('avchecker', worker.avchecker_metadata),
        ('javtrailers', lambda value: worker.javtrailers_metadata(value, next((item for item in candidates if item.get('provider') == 'libredmm'), None))),
        ('javlibrary', worker.javlibrary_metadata),
        ('javdb', lambda value: worker.javdb_with_hints(value, [])),
        ('javbus', worker.javbus_metadata),
        ('javguru', worker.javguru_metadata),
    ]


def audit(code, selected=None, include_text=False, enrich_profiles=True, translate_missing=True):
    candidates = worker.metadata_text_candidates(code, [])
    events = []
    start = time.monotonic()
    deadline = worker._metadata_deadline.set(start + 165)
    try:
        for provider, lookup in build_lookups(code, candidates):
            if selected and provider not in selected:
                continue
            if provider == 'avdanyu' and worker.avdanyu_identity_candidate(code, candidates) is None:
                events.append({'code': code, 'provider': provider, 'status': 'skipped', 'reason': 'no_verified_content_identity'})
                continue
            phase = worker._phase.set('read-only provider audit')
            try:
                candidate = lookup(code)
                if str(candidate.get('referenceCode', '')).upper() != code.upper():
                    raise ValueError('The provider returned a different reference code')
                candidates.append(candidate)
                events.append({'code': code, 'provider': provider, 'status': 'matched', **source_row(code, candidate, include_text)})
            except Exception as error:
                events.append({'code': code, 'provider': provider, 'status': 'unavailable', **error_summary(error)})
            finally:
                worker._phase.reset(phase)

        cohort = worker.release_cohort(code, candidates)
        candidates = cohort['candidates']
        if enrich_profiles and candidates:
            profile_deadline = worker._metadata_deadline.set(min(worker._metadata_deadline.get(), time.monotonic() + 30))
            try:
                worker.enrich_cast_profiles(candidates)
            finally:
                worker._metadata_deadline.reset(profile_deadline)
        merged = worker.english_metadata(code, candidates, translate_missing=translate_missing, cohort=cohort)
        project = merged.get('projectData', {})
        cast = project.get('cast', [])
        summary = {
            'code': code,
            'provider': 'multi-source',
            'status': cohort['evidence']['status'],
            'providersMatched': [item['provider'] for item in candidates],
            'fields': sorted(merged.get('patch', {})),
            'fieldProviders': {field: proof.get('provider') for field, proof in merged.get('provenance', {}).items()},
            'fieldSourceCounts': {},
            'performerCount': len(merged.get('patch', {}).get('performers', [])),
            'performers': merged.get('patch', {}).get('performers', []),
            'castCount': len(cast),
            'castEnglishCount': sum(1 for person in cast if person.get('englishAvailable')),
            'castNativeFallbackCount': sum(1 for person in cast if not person.get('englishAvailable')),
            'castIdentityReview': bool(project.get('castSummary', {}).get('needsIdentityReview')),
            'missingFields': project.get('completeness', {}).get('missingFields', []),
            'partialEnglishFields': project.get('completeness', {}).get('partialEnglishFields', []),
            'untranslatedFields': project.get('presentation', {}).get('untranslatedFields', []),
            'translationPending': project.get('translationPending', []),
            'titleSignal': text_signal(merged.get('patch', {}).get('title') or project.get('original', {}).get('title'), code),
            'descriptionSignal': text_signal(merged.get('patch', {}).get('semanticDescription') or project.get('original', {}).get('semanticDescription'), code),
            'captionSignal': text_signal(merged.get('patch', {}).get('caption') or project.get('original', {}).get('caption'), code),
            'releaseIdentity': cohort['evidence'],
            'elapsedSeconds': round(time.monotonic() - start, 2),
        }
        for field in ['title', 'performers', 'studio', 'tags', 'categories', 'semanticDescription', 'caption']:
            summary['fieldSourceCounts'][field] = sum(1 for item in candidates if field in item.get('patch', {}))
        if include_text:
            summary['text'] = {
                'title': merged.get('patch', {}).get('title') or project.get('original', {}).get('title'),
                'description': merged.get('patch', {}).get('semanticDescription') or project.get('original', {}).get('semanticDescription'),
                'caption': merged.get('patch', {}).get('caption') or project.get('original', {}).get('caption'),
                'studio': merged.get('patch', {}).get('studio') or project.get('original', {}).get('studio'),
                'tags': merged.get('patch', {}).get('tags') or project.get('original', {}).get('tags', []),
                'director': project.get('director'),
                'series': project.get('series'),
                'label': project.get('label'),
                'releaseDate': project.get('releaseDate'),
                'durationMinutes': project.get('durationMinutes'),
            }
            summary['cast'] = cast
            summary['providerData'] = project.get('providerData', {})
        events.append(summary)
        return events
    finally:
        worker._metadata_deadline.reset(deadline)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('codes', nargs='*', default=['SSIS-001', 'JUR-944'])
    parser.add_argument('--providers', nargs='+', choices=PROVIDERS)
    parser.add_argument('--without-profile-enrichment', action='store_true')
    parser.add_argument('--without-translation', action='store_true')
    parser.add_argument('--include-text', action='store_true', help='Include exact title/description/tag/cast text in local audit output.')
    parser.add_argument('--output', type=Path, help='Write JSON Lines to this local path instead of stdout.')
    args = parser.parse_args()
    for code in args.codes:
        if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}', code):
            parser.error('Use a reference code.')
    stream = args.output.open('w', encoding='utf-8') if args.output else sys.stdout
    try:
        with contextlib.redirect_stdout(stream):
            for code in args.codes:
                for row in audit(
                    code.upper(),
                    set(args.providers) if args.providers else None,
                    args.include_text,
                    not args.without_profile_enrichment,
                    not args.without_translation,
                ):
                    print(json.dumps(row, ensure_ascii=False, separators=(',', ':')))
    finally:
        if args.output:
            stream.close()


if __name__ == '__main__':
    main()
