#!/usr/bin/env bash
# Обёртка к API Яндекс Директа v5/v501.
#
# По умолчанию бьёт в ПЕСОЧНИЦУ. Боевой контур включается только явно:
#   YD_ENV=production ./yd-api.sh ...
#
# Использование:
#   ./yd-api.sh <сервис> <метод> '<json-параметров>'
#   ./yd-api.sh campaigns get '{"SelectionCriteria":{},"FieldNames":["Id","Name","State"]}'
#   ./yd-api.sh --dry-run campaigns get '{}'      # показать запрос и выйти
#
# Переменные окружения:
#   YD_ENV=sandbox|production   контур, по умолчанию sandbox
#   YD_VERSION=v501|v5          версия API, по умолчанию v501 (нужна для ЕПК)
#   YD_CLIENT_LOGIN=<логин>     для клиентских и агентских аккаунтов
#   YD_SECRETS=<путь>           файл с токеном, по умолчанию Mac private-store
#
# Источники (сверено 2026-08-10):
#   боевой endpoint и заголовок Authorization — yandex.ru/dev/direct/doc/dg/concepts/access.html
#   «Для работы с Единой перфоманс-кампанией используется адрес
#    https://api.direct.yandex.com/v501/» — yandex.ru/dev/direct/doc/ru/campaigns/campaigns
#   песочница — yandex.com/dev/direct/doc/en/concepts/sandbox

set -euo pipefail

SECRETS="${YD_SECRETS:-${HOME}/.config/yandex-direct/yandex-direct.json}"
YD_ENV="${YD_ENV:-sandbox}"
YD_VERSION="${YD_VERSION:-v501}"

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; shift; fi

SERVICE="${1:-}"
METHOD="${2:-}"
PARAMS="${3:-{\}}"

if [[ -z "$SERVICE" || -z "$METHOD" ]]; then
  sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi

case "$YD_ENV" in
  sandbox)    BASE="https://api-sandbox.direct.yandex.com/json/${YD_VERSION}" ;;
  production) BASE="https://api.direct.yandex.com/json/${YD_VERSION}" ;;
  *) echo "YD_ENV должен быть sandbox или production, получено: $YD_ENV" >&2; exit 2 ;;
esac

if [[ "$YD_ENV" == "production" ]]; then
  echo "── БОЕВОЙ КОНТУР: $BASE/$SERVICE ($METHOD) ──" >&2
fi

# ── Токен ─────────────────────────────────────────────────────────────────────
if [[ ! -f "$SECRETS" ]]; then
  cat >&2 <<MSG
Нет файла с токеном: $SECRETS

Как получить и безопасно сохранить токен — skill/stages/api-access.md
MSG
  exit 3
fi

if stat -f '%Lp' "$SECRETS" >/dev/null 2>&1; then
  PERMS=$(stat -f '%Lp' "$SECRETS")
else
  PERMS=$(stat -c '%a' "$SECRETS")
fi
if [[ "$PERMS" != "600" ]]; then
  echo "Права на $SECRETS = $PERMS, должно быть 600. Исправить: chmod 600 $SECRETS" >&2
  exit 3
fi

TOKEN=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$SECRETS")
if [[ -z "$TOKEN" ]]; then
  echo "В $SECRETS пустое поле token" >&2
  exit 3
fi

CLIENT_LOGIN="${YD_CLIENT_LOGIN:-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("client_login",""))' "$SECRETS")}"

# ── Тело запроса ──────────────────────────────────────────────────────────────
BODY=$(python3 - "$METHOD" "$PARAMS" <<'PY'
import json, sys
method, params = sys.argv[1], sys.argv[2]
try:
    p = json.loads(params) if params.strip() else {}
except json.JSONDecodeError as e:
    sys.exit(f"Параметры не разбираются как JSON: {e}")
print(json.dumps({"method": method, "params": p}, ensure_ascii=False))
PY
)

if (( DRY_RUN )); then
  echo "POST $BASE/$SERVICE"
  echo "Authorization: Bearer <скрыт>"
  [[ -n "$CLIENT_LOGIN" ]] && echo "Client-Login: $CLIENT_LOGIN"
  echo "Accept-Language: ru"
  echo
  echo "$BODY" | python3 -m json.tool --no-ensure-ascii
  exit 0
fi

# ── Запрос ────────────────────────────────────────────────────────────────────
HDRS=$(mktemp); trap 'rm -f "$HDRS"' EXIT

CURL_ARGS=(
  -sS --compressed
  -X POST "$BASE/$SERVICE"
  -H "Authorization: Bearer $TOKEN"
  -H "Accept-Language: ru"
  -H "Content-Type: application/json; charset=utf-8"
  -D "$HDRS"
  --data-binary "$BODY"
  --max-time 120
  -w '\n%{http_code}'
)
[[ -n "$CLIENT_LOGIN" ]] && CURL_ARGS+=(-H "Client-Login: $CLIENT_LOGIN")

RAW=$(curl "${CURL_ARGS[@]}") || { echo "curl не смог выполнить запрос" >&2; exit 4; }
HTTP_CODE="${RAW##*$'\n'}"
RESPONSE="${RAW%$'\n'*}"

# Остаток баллов — из заголовка Units: израсходовано/осталось/суточный лимит
UNITS=$(grep -i '^units:' "$HDRS" | tr -d '\r' | cut -d' ' -f2- || true)
REQ_ID=$(grep -i '^requestid:' "$HDRS" | tr -d '\r' | cut -d' ' -f2- || true)
[[ -n "$UNITS" ]] && echo "Баллы (израсходовано/осталось/лимит): $UNITS" >&2
[[ -n "$REQ_ID" ]] && echo "RequestId: $REQ_ID" >&2

if [[ "$HTTP_CODE" != "200" ]]; then
  echo "HTTP $HTTP_CODE" >&2
fi

# ── Разбор ошибок ─────────────────────────────────────────────────────────────
# Ответ передаём файлом, а не через stdin: у `python3 -` stdin занят самой
# программой из heredoc, и sys.stdin.read() вернёт пустую строку.
BODYFILE=$(mktemp); trap 'rm -f "$HDRS" "$BODYFILE"' EXIT
printf '%s' "$RESPONSE" > "$BODYFILE"

python3 - "$HTTP_CODE" "$BODYFILE" <<'PY'
import json, sys

http = sys.argv[1]
raw = open(sys.argv[2], encoding='utf-8').read()

try:
    data = json.loads(raw)
except json.JSONDecodeError:
    print(raw)
    sys.exit(0 if http == "200" else 1)

HINTS = {
    # 53 приходит и на отсутствующий, и на недействительный токен —
    # проверено запросом в Песочницу 2026-08-10 (error_detail «Недействительный OAuth-токен»)
    53: "токен не передан или недействителен — истёк, отозван, выдан другому приложению",
    54: "требуется указать логин клиента в заголовке Client-Login",
    55: "неверный токен: истёк, отозван или выдан другому приложению",
    56: "приложение не имеет доступа к API — заявка не одобрена или отклонена",
    58: "нет прав на операцию с этим аккаунтом",
    152: "закончились баллы (units) — запросы блокируются до восстановления",
    506: "приложение не зарегистрировано или ClientID не совпадает",
    1000: "внутренняя ошибка сервиса, имеет смысл повторить запрос",
}

if "error" in data:
    e = data["error"]
    code = e.get("error_code")
    print(f"ОШИБКА API {code}: {e.get('error_string','')}", file=sys.stderr)
    if e.get("error_detail"):
        print(f"  подробности: {e['error_detail']}", file=sys.stderr)
    try:
        hint = HINTS.get(int(code))
    except (TypeError, ValueError):
        hint = None
    if hint:
        print(f"  что это значит: {hint}", file=sys.stderr)
    if e.get("request_id"):
        print(f"  request_id: {e['request_id']}", file=sys.stderr)
    sys.exit(1)

print(json.dumps(data, ensure_ascii=False, indent=2))

# Частичные ошибки: операция прошла не для всех объектов
result = data.get("result", {})
warned = False
for key in ("AddResults", "UpdateResults", "DeleteResults", "SuspendResults", "ResumeResults"):
    for i, item in enumerate(result.get(key, [])):
        for err in item.get("Errors", []) or []:
            print(f"  ✗ {key}[{i}]: {err.get('Code')} {err.get('Message')} {err.get('Details','')}", file=sys.stderr)
            warned = True
        for w in item.get("Warnings", []) or []:
            print(f"  ! {key}[{i}]: {w.get('Code')} {w.get('Message')}", file=sys.stderr)
sys.exit(1 if warned else 0)
PY
