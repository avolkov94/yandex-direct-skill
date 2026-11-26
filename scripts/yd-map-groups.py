#!/usr/bin/env python3
"""Сопоставление ответа adgroups.add с группами файла кампании.

Отдельным файлом, а не heredoc внутри yd-create.sh: при `python3 - <<'PY'` сам скрипт
приходит на stdin, и ответ API из пайпа до него уже не доходит — json.load(sys.stdin)
падает на пустом вводе. Поймано живым прогоном 26.08.2026, кампания при этом уже
была создана, а фразы и объявления — нет.

Использование:
  echo "<ответ adgroups.add>" | yd-map-groups.py <campaign.json> <имя кампании>
  yd-map-groups.py <campaign.json> <имя кампании> --fake   # подставные Id для dry-run

Печатает JSON «название группы» → AdGroupId.
"""
import json
import sys


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    path, cname = sys.argv[1], sys.argv[2]
    fake = '--fake' in sys.argv[3:]

    cfg = json.load(open(path, encoding='utf-8'))
    campaign = next((c for c in cfg['campaigns'] if c['name'] == cname), None)
    if campaign is None:
        sys.exit(f'В файле нет кампании «{cname}»')
    names = [g['name'] for g in campaign.get('groups', [])]

    if fake:
        print(json.dumps({n: 2000000000 + i for i, n in enumerate(names, 1)}, ensure_ascii=False))
        return

    raw = sys.stdin.read().strip()
    if not raw:
        sys.exit('На вход не пришёл ответ adgroups.add')
    resp = json.loads(raw)
    ids = [r.get('Id') for r in resp.get('result', {}).get('AddResults', [])]
    if len(ids) != len(names) or any(i is None for i in ids):
        sys.exit('Ответ adgroups.add не сопоставляется с группами файла: '
                 f'групп {len(names)}, вернулось Id {len([i for i in ids if i])}')
    print(json.dumps(dict(zip(names, ids)), ensure_ascii=False))


if __name__ == '__main__':
    main()
