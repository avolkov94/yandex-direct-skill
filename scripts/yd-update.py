#!/usr/bin/env python3
"""Обновление уже созданных комбинаторных объявлений в кабинете Директа.

  YD_SECRETS=${HOME}/.config/yandex-direct/yandex-direct.json YD_ENV=production \
    python3 skill/scripts/yd-update.py <campaign.json> --only <кампания> \
      --landing https://домен [--dry-run]

Зачем отдельный скрипт: `yd-create.sh` умеет только `add`. После первой заливки
любая правка текстов или быстрых ссылок должна идти через `ads.update`, иначе
в группе появится второе объявление вместо исправленного первого.

Что делает:
  1. находит кампанию по имени и её группы (`campaigns.get`, `adgroups.get`);
  2. читает текущие объявления (`ads.get`, только `ResponsiveAdFieldNames` —
     через `TextAdFieldNames` комбинаторное объявление отдаётся усечённым:
     Title = первый заголовок, Title2 = null);
  3. создаёт недостающие наборы быстрых ссылок (`sitelinks.add`), у каждой
     группы может быть свой. Что уже есть, узнаётся у самого кабинета
     (`sitelinks.get` и сверка по содержимому), а не из кэша: кэш можно потерять
     или собрать другим хэшем — тогда прогон наплодил бы дубли наборов;
  4. шлёт `ads.update` с полным набором Titles/Texts (по справке они
     обязательны), Href, DisplayUrlPath и SitelinkSetId.

Уточнения (`CalloutSetting`) не передаются — значит остаются как были.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
API = os.path.join(HERE, 'yd-api.sh')
LANDING_TOOL = os.path.join(HERE, 'yd-landing.py')

# Директ принимает до 1000 объектов в вызове; шлём меньшими пачками,
# чтобы в ответе было видно, на каком объекте случилась ошибка.
CHUNK = 50


def die(msg):
    print(msg, file=sys.stderr)
    sys.exit(2)


def call(service, method, params, dry=False):
    """Вызов API через yd-api.sh. Возвращает разобранный result."""
    if dry:
        print(f'  [dry-run] {service}.{method}: '
              f'{json.dumps(params, ensure_ascii=False)[:200]}…')
        return None
    p = subprocess.run([API, service, method, json.dumps(params, ensure_ascii=False)],
                       capture_output=True, text=True)
    out = p.stdout
    if p.returncode != 0 or '{' not in out:
        die(f'{service}.{method} не выполнен:\n{p.stderr.strip()}\n{out.strip()}')
    data = json.loads(out[out.index('{'):])
    if 'error' in data:
        die(f'{service}.{method}: {json.dumps(data["error"], ensure_ascii=False)}')
    return data['result']


def norm_url(url):
    """Корень домена пишем со слэшем: «https://домен#price» и «https://домен/#price»
    для Директа один адрес, но хэши у них разные — и уже созданный набор
    ссылок не нашёлся бы. Та же нормализация в yd-bodies.py:300."""
    return re.sub(r'^(https?://[^/#?]+)(#|\?|$)', r'\1/\2', url)


def sitelinks_hash(links):
    return hashlib.sha1(
        json.dumps(links, ensure_ascii=False, sort_keys=True).encode('utf-8')
    ).hexdigest()[:16]


def main():
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    path, only, landing, dry = args[0], None, None, False
    i = 1
    while i < len(args):
        if args[i] == '--only':
            only = args[i + 1]; i += 2
        elif args[i] == '--landing':
            landing = args[i + 1]; i += 2
        elif args[i] == '--dry-run':
            dry = True; i += 1
        else:
            die(f'Неизвестный аргумент: {args[i]}')
    if not only:
        die('Обязателен --only <имя кампании>: обновляем по одной кампании.')

    ids_file = os.path.join(os.path.dirname(os.path.abspath(path)), 'api-ids.json')

    if landing:
        tmp = tempfile.NamedTemporaryFile('w', suffix='.json', delete=False)
        tmp.close()
        r = subprocess.run(['python3', LANDING_TOOL, path, landing, tmp.name])
        if r.returncode != 0:
            die('Подстановка домена не удалась')
        path = tmp.name
    cfg = json.load(open(path, encoding='utf-8'))
    if '{{' in json.dumps(cfg, ensure_ascii=False):
        die('В файле остались подстановки {{…}} — нужен --landing')

    camp = next((c for c in cfg['campaigns'] if c['name'] == only), None)
    if camp is None:
        die(f'В файле нет кампании «{only}»')

    # ── кабинет: кампания, группы, объявления
    res = call('campaigns', 'get',
               {'SelectionCriteria': {}, 'FieldNames': ['Id', 'Name']})
    live = [c for c in res['Campaigns'] if c['Name'] == only]
    if len(live) != 1:
        die(f'В кабинете найдено кампаний с именем «{only}»: {len(live)}')
    cid = live[0]['Id']

    res = call('adgroups', 'get',
               {'SelectionCriteria': {'CampaignIds': [cid]},
                'FieldNames': ['Id', 'Name']})
    gid_by_name = {g['Name']: g['Id'] for g in res['AdGroups']}

    res = call('ads', 'get',
               {'SelectionCriteria': {'CampaignIds': [cid]},
                'FieldNames': ['Id', 'AdGroupId', 'Type'],
                'ResponsiveAdFieldNames': ['Titles', 'Texts', 'Href',
                                           'DisplayUrlPath', 'SitelinkSetId']})
    ads_by_gid = {}
    for a in res['Ads']:
        if a['Type'] != 'RESPONSIVE_AD':
            die(f'Объявление {a["Id"]} типа {a["Type"]}: скрипт обновляет только '
                f'комбинаторные (RESPONSIVE_AD)')
        ads_by_gid.setdefault(a['AdGroupId'], []).append(a)

    # ── наборы быстрых ссылок: у каждой группы может быть свой
    cache = json.load(open(ids_file, encoding='utf-8')) if os.path.exists(ids_file) else {}

    # Какие наборы уже созданы. `sitelinks.get` без Ids не работает
    # («Отсутствует обязательный параметр Ids», проверено 26.08.2026), поэтому
    # идентификаторы берём из кэша, а содержимое — из кабинета и хэшируем сами.
    # Так переиспользуется и набор, созданный раньше `yd-create.sh`, который
    # считал хэш иначе.
    known = list(cache.get('sitelinkSet', {}).get('ids', []))
    known += list(cache.get('sitelinkSetsByHash', {}).values())
    sets = {}
    known = sorted({int(x) for x in known})
    if known:
        res = call('sitelinks', 'get',
                   {'SelectionCriteria': {'Ids': known}, 'FieldNames': ['Id', 'Sitelinks']})
        for s_ in res.get('SitelinksSets', []):
            items = [{k: v for k, v in link.items() if k in ('Title', 'Href', 'Description')}
                     for link in s_['Sitelinks']]
            sets[sitelinks_hash(items)] = s_['Id']
    print(f'── наборов быстрых ссылок известно: {len(sets)}')
    cache['sitelinkSetsByHash'] = sets

    need = {}   # хэш → список ссылок в формате API
    for g in camp['groups']:
        links = (g.get('ad') or {}).get('sitelinks') or []
        if not links:
            continue
        items = [{'Title': l['title'], 'Href': norm_url(l['url']),
                  **({'Description': l['desc']} if l.get('desc') else {})}
                 for l in links]
        need[sitelinks_hash(items)] = items

    missing = [h for h in need if h not in sets]
    if missing:
        print(f'── sitelinks.add: новых наборов {len(missing)}')
        for chunk in [missing[i:i + CHUNK] for i in range(0, len(missing), CHUNK)]:
            body = {'SitelinksSets': [{'Sitelinks': need[h]} for h in chunk]}
            res = call('sitelinks', 'add', body, dry)
            if dry:
                continue
            for h, item in zip(chunk, res['AddResults']):
                if item.get('Errors'):
                    die(f'Набор {h}: {json.dumps(item["Errors"], ensure_ascii=False)}')
                sets[h] = item['Id']
            # кэш пишем сразу: упадём на следующем шаге — дублей не наплодим
            json.dump(cache, open(ids_file, 'w', encoding='utf-8'),
                      ensure_ascii=False, indent=1)
    else:
        print('── sitelinks.add: все наборы уже созданы')

    # ── обновление объявлений
    updates = []
    for g in camp['groups']:
        ad = g.get('ad') or {}
        gid = gid_by_name.get(g['name'])
        if gid is None:
            die(f'В кабинете нет группы «{g["name"]}»')
        live_ads = ads_by_gid.get(gid, [])
        if len(live_ads) != 1:
            die(f'В группе «{g["name"]}» объявлений {len(live_ads)}, ожидалось 1')
        item = {'Titles': ad['titles'], 'Texts': ad['texts'], 'Href': norm_url(g['url'])}
        if ad.get('displayUrl'):
            item['DisplayUrlPath'] = ad['displayUrl']
        links = ad.get('sitelinks') or []
        if links:
            items = [{'Title': l['title'], 'Href': norm_url(l['url']),
                      **({'Description': l['desc']} if l.get('desc') else {})}
                     for l in links]
            sid = sets.get(sitelinks_hash(items))
            if sid is None and not dry:
                die(f'Нет SitelinkSetId для группы «{g["name"]}»')
            if sid is not None:
                item['SitelinkSetId'] = sid
        updates.append({'Id': live_ads[0]['Id'], 'ResponsiveAd': item})

    print(f'── ads.update: объявлений {len(updates)}')
    errors = 0
    for chunk in [updates[i:i + CHUNK] for i in range(0, len(updates), CHUNK)]:
        res = call('ads', 'update', {'Ads': chunk}, dry)
        if dry:
            continue
        for sent, got in zip(chunk, res['UpdateResults']):
            # Директ кладёт в ответ ключ Errors даже при успехе — пустым списком.
            # Проверять надо содержимое, а не наличие ключа (26.08.2026: на этом
            # первый прогон отчитался «ошибок 10», хотя обновились все десять).
            if got.get('Errors'):
                errors += 1
                print(f'  ОШИБКА у объявления {sent["Id"]}: '
                      f'{json.dumps(got["Errors"], ensure_ascii=False)}', file=sys.stderr)
            for w in got.get('Warnings', []):
                print(f'  предупреждение {sent["Id"]}: '
                      f'{json.dumps(w, ensure_ascii=False)}')

    if not dry:
        json.dump(cache, open(ids_file, 'w', encoding='utf-8'),
                  ensure_ascii=False, indent=1)
    print(f'Готово: кампания {only} (Id {cid}), '
          f'наборов ссылок {len(need)}, объявлений {len(updates)}, ошибок {errors}')
    sys.exit(1 if errors else 0)


main()
