#!/usr/bin/env python3
"""Сборка тел запросов к API Директа из campaign.json.

Один файл на всю арифметику структур: чтобы bash-скрипт не собирал JSON строками
и чтобы структуры лежали в одном месте, где их видно и можно сверить со справкой.

Структуры сверены со справкой 2026-08-10:
  UnifiedCampaign / UnifiedCampaignAddItem  — yandex.ru/dev/direct/doc/ru/campaigns/add-unified-campaign
  AdGroupAddItem / UnifiedAdGroup           — yandex.ru/dev/direct/doc/ru/adgroups/add
  KeywordAddItem                            — yandex.ru/dev/direct/doc/ru/keywords/add
  ResponsiveAd / ResponsiveAdAdd            — yandex.ru/dev/direct/doc/ru/ads/add

Деньги в API передаются умноженными на 1 000 000.
"""

import json
import re
import sys

MICRO = 1_000_000

# Стратегии из campaign.json → BiddingStrategyType поиска.
# Список допустимых значений для ЕПК (Search): WB_MAXIMUM_CLICKS,
# WB_MAXIMUM_CONVERSION_RATE, AVERAGE_CPC, AVERAGE_CPA, AVERAGE_CRR,
# HIGHEST_POSITION, PAY_FOR_CONVERSION, PAY_FOR_CONVERSION_CRR, SERVING_OFF.
STRATEGY_MAP = {
    # «Максимум конверсий» с ограничением по цене конверсии
    ("Максимум конверсий", "cpa"): "AVERAGE_CPA",
    # «Максимум конверсий» с ограничением недельным бюджетом
    ("Максимум конверсий", "budget"): "WB_MAXIMUM_CONVERSION_RATE",
    ("Максимум кликов", "budget"): "WB_MAXIMUM_CLICKS",
    ("Максимум кликов с ручными ставками", "manual"): "HIGHEST_POSITION",
}


def die(msg):
    print(msg, file=sys.stderr)
    sys.exit(2)


def strategy_block(c):
    """BiddingStrategy для UnifiedCampaign. Search и Network оба обязательны."""
    st = c.get("strategy") or {}
    kind = st.get("type", "")
    cpa = st.get("targetCPA")
    budget = st.get("weeklyBudget")
    goal = st.get("goalId")

    if kind == "Максимум кликов с ручными ставками":
        search = {"BiddingStrategyType": "HIGHEST_POSITION"}
        # «Для настройки недельного бюджета кампаний с ручными ставками рекомендуем
        # использовать параметр WeeklySpendLimit в стратегиях ManualCpm и HighestPosition»
        # — yandex.ru/dev/direct/doc/ru/campaigns/add; DailyBudget с 22 августа не работает.
        if budget:
            search["HighestPosition"] = {"WeeklySpendLimit": int(round(budget * MICRO))}
    elif kind == "Максимум конверсий":
        if not goal:
            die(
                f"Кампания «{c['name']}»: стратегия «Максимум конверсий» требует GoalId —\n"
                "числовой идентификатор цели в Метрике. Взять его можно только из Метрики,\n"
                "доступа к которой нет. Добавить в campaign.json: strategy.goalId.\n"
                "Пока цели не проверены руками, кампания и не должна запускаться —\n"
                "см. skill/stages/metrika.md."
            )
        if cpa:
            search = {
                "BiddingStrategyType": "AVERAGE_CPA",
                "AverageCpa": {
                    "AverageCpa": int(round(cpa * MICRO)),
                    "GoalId": goal,
                    **({"WeeklySpendLimit": int(round(budget * MICRO))} if budget else {}),
                },
            }
        elif budget:
            search = {
                "BiddingStrategyType": "WB_MAXIMUM_CONVERSION_RATE",
                "WbMaximumConversionRate": {
                    "WeeklySpendLimit": int(round(budget * MICRO)),
                    "GoalId": goal,
                },
            }
        else:
            die(f"Кампания «{c['name']}»: у «Максимум конверсий» не задан ни targetCPA, ни weeklyBudget")
    elif kind == "Максимум кликов":
        if not budget:
            die(f"Кампания «{c['name']}»: «Максимум кликов» требует weeklyBudget")
        search = {
            "BiddingStrategyType": "WB_MAXIMUM_CLICKS",
            "WbMaximumClicks": {"WeeklySpendLimit": int(round(budget * MICRO))},
        }
    else:
        die(f"Кампания «{c['name']}»: неизвестная стратегия «{kind}». Допустимые — см. references/strategies.md")

    # Места показа задаются выключением ненужного контура: для кампании
    # «только поиск» сети ставятся в SERVING_OFF, и наоборот.
    placements = c.get("placements", "search")
    if placements == "search":
        network = {"BiddingStrategyType": "SERVING_OFF"}
    elif placements == "network":
        network = search
        search = {"BiddingStrategyType": "SERVING_OFF"}
    elif placements == "both":
        network = {"BiddingStrategyType": "NETWORK_DEFAULT"}
    else:
        die(f"Кампания «{c['name']}»: placements должно быть search, network или both")

    return {"Search": search, "Network": network}


DAY_NUM = {"ПН": 1, "ВТ": 2, "СР": 3, "ЧТ": 4, "ПТ": 5, "СБ": 6, "ВС": 7}


def time_targeting(c):
    """TimeTargeting из строки вида «ПН-ПТ 9:00-19:00».

    Каждый элемент Schedule — 25 чисел: номер дня (1 = понедельник) и 24 коэффициента
    от 0 до 200, кратных 10; 0 означает, что показов в этот час нет.
    Дни задаются все семь явно: несуказанный день Директ считает равным 100,
    то есть пропущенная суббота — это показы в субботу.
    Источник: yandex.ru/dev/direct/doc/ru/campaigns/add, структура TimeTargetingAdd.
    """
    raw = (c.get("schedule") or "").strip()
    if not raw:
        return None

    m = re.match(r"^(\w{2})-(\w{2})\s+(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$", raw)
    if not m:
        die(f"Кампания «{c['name']}»: расписание «{raw}» не разбирается. "
            "Поддерживается формат «ПН-ПТ 9:00-19:00».")
    d1, d2, h1, m1, h2, m2 = m.groups()
    if d1 not in DAY_NUM or d2 not in DAY_NUM:
        die(f"Кампания «{c['name']}»: непонятные дни недели в расписании «{raw}»")
    if m1 != "00" or m2 != "00":
        die(f"Кампания «{c['name']}»: расписание «{raw}» задано с минутами, "
            "а Директ управляет показами по целым часам.")

    start, end = int(h1), int(h2)
    if not 0 <= start < end <= 24:
        die(f"Кампания «{c['name']}»: часы «{h1}:00-{h2}:00» вне диапазона 0–24")

    first, last = DAY_NUM[d1], DAY_NUM[d2]
    work_days = set(range(first, last + 1)) if first <= last else set(range(first, 8)) | set(range(1, last + 1))

    items = []
    for day in range(1, 8):
        hours = [100 if (day in work_days and start <= h < end) else 0 for h in range(24)]
        items.append(",".join(str(x) for x in [day] + hours))

    return {
        "Schedule": {"Items": items},
        # NO — расписание не сдвигается при переносе рабочих дней на выходные:
        # показов в субботу и воскресенье не будет ни при каких переносах.
        "ConsiderWorkingWeekends": c.get("considerWorkingWeekends", "NO"),
        # В праздничные нерабочие дни показы остановлены — бюджет ограничен,
        # а заявки в праздники обрабатывать некому.
        "HolidaysSchedule": {"SuspendOnHolidays": c.get("suspendOnHolidays", "YES")},
    }


def campaign_body(cfg, cname, start_date):
    c = pick(cfg, cname)
    item = {
        "Name": c["name"],
        "StartDate": start_date,
        "UnifiedCampaign": {"BiddingStrategy": strategy_block(c)},
    }
    tt = time_targeting(c)
    if tt:
        item["TimeTargeting"] = tt
    neg = c.get("negativeKeywords") or []
    if neg:
        item["NegativeKeywords"] = {"Items": neg}
    counters = cfg.get("metrikaCounterIds") or []
    if counters:
        item["UnifiedCampaign"]["CounterIds"] = {"Items": counters}
    utm = cfg.get("utm")
    if utm:
        item["UnifiedCampaign"]["TrackingParams"] = utm.lstrip("?")
    return {"Campaigns": [item]}


def adgroups_body(cfg, cname, campaign_id, region_ids):
    c = pick(cfg, cname)
    items = []
    for g in c.get("groups", []):
        item = {
            "Name": g["name"],
            "CampaignId": campaign_id,
            "RegionIds": region_ids,
            "UnifiedAdGroup": {"OfferRetargeting": "NO"},
        }
        neg = g.get("negativeKeywords") or []
        if neg:
            item["NegativeKeywords"] = {"Items": neg}
        items.append(item)
    return {"AdGroups": items}


def keywords_body(cfg, cname, group_ids):
    """group_ids — словарь «название группы» → AdGroupId.
    Лимит API — не более 1000 объектов на вызов, поэтому вызывающий делит на порции."""
    c = pick(cfg, cname)
    items = []
    for g in c.get("groups", []):
        gid = group_ids.get(g["name"])
        if gid is None:
            die(f"Нет AdGroupId для группы «{g['name']}»")
        bid = g.get("bid")
        for kw in g.get("keywords", []):
            item = {"Keyword": kw, "AdGroupId": gid}
            if bid:
                # «Ставка на поиске, умноженная на 1 000 000. Целое число.
                # Только для ручной стратегии» — yandex.ru/dev/direct/doc/ru/keywords/add
                item["Bid"] = int(round(bid * MICRO))
            items.append(item)
    return {"Keywords": items}


# Лимиты расширений — yandex.ru/dev/direct/doc/ru/sitelinks/add
# (Title ≤ 30, Description ≤ 60) и /ru/adextensions/add (CalloutText ≤ 25).
SITELINK_TITLE_MAX = 30
SITELINK_DESC_MAX = 60
CALLOUT_MAX = 25
AD_EXTENSIONS_PER_AD_MAX = 50


def _first_ad(cfg):
    """Наборы расширений во всех группах одинаковы, поэтому берём первый попавшийся."""
    for c in cfg.get("campaigns", []):
        for g in c.get("groups", []):
            ad = g.get("ad") or {}
            if ad:
                return ad
    die("В файле нет ни одного объявления")


def _extensions_differ(cfg, key):
    """Проверка допущения «набор один на все группы»: иначе один общий набор соврёт."""
    seen = set()
    for c in cfg.get("campaigns", []):
        for g in c.get("groups", []):
            ad = g.get("ad") or {}
            if key in ad:
                seen.add(json.dumps(ad[key], ensure_ascii=False, sort_keys=True))
    return len(seen) > 1


def sitelinks_body(cfg):
    if _extensions_differ(cfg, "sitelinks"):
        die("Наборы быстрых ссылок в группах различаются — общий набор создавать нельзя, "
            "нужен набор на группу (в этом файле такого случая не было).")
    links = _first_ad(cfg).get("sitelinks") or []
    if not links:
        return None
    items = []
    for sl in links:
        title, desc, url = sl.get("title", ""), sl.get("desc", ""), sl.get("url", "")
        if len(title) > SITELINK_TITLE_MAX:
            die(f"Быстрая ссылка «{title}»: заголовок {len(title)} знаков, лимит {SITELINK_TITLE_MAX}")
        if len(desc) > SITELINK_DESC_MAX:
            die(f"Быстрая ссылка «{title}»: описание {len(desc)} знаков, лимит {SITELINK_DESC_MAX}")
        if "{{" in url:
            die(f"Быстрая ссылка «{title}»: в адресе осталась подстановка — нужен --landing")
        # https://домен#anchor формально валиден, но выглядит поломкой; добавляем корень —
        # так же поступает build-campaign.js в withUtm.
        url = re.sub(r"^(https?://[^/#?]+)(#|$)", r"\1/\2", url)
        item = {"Title": title, "Href": url}
        if desc:
            item["Description"] = desc
        items.append(item)
    return {"SitelinksSets": [{"Sitelinks": items}]}


def callouts_body(cfg):
    if _extensions_differ(cfg, "callouts"):
        die("Наборы уточнений в группах различаются — общий набор создавать нельзя.")
    callouts = _first_ad(cfg).get("callouts") or []
    if not callouts:
        return None
    if len(callouts) > AD_EXTENSIONS_PER_AD_MAX:
        die(f"Уточнений {len(callouts)}, в объявление помещается {AD_EXTENSIONS_PER_AD_MAX}")
    items = []
    for text in callouts:
        if len(text) > CALLOUT_MAX:
            die(f"Уточнение «{text}»: {len(text)} знаков, лимит {CALLOUT_MAX}")
        items.append({"Callout": {"CalloutText": text}})
    return {"AdExtensions": items}


def ads_body(cfg, cname, group_ids, sitelink_set_id=None, ad_extension_ids=None):
    c = pick(cfg, cname)
    items = []
    for g in c.get("groups", []):
        gid = group_ids.get(g["name"])
        if gid is None:
            die(f"Нет AdGroupId для группы «{g['name']}»")
        ad = g.get("ad") or {}
        # Корень домена пишем со слэшем: к Href кампания дописывает TrackingParams,
        # и «https://домен?utm=…» выглядит поломкой (так же поступает build-campaign.js).
        href = re.sub(r"^(https?://[^/#?]+)(#|\?|$)", r"\1/\2", g["url"])
        responsive = {
            "Titles": ad.get("titles", []),
            "Texts": ad.get("texts", []),
            "Href": href,
        }
        if ad.get("displayUrl"):
            responsive["DisplayUrlPath"] = ad["displayUrl"]
        # SitelinkSetId и AdExtensionIds допустимы только при наличии Href
        # — yandex.ru/dev/direct/doc/ru/ads/add
        if sitelink_set_id and responsive.get("Href"):
            responsive["SitelinkSetId"] = int(sitelink_set_id)
        if ad_extension_ids and responsive.get("Href"):
            responsive["AdExtensionIds"] = [int(x) for x in ad_extension_ids]
        items.append({"AdGroupId": gid, "ResponsiveAd": responsive})
    return {"Ads": items}


def pick(cfg, cname):
    for c in cfg.get("campaigns", []):
        if c["name"] == cname:
            return c
    die(f"В файле нет кампании «{cname}»")


def main():
    if len(sys.argv) < 4:
        print(
            "Использование: yd-bodies.py <campaign.json> "
            "<campaign|adgroups|keywords|ads|sitelinks|callouts> <имя кампании> [аргументы]",
            file=sys.stderr,
        )
        sys.exit(2)

    path, what, cname = sys.argv[1], sys.argv[2], sys.argv[3]
    rest = sys.argv[4:]
    cfg = json.load(open(path, encoding="utf-8"))

    if what == "campaign":
        start = rest[0] if rest else die("Нужна дата начала: YYYY-MM-DD")
        body = campaign_body(cfg, cname, start)
    elif what == "adgroups":
        if len(rest) < 2:
            die("Нужны CampaignId и список RegionIds через запятую")
        body = adgroups_body(cfg, cname, int(rest[0]), [int(x) for x in rest[1].split(",") if x])
    elif what == "keywords":
        body = keywords_body(cfg, cname, json.loads(rest[0]) if rest else die("Нужен JSON «группа→AdGroupId»"))
    elif what == "ads":
        if not rest:
            die("Нужен JSON «группа→AdGroupId»")
        gmap = json.loads(rest[0])
        set_id = rest[1] if len(rest) > 1 and rest[1] else None
        ext_ids = [x for x in rest[2].split(",") if x] if len(rest) > 2 and rest[2] else None
        body = ads_body(cfg, cname, gmap, set_id, ext_ids)
    elif what == "sitelinks":
        body = sitelinks_body(cfg)
        if body is None:
            die("В файле нет быстрых ссылок")
    elif what == "callouts":
        body = callouts_body(cfg)
        if body is None:
            die("В файле нет уточнений")
    else:
        die(f"Неизвестный шаг: {what}")

    print(json.dumps(body, ensure_ascii=False))


if __name__ == "__main__":
    main()
