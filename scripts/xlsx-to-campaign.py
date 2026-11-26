#!/usr/bin/env python3
"""Разбор XLSX-выгрузки из веб-интерфейса Директа («Предложение текстовых блоков»)
в JSON: кампании → группы → фразы и объявления.

Вход  — файл выгрузки (свод по аккаунту или файл одной кампании).
Выход — JSON в stdout или в файл (--out), сводка по объёму — в stderr.

Зачем: скрипты скилла (check-limits.js и прочие) работают со структурой,
а не с таблицей. Этот конвертер — единственное место, где знание о раскладке
столбцов выгрузки; дальше все проверки читают JSON.

Раскладка столбцов не угадывается: шапка ищется по ячейке «ID объявления».
Имена столбцов в выгрузке повторяются («Заголовок 1» есть и в блоке обычного
объявления, и в блоке комбинаторного), поэтому берётся вхождение по счёту.
"""
import sys, json, argparse, datetime
import openpyxl

EMPTY = (None, "", "-")


def clean(v):
    if v in EMPTY:
        return None
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip() or None


def find_header(ws, limit=30):
    """Строка шапки — первая, где встречается «ID объявления»."""
    for r in range(1, min(limit, ws.max_row) + 1):
        values = [c.value for c in ws[r]]
        if any(isinstance(v, str) and v.strip() == "ID объявления" for v in values):
            return r, values
    raise SystemExit("шапка не найдена: в первых строках нет ячейки «ID объявления»")


class Cols:
    """Индексы столбцов по имени; повторяющиеся имена доступны по номеру вхождения."""

    def __init__(self, header):
        self.map = {}
        for i, h in enumerate(header):
            if isinstance(h, str) and h.strip():
                self.map.setdefault(h.strip(), []).append(i)

    def has(self, name, n=0):
        return len(self.map.get(name, [])) > n

    def get(self, row, name, n=0):
        idx = self.map.get(name, [])
        if len(idx) <= n:
            return None
        return clean(row[idx[n]])


def meta_above_header(ws, hrow):
    """В файле одной кампании ID и настройки лежат не столбцами, а парами
    «подпись: значение» в строках над шапкой. Собираем их по подписи."""
    meta = {}
    for r in range(1, hrow):
        cells = [c.value for c in ws[r]]
        for i, v in enumerate(cells[:-1]):
            if isinstance(v, str) and v.strip().endswith(":"):
                meta[v.strip().rstrip(":")] = clean(cells[i + 1])
    return meta


def parse(path):
    wb = openpyxl.load_workbook(path, data_only=True)
    ws = wb.worksheets[0]
    hrow, header = find_header(ws)
    c = Cols(header)
    meta = meta_above_header(ws, hrow)
    # блок комбинаторного объявления идёт вторым вхождением «Заголовок 1»
    combo_n = 1 if len(c.map.get("Заголовок 1", [])) > 1 else 0

    campaigns, groups, ads = {}, {}, {}
    phrases = 0
    for row in ws.iter_rows(min_row=hrow + 1, values_only=True):
        ad_id = c.get(row, "ID объявления")
        grp_id = c.get(row, "ID группы")
        if not ad_id and not grp_id:
            continue

        camp_id = c.get(row, "ID кампании (серверный)") or meta.get("№ заказа")
        camp = campaigns.setdefault(camp_id, {
            "id": camp_id,
            "name": c.get(row, "Название кампании"),
            "type": c.get(row, "Тип кампании") or meta.get("Тип кампании"),
            "placements": c.get(row, "Места показа") or meta.get("Места показа"),
            "currency": c.get(row, "Валюта") or meta.get("Валюта"),
            "negative_keywords": (c.get(row, "Минус-фразы на кампанию")
                                  or meta.get("Минус-фразы на кампанию")),
            "groups": [],
        })

        gkey = (camp_id, grp_id)
        grp = groups.get(gkey)
        if grp is None:
            grp = {
                "id": grp_id,
                "name": c.get(row, "Название группы"),
                "number": c.get(row, "Номер группы"),
                "negative_keywords": c.get(row, "Минус-фразы на группу"),
                "region": c.get(row, "Регион"),
                "phrases": [],
                "ads": [],
            }
            groups[gkey] = grp
            camp["groups"].append(grp)
        if grp["negative_keywords"] is None:
            grp["negative_keywords"] = c.get(row, "Минус-фразы на группу")

        phrase = c.get(row, "Фраза (с минус-словами)")
        if phrase:
            grp["phrases"].append({"id": c.get(row, "ID фразы"), "text": phrase})
            phrases += 1

        if ad_id and ad_id not in ads:
            ad = {
                "id": ad_id,
                "type": c.get(row, "Тип объявления"),
                "titles": [c.get(row, f"Заголовок {i}", combo_n if i <= 2 else 0)
                           for i in range(1, 8)],
                "texts": [c.get(row, f"Текст {i}") for i in range(1, 4)],
                "images": [c.get(row, f"Изображение {i}") for i in range(1, 6)],
                "videos": [c.get(row, n) for n in (
                    "Вертикальное видео 1", "Вертикальное видео 2",
                    "Квадратное видео 1", "Квадратное видео 2",
                    "Горизонтальное видео 1", "Горизонтальное видео 2")],
                "url": c.get(row, "Ссылка"),
                "display_url": c.get(row, "Отображаемая ссылка"),
                "sitelink_titles": c.get(row, "Заголовки быстрых ссылок"),
                "sitelink_descriptions": c.get(row, "Описания быстрых ссылок"),
                "sitelink_urls": c.get(row, "Адреса быстрых ссылок"),
                "callouts": c.get(row, "Уточнения"),
                "organization": c.get(row, "Организация Яндекс.Справочника")
                                or c.get(row, "Организация из Яндекс Бизнеса"),
                "status": c.get(row, "Статус объявления"),
                "moderation_assets": c.get(row, "Статус модерации ассетов"),
            }
            ads[ad_id] = ad
            grp["ads"].append(ad)

    return {
        "source": str(path),
        "parsed_at": datetime.date.today().isoformat(),
        "header_row": hrow,
        "campaigns": list(campaigns.values()),
    }, phrases


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("xlsx")
    ap.add_argument("--out")
    a = ap.parse_args()

    data, phrases = parse(a.xlsx)
    groups = sum(len(c["groups"]) for c in data["campaigns"])
    ads = sum(len(g["ads"]) for c in data["campaigns"] for g in c["groups"])
    uniq = len({p["text"] for c in data["campaigns"] for g in c["groups"] for p in g["phrases"]})

    print(f"кампаний: {len(data['campaigns'])}", file=sys.stderr)
    print(f"групп: {groups}", file=sys.stderr)
    print(f"строк с фразами: {phrases}, уникальных фраз: {uniq}", file=sys.stderr)
    print(f"объявлений: {ads}", file=sys.stderr)
    for c in data["campaigns"]:
        gr = len(c["groups"])
        ph = sum(len(g["phrases"]) for g in c["groups"])
        ad = sum(len(g["ads"]) for g in c["groups"])
        print(f"  {c['id']} {c['name']}: групп {gr}, фраз {ph}, объявлений {ad}", file=sys.stderr)

    text = json.dumps(data, ensure_ascii=False, indent=2)
    if a.out:
        open(a.out, "w", encoding="utf-8").write(text)
        print(f"записано: {a.out}", file=sys.stderr)
    else:
        print(text)


if __name__ == "__main__":
    main()
