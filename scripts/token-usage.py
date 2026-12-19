#!/usr/bin/env python3
# Measures whether the token savings hold up in real use.
#
# Reads the transcripts under ~/.claude/projects and takes the load profile each session
# was opened with from the terminals table in ~/.agentvan/agentvan.db. For each session:
#   first call : input context of the first model call (startup load)
#   peak       : largest context in the session
#   write/read : total tokens written to and read from the cache
#   cold       : tokens rewritten in calls (other than the first) that exceed 20,000 and
#                read less than 10% from the cache (docs/08, C5)
# A "-" in the profile column means a session opened outside the panel.
#
# Usage: python3 scripts/token-usage.py [--since 2026-11-17] [--from 2026-11-01] [--include-tests]

import argparse, collections, glob, json, os, sqlite3, statistics as st

p = argparse.ArgumentParser()
p.add_argument('--from', dest='start', default='2026-11-01', help='include days from this date on in the daily table')
p.add_argument('--since', default='2026-11-17', help='date for the before/after split and the detailed breakdown')
p.add_argument('--include-tests', action='store_true', help='also count scratchpad and test sessions')
a = p.parse_args()

home = os.environ.get('AGENTVAN_HOME') or os.environ.get('KERVAN_HOME') or os.path.expanduser('~/.agentvan')
prof = {}
try:
    db_file = os.path.join(home, 'agentvan.db')
    if not os.path.exists(db_file) and os.path.exists(os.path.join(home, 'kervan.db')):
        db_file = os.path.join(home, 'kervan.db')
    db = sqlite3.connect(f'file:{db_file}?mode=ro', uri=True)
    for sid, pr in db.execute('select current_session_id, profile from terminals'):
        if sid: prof[sid] = pr
    for sid, pr in db.execute('select s.id, t.profile from sessions s join terminals t on s.terminal_id = t.id'):
        prof[sid] = pr
except sqlite3.Error as e:
    print(f'warning: could not read profile info ({e}); all will show "-"')

rows = []
for f in glob.glob(os.path.expanduser('~/.claude/projects/*/*.jsonl')):
    proj = os.path.basename(os.path.dirname(f))
    if not a.include_tests and ('scratchpad' in proj or proj.endswith('-spike')):
        continue
    sid = os.path.basename(f)[:-6]
    seen, calls, first_ts, model = set(), [], None, None
    with open(f, errors='replace') as fh:
        for line in fh:
            try: r = json.loads(line)
            except ValueError: continue
            if r.get('type') != 'assistant': continue
            m = r.get('message') or {}
            u, mid = m.get('usage'), m.get('id')
            # One reply is split across several records; dedupe by message id (docs/08).
            if not u or mid in seen or m.get('model') == '<synthetic>': continue
            seen.add(mid)
            w, rd = u.get('cache_creation_input_tokens', 0), u.get('cache_read_input_tokens', 0)
            calls.append((u.get('input_tokens', 0) + w + rd, w, rd))
            if first_ts is None: first_ts, model = r.get('timestamp', ''), m.get('model')
    if not calls: continue
    rows.append(dict(
        day=first_ts[:10], prof=prof.get(sid, '-'), proj=proj, model=model, n=len(calls),
        first=calls[0][0], peak=max(c[0] for c in calls),
        write=sum(c[1] for c in calls), read=sum(c[2] for c in calls),
        cold=sum(c[1] for c in calls[1:] if c[0] > 20000 and c[2] < 0.1 * c[0])))

def summ(label, rs):
    if not rs: return
    fs = [r['first'] for r in rs]
    print(f"{label:20} n={len(rs):3}  first call med={int(st.median(fs)):>7,}  peak med={int(st.median([r['peak'] for r in rs])):>8,}"
          f"  calls={sum(r['n'] for r in rs):>5}  write={sum(r['write'] for r in rs):>12,}"
          f"  read={sum(r['read'] for r in rs):>14,}  cold={sum(r['cold'] for r in rs):>11,}")

print('== Daily')
for d in sorted({r['day'] for r in rows if r['day'] >= a.start}):
    summ(d, [r for r in rows if r['day'] == d])
print()
summ(f'before {a.since}', [r for r in rows if a.start <= r['day'] < a.since])
after = [r for r in rows if r['day'] >= a.since]
print(f'\n== {a.since} and after, by profile')
for pr in ('full', 'lean', 'core', '-'):
    summ(pr, [r for r in after if r['prof'] == pr])
print(f'\n== {a.since} and after, by project and profile')
groups = collections.defaultdict(list)
for r in after:
    proj_label = r['proj'].split('-GitHub-')[-1] if '-GitHub-' in r['proj'] else r['proj'].strip('-').split('-')[-1]
    groups[(proj_label, r['prof'])].append(r)
for (pj, pr), rs in sorted(groups.items()):
    summ(f'{pj[:14]}/{pr}', rs)
