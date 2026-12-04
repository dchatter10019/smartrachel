#!/usr/bin/env python3
"""Turn reader shadow report (turn-reader.js, Dec 4): how often the model's reading of a message agrees with what the code did,
the disagreements by kind, and examples. No model calls.

  ops/turn-reader-report.py              # last 24 hours
  ops/turn-reader-report.py --hours 72
  ops/turn-reader-report.py --qa         # include QA turns (only recorded when TURN_READER_SHADOW=all)
  ops/turn-reader-report.py --examples 5
"""
import argparse, collections, datetime, json, os

DATA = os.environ.get('RACHEL_DATA_DIR', '/home/ubuntu/logs')
FILE = os.environ.get('TURN_READER_FILE', os.path.join(DATA, 'turn-reader-shadow.jsonl'))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--hours', type=float, default=24)
    ap.add_argument('--qa', action='store_true')
    ap.add_argument('--examples', type=int, default=3)
    a = ap.parse_args()
    since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=a.hours)
    rows = []
    try:
        with open(FILE) as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                ts = datetime.datetime.fromisoformat(r.get('ts', '').replace('Z', '+00:00'))
                if ts < since or (r.get('qa') and not a.qa):
                    continue
                rows.append(r)
    except FileNotFoundError:
        print('No shadow readings yet (%s).' % FILE)
        return
    read = [r for r in rows if r.get('read') is not False]
    checked = [r for r in read if r.get('checked')]
    agree = [r for r in checked if r.get('agree')]
    print('Turn reader (shadow), last %g h: %d message(s), %d read, %d passed the check, %d agree with the code (%s)'
          % (a.hours, len(rows), len(read), len(checked), len(agree), ('%.0f%%' % (100.0 * len(agree) / len(checked))) if checked else '-'))
    failed = [r for r in read if not r.get('checked')]
    if failed:
        print('\nReadings that failed the code\'s check: %d' % len(failed))
        for r in failed[:a.examples]:
            print('  - %r: %s' % (r.get('message', '')[:120], '; '.join(r.get('problems') or [])))
    kinds = collections.defaultdict(list)
    for r in checked:
        for d in r.get('disagreements') or []:
            kinds[d['kind']].append((r, d))
    if kinds:
        print('\nDisagreements by kind:')
        for k, lst in sorted(kinds.items(), key=lambda kv: -len(kv[1])):
            print('\n  %s — %d' % (k, len(lst)))
            for r, d in lst[:a.examples]:
                print('    [%s %s %s] %r' % (r.get('ts', '')[:16], r.get('channel', ''), r.get('session', '')[:40], r.get('message', '')[:160]))
                print('       reader: %s %s | code: %s/%s -> %s | %s' % ('+'.join(r['reading'].get('intents') or []), '; '.join(r['reading'].get('ops') or []),
                      r.get('code_intent'), r.get('action'), r.get('state_out'), d.get('detail')))
    intents = collections.Counter((r['reading'].get('intents') or ['?'])[0] for r in checked)
    if intents:
        print('\nMain intent read: ' + ', '.join('%s %d' % kv for kv in intents.most_common()))


if __name__ == '__main__':
    main()
