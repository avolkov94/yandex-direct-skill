#!/usr/bin/env bash
# Режим А: создание кампаний через API из того же campaign.json, который читают
# check-limits.js и build-campaign.js. Одна структура данных на оба режима.
#
# По умолчанию — ПЕСОЧНИЦА. Боевой контур только явно: YD_ENV=production
#
# Использование:
#   YD_REGION_IDS=<id,...> ./yd-create.sh <campaign.json> [--only <кампания>] \
#       [--start-date YYYY-MM-DD] [--landing https://домен] [--dry-run]
#
# --landing подставляет домен вместо {{LANDING}} на лету, как это делает
# build-campaign.js. Без него файл с подстановками отвергается.
#
# Порядок: кампания → группы → фразы → комбинаторные объявления.
# Объявления НЕ отправляются на модерацию: метод moderate здесь не вызывается,
# это отдельное решение владельца кабинета.
#
# Структуры запросов собирает yd-bodies.py, там же ссылки на страницы справки,
# по которым они сверены (2026-08-10).
#
# --dry-run проходит всю цепочку с подставными ID и печатает все четыре тела
# запросов, ничего не отправляя.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API="$HERE/yd-api.sh"
BODIES="$HERE/yd-bodies.py"

FILE=""; ONLY=""; DRY=0; START_DATE=""; LANDING=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --only) ONLY="$2"; shift 2 ;;
    --start-date) START_DATE="$2"; shift 2 ;;
    --landing) LANDING="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -*) echo "Неизвестный флаг: $1" >&2; exit 2 ;;
    *) FILE="$1"; shift ;;
  esac
done

if [[ -z "$FILE" ]]; then
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi
[[ -f "$FILE" ]] || { echo "Нет файла: $FILE" >&2; exit 2; }

if [[ -z "$START_DATE" ]]; then
  # StartDate — обязательное поле CampaignAddItem. По умолчанию сегодня.
  START_DATE=$(date +%F)
fi

echo "── Проверка файла перед созданием ──"
node "$HERE/validate-campaign.js" "$FILE" || { echo "Файл не прошёл валидацию, создание отменено." >&2; exit 1; }

IDS_FILE="$(cd "$(dirname "$FILE")" && pwd)/api-ids.json"

# --landing: подставляем домен во временную копию, исходник с {{LANDING}} не трогаем.
if [[ -n "$LANDING" ]]; then
  LIVE_FILE=$(mktemp -t yd-create-XXXXXX.json)
  trap 'rm -f "$LIVE_FILE"' EXIT
  python3 "$HERE/yd-landing.py" "$FILE" "$LANDING" "$LIVE_FILE" || exit 2
  FILE="$LIVE_FILE"
  echo "--landing: {{LANDING}} → $LANDING"
fi

if grep -q '{{' "$FILE"; then
  echo "В файле остались подстановки {{…}} — заменить на реальные адреса." >&2
  exit 2
fi

REGION_IDS="${YD_REGION_IDS:-}"
if [[ -z "$REGION_IDS" ]]; then
  cat >&2 <<'MSG'
Не задан YD_REGION_IDS — числовые идентификаторы регионов показа.
RegionIds в AdGroupAddItem обязателен и должен содержать хотя бы один элемент.
Узнать идентификаторы:
  ./yd-api.sh dictionaries get '{"DictionaryNames":["GeoRegions"]}'
Пример: YD_REGION_IDS=39 ./yd-create.sh campaign.json
MSG
  exit 2
fi

mapfile -t CAMPAIGNS < <(python3 -c '
import json, sys
for c in json.load(open(sys.argv[1], encoding="utf-8")).get("campaigns", []):
    print(c["name"])
' "$FILE")

# Вызов API: в dry-run печатаем тело, в обычном режиме отправляем и достаём ID
call() {  # call <сервис> <метод> <тело> ; печатает ответ в stdout
  local service="$1" method="$2" body="$3"
  if (( DRY )); then
    "$API" --dry-run "$service" "$method" "$body"
  else
    "$API" "$service" "$method" "$body"
  fi
}

OVERALL=0

# ── шаг 0: расширения ─────────────────────────────────────────────────────────
# Наборы быстрых ссылок и уточнений общие для всех кампаний файла, поэтому создаются
# один раз, а идентификаторы кэшируются в api-ids.json рядом с файлом кампании.
IDS="$HERE/yd-ids.py"
SITELINK_SET_ID=""; CALLOUT_IDS=""

extract_ids() {  # читает ответ *.add из stdin, печатает Id через запятую
  python3 -c '
import json, sys
d = json.load(sys.stdin)
ids = [r.get("Id") for r in d.get("result", {}).get("AddResults", []) if r.get("Id")]
print(",".join(str(i) for i in ids))
'
}

SL_BODY=$(python3 "$BODIES" "$FILE" sitelinks - 2>/dev/null) || SL_BODY=""
if [[ -n "$SL_BODY" ]]; then
  SL_HASH=$(printf '%s' "$SL_BODY" | sha256sum | cut -c1-16)
  SITELINK_SET_ID=$(python3 "$IDS" get "$IDS_FILE" sitelinkSet "$SL_HASH") || exit 3
  if [[ -z "$SITELINK_SET_ID" ]]; then
    echo "── шаг 0a: sitelinks.add (набор быстрых ссылок)"
    OUT=$(call sitelinks add "$SL_BODY") || { echo "Набор быстрых ссылок не создан." >&2; exit 1; }
    echo "$OUT"
    if (( DRY )); then
      SITELINK_SET_ID=3000000001
      echo "(dry-run: подставной SitelinkSetId=$SITELINK_SET_ID, в кэш не пишем)"
    else
      SITELINK_SET_ID=$(echo "$OUT" | extract_ids)
      [[ -n "$SITELINK_SET_ID" ]] || { echo "В ответе sitelinks.add нет Id." >&2; exit 1; }
      python3 "$IDS" put "$IDS_FILE" sitelinkSet "$SL_HASH" "$SITELINK_SET_ID" >/dev/null
    fi
  else
    echo "── шаг 0a: набор быстрых ссылок уже создан, SitelinkSetId=$SITELINK_SET_ID"
  fi
fi

CO_BODY=$(python3 "$BODIES" "$FILE" callouts - 2>/dev/null) || CO_BODY=""
if [[ -n "$CO_BODY" ]]; then
  CO_HASH=$(printf '%s' "$CO_BODY" | sha256sum | cut -c1-16)
  CALLOUT_IDS=$(python3 "$IDS" get "$IDS_FILE" callouts "$CO_HASH") || exit 3
  if [[ -z "$CALLOUT_IDS" ]]; then
    echo "── шаг 0b: adextensions.add (уточнения)"
    OUT=$(call adextensions add "$CO_BODY") || { echo "Уточнения не созданы." >&2; exit 1; }
    echo "$OUT"
    if (( DRY )); then
      CALLOUT_IDS="3100000001,3100000002,3100000003,3100000004"
      echo "(dry-run: подставные AdExtensionIds=$CALLOUT_IDS, в кэш не пишем)"
    else
      CALLOUT_IDS=$(echo "$OUT" | extract_ids)
      [[ -n "$CALLOUT_IDS" ]] || { echo "В ответе adextensions.add нет Id." >&2; exit 1; }
      python3 "$IDS" put "$IDS_FILE" callouts "$CO_HASH" "$CALLOUT_IDS" >/dev/null
    fi
  else
    echo "── шаг 0b: уточнения уже созданы, AdExtensionIds=$CALLOUT_IDS"
  fi
fi

for CNAME in "${CAMPAIGNS[@]}"; do
  [[ -n "$ONLY" && "$CNAME" != "$ONLY" ]] && continue

  BLOCKED=$(python3 -c '
import json, sys
c=[x for x in json.load(open(sys.argv[1], encoding="utf-8"))["campaigns"] if x["name"]==sys.argv[2]][0]
print(c.get("blockedBy",""))
' "$FILE" "$CNAME")
  if [[ -n "$BLOCKED" ]]; then
    echo "ПРОПУСК «$CNAME»: помечена как заблокированная — $BLOCKED" >&2
    continue
  fi

  echo
  echo "═══ Кампания «$CNAME» ═══"

  # ── 1. Кампания ────────────────────────────────────────────────────────────
  echo "── шаг 1: campaigns.add"
  CAMPAIGN_BODY=$(python3 "$BODIES" "$FILE" campaign "$CNAME" "$START_DATE") || { OVERALL=1; continue; }
  OUT=$(call campaigns add "$CAMPAIGN_BODY") || { echo "Кампания не создана." >&2; OVERALL=1; continue; }
  echo "$OUT"

  if (( DRY )); then
    CAMPAIGN_ID=1000000001
    echo "(dry-run: дальше идём с подставным CampaignId=$CAMPAIGN_ID)"
  else
    CAMPAIGN_ID=$(echo "$OUT" | python3 -c '
import json, sys
d=json.load(sys.stdin)
ids=[r.get("Id") for r in d.get("result",{}).get("AddResults",[]) if r.get("Id")]
print(ids[0] if ids else "")
') || CAMPAIGN_ID=""
    [[ -n "$CAMPAIGN_ID" ]] || { echo "В ответе нет Id кампании." >&2; OVERALL=1; continue; }
    echo "CampaignId=$CAMPAIGN_ID"
  fi

  # ── 2. Группы ──────────────────────────────────────────────────────────────
  echo "── шаг 2: adgroups.add"
  AG_BODY=$(python3 "$BODIES" "$FILE" adgroups "$CNAME" "$CAMPAIGN_ID" "$REGION_IDS") || { OVERALL=1; continue; }
  OUT=$(call adgroups add "$AG_BODY") || { echo "Группы не созданы." >&2; OVERALL=1; continue; }
  echo "$OUT"

  if (( DRY )); then
    GROUP_MAP=$(python3 "$HERE/yd-map-groups.py" "$FILE" "$CNAME" --fake)
  else
    GROUP_MAP=$(echo "$OUT" | python3 "$HERE/yd-map-groups.py" "$FILE" "$CNAME") \
      || { echo "Не удалось сопоставить группы с ответом." >&2; OVERALL=1; continue; }
  fi
  echo "AdGroupId по группам: $GROUP_MAP"

  # ── 3. Фразы ───────────────────────────────────────────────────────────────
  # Лимит API — не более 1000 объектов на вызов, поэтому режем на порции.
  echo "── шаг 3: keywords.add"
  KW_BODY=$(python3 "$BODIES" "$FILE" keywords "$CNAME" "$GROUP_MAP") || { OVERALL=1; continue; }
  TOTAL=$(echo "$KW_BODY" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["Keywords"]))')
  if (( TOTAL > 1000 )); then
    echo "Фраз $TOTAL, режу на порции по 1000"
    for OFFSET in $(seq 0 1000 $((TOTAL - 1))); do
      CHUNK=$(echo "$KW_BODY" | python3 -c "
import json,sys
d=json.load(sys.stdin)['Keywords'][$OFFSET:$OFFSET+1000]
print(json.dumps({'Keywords': d}, ensure_ascii=False))
")
      call keywords add "$CHUNK" || { echo "Порция фраз не загрузилась." >&2; OVERALL=1; }
    done
  else
    call keywords add "$KW_BODY" || { echo "Фразы не загрузились." >&2; OVERALL=1; }
  fi

  # ── 4. Комбинаторные объявления ────────────────────────────────────────────
  echo "── шаг 4: ads.add (ResponsiveAd)"
  ADS_BODY=$(python3 "$BODIES" "$FILE" ads "$CNAME" "$GROUP_MAP" "$SITELINK_SET_ID" "$CALLOUT_IDS") || { OVERALL=1; continue; }
  call ads add "$ADS_BODY" || { echo "Объявления не созданы." >&2; OVERALL=1; }

  echo "── кампания «$CNAME» собрана. На модерацию НЕ отправлена."
done

cat <<'MSG'

── Что дальше ──
Объявления созданы, но на модерацию не отправлены. Отправка — отдельное решение:
  ./yd-api.sh ads moderate '{"SelectionCriteria":{"Ids":[<id>]}}'
Правило проекта: только после явного «да» владельца кабинета.

Структуры запросов сверены со справкой, но НЕ проверены живым ответом API.
Первый реальный прогон делать в Песочнице (по умолчанию) и сверять ошибки
по полям: справка описывает поля, а какие из них Директ потребует в конкретной
конфигурации, показывает только ответ.
MSG

exit $OVERALL
