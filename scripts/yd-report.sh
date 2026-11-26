#!/usr/bin/env bash
# Отчёты сервиса Reports API Директа. Формат ответа — TSV.
#
# По умолчанию — ПЕСОЧНИЦА. Боевой контур: YD_ENV=production
#
# Использование:
#   ./yd-report.sh queries  <дата-с> <дата-по>   # поисковые запросы (главный отчёт для минусовки)
#   ./yd-report.sh campaigns <дата-с> <дата-по>  # по кампаниям
#   ./yd-report.sh keywords <дата-с> <дата-по>   # по фразам
#   ./yd-report.sh groups   <дата-с> <дата-по>   # по группам
#   ./yd-report.sh placements <дата-с> <дата-по> # по площадкам РСЯ
#
# Даты в формате YYYY-MM-DD. Результат — TSV в stdout, перенаправлять в файл:
#   ./yd-report.sh queries 2026-08-01 2026-08-10 > exports/queries.tsv
#
# Заголовки запроса и режимы (сверено 2026-08-10,
# yandex.ru/dev/direct/doc/ru/headers.md):
#   processingMode: online | offline | auto — режим формирования
#   skipReportHeader / skipColumnHeader / skipReportSummary — убрать служебные строки
#   returnMoneyInMicros: false — деньги в валюте с точностью до двух знаков
#   retryIn (в ответе) — через сколько секунд проверять готовность офлайн-отчёта
#
# Тип отчёта по поисковым запросам — SEARCH_QUERY_PERFORMANCE_REPORT,
# группировка по AdGroupId и Query.

set -euo pipefail

SECRETS="${YD_SECRETS:-${HOME}/.config/yandex-direct/yandex-direct.json}"
YD_ENV="${YD_ENV:-sandbox}"
YD_VERSION="${YD_VERSION:-v501}"

KIND="${1:-}"
DATE_FROM="${2:-}"
DATE_TO="${3:-}"

if [[ -z "$KIND" || -z "$DATE_FROM" || -z "$DATE_TO" ]]; then
  sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi

for d in "$DATE_FROM" "$DATE_TO"; do
  [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "Дата должна быть YYYY-MM-DD, получено: $d" >&2; exit 2; }
done

case "$KIND" in
  queries)
    REPORT_TYPE=SEARCH_QUERY_PERFORMANCE_REPORT
    FIELDS='["CampaignName","AdGroupName","Query","MatchType","Impressions","Clicks","Cost","Conversions","CostPerConversion"]'
    ;;
  campaigns)
    REPORT_TYPE=CAMPAIGN_PERFORMANCE_REPORT
    FIELDS='["CampaignName","Impressions","Clicks","Ctr","Cost","AvgCpc","Conversions","CostPerConversion","ConversionRate"]'
    ;;
  keywords)
    REPORT_TYPE=CUSTOM_REPORT
    FIELDS='["CampaignName","AdGroupName","Criterion","Impressions","Clicks","Ctr","Cost","AvgCpc","Conversions","CostPerConversion"]'
    ;;
  groups)
    REPORT_TYPE=CUSTOM_REPORT
    FIELDS='["CampaignName","AdGroupName","Impressions","Clicks","Ctr","Cost","Conversions","CostPerConversion"]'
    ;;
  placements)
    REPORT_TYPE=CUSTOM_REPORT
    FIELDS='["CampaignName","Placement","Impressions","Clicks","Cost","Conversions","CostPerConversion"]'
    ;;
  *) echo "Неизвестный отчёт: $KIND. Доступны: queries, campaigns, keywords, groups, placements" >&2; exit 2 ;;
esac

case "$YD_ENV" in
  sandbox)    BASE="https://api-sandbox.direct.yandex.com/json/${YD_VERSION}" ;;
  production) BASE="https://api.direct.yandex.com/json/${YD_VERSION}"; echo "── БОЕВОЙ КОНТУР ──" >&2 ;;
  *) echo "YD_ENV должен быть sandbox или production" >&2; exit 2 ;;
esac

[[ -f "$SECRETS" ]] || { echo "Нет файла с токеном: $SECRETS (см. skill/stages/api-access.md)" >&2; exit 3; }
TOKEN=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$SECRETS")
CLIENT_LOGIN="${YD_CLIENT_LOGIN:-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("client_login",""))' "$SECRETS")}"

BODY=$(python3 - "$REPORT_TYPE" "$FIELDS" "$DATE_FROM" "$DATE_TO" "$KIND" <<'PY'
import json, sys
rtype, fields, d1, d2, kind = sys.argv[1:6]
print(json.dumps({
    "params": {
        "SelectionCriteria": {"DateFrom": d1, "DateTo": d2},
        "FieldNames": json.loads(fields),
        "ReportName": f"{kind} {d1}..{d2}",
        "ReportType": rtype,
        "DateRangeType": "CUSTOM_DATE",
        "Format": "TSV",
        "IncludeVAT": "YES",
        "IncludeDiscount": "NO",
    }
}, ensure_ascii=False))
PY
)

HDRS=$(mktemp); OUT=$(mktemp); trap 'rm -f "$HDRS" "$OUT"' EXIT

# Офлайн-режим: отчёт может готовиться не сразу. 200 — готов, 201/202 — ждать
# и повторить через retryIn секунд.
for attempt in $(seq 1 30); do
  CURL_ARGS=(
    -sS --compressed -X POST "$BASE/reports"
    -H "Authorization: Bearer $TOKEN"
    -H "Accept-Language: ru"
    -H "Content-Type: application/json; charset=utf-8"
    -H "processingMode: auto"
    -H "returnMoneyInMicros: false"
    -H "skipReportHeader: true"
    -H "skipReportSummary: true"
    -D "$HDRS" -o "$OUT"
    --data-binary "$BODY"
    --max-time 300
    -w '%{http_code}'
  )
  [[ -n "$CLIENT_LOGIN" ]] && CURL_ARGS+=(-H "Client-Login: $CLIENT_LOGIN")

  CODE=$(curl "${CURL_ARGS[@]}") || { echo "curl не смог выполнить запрос" >&2; exit 4; }

  case "$CODE" in
    200)
      cat "$OUT"
      exit 0
      ;;
    201|202)
      RETRY=$(grep -i '^retryin:' "$HDRS" | tr -d '\r' | cut -d' ' -f2- || true)
      RETRY="${RETRY:-10}"
      QUEUE=$(grep -i '^reportsinqueue:' "$HDRS" | tr -d '\r' | cut -d' ' -f2- || true)
      echo "Отчёт готовится (HTTP $CODE, попытка $attempt, в очереди: ${QUEUE:-?}), ждём ${RETRY}с" >&2
      sleep "$RETRY"
      ;;
    *)
      echo "HTTP $CODE" >&2
      # Reports отдаёт ошибку JSON-ом даже при HTTP 400 — проверено запросом
      # в Песочницу 2026-08-10
      python3 - "$OUT" >&2 <<'PY'
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
try:
    e = json.loads(raw).get('error', {})
except json.JSONDecodeError:
    print(raw); sys.exit(0)
print(f"ОШИБКА API {e.get('error_code')}: {e.get('error_string','')}")
if e.get('error_detail'):
    print(f"  подробности: {e['error_detail']}")
if e.get('request_id'):
    print(f"  request_id: {e['request_id']}")
PY
      exit 1
      ;;
  esac
done

echo "Отчёт не подготовился за 30 попыток" >&2
exit 5
