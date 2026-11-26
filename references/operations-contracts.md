# Локальные команды ведения

Пути в командах — файлы рабочего каталога клиента; команды запускаются из каталога
скилла. Даты, ID и evidence в примерах синтетические: заменять фактическими.
Команды не обращаются в сеть и не подтверждают достоверность первичного источника.

## Точечная правка

`before.json` и `after.json` имеют одинаковую структуру. `entities` содержит
кампании и затронутые группы/объявления/ключи, ключ объекта — `type:id`.
Контрольные поля кампании обязательны, остальные доступные настройки также
включай в fields. Неизвестное обязательное поле требует дочитать кабинет, а не
подставить false/0/пустой список. Неприменимую настройку можно явно описать
строкой `not_applicable` с обоснованием в исходном evidence.

```json
{
  "accountLogin": "example-account",
  "counterIds": [123],
  "capturedAt": "2026-10-13T10:00:00+03:00",
  "evidence": "runs/example/before-export.json",
  "entities": {
    "campaign:456": {
      "type": "campaign", "id": 456, "campaignId": 456,
      "fields": {
        "budget": {"weekly": 5000, "currency": "RUB"},
        "strategy": {"type": "maximum_conversions", "targetCPA": 500},
        "goals": [789], "schedule": "24/7 Europe/Moscow",
        "status": "paused", "regions": [39], "placements": ["search"],
        "autoRecommendations": false, "negativeKeywords": ["вакансии"]
      }
    }
  }
}
```

`request.json`:

```json
{
  "accountLogin": "example-account", "owner": "Владелец",
  "reason": "Подтверждённые нецелевые запросы: ссылка на query-diagnosis.csv",
  "changes": [{"entityKey": "campaign:456", "field": "negativeKeywords",
    "value": ["вакансии", "резюме"]}]
}
```

```bash
node scripts/yd.mjs change-plan before.json --request request.json --out change-plan.json
node scripts/yd.mjs change-verify before.json --plan change-plan.json --after after.json --out verification.json
```

План содержит old/new значения (`before`/`after`), accountLogin, counterIds,
beforeHash и planHash. Меняется только явно указанное верхнеуровневое поле fields;
объекты и массивы внутри него передаются целиком и просматриваются в diff.
`change-verify` возвращает exit 1 при расхождении; совпадение даёт
`snapshot_matches_plan`. Порядок массивов значим: серверную нормализацию разбирай
по фактическому смыслу, а не отключением проверки. Снимок before должен быть не
старше 24 часов на момент создания плана; непосредственно перед записью его
актуальность всё равно проверяется повторным чтением.

Проверка охватывает переданные объекты/поля. Она не обнаружит скрытые настройки,
которые не были прочитаны, и не доказывает, что изменение выполнил именно агент.
Полный маршрут — [existing-campaign.md](../stages/existing-campaign.md).

## Офлайн-свидетельства

`offline-evidence.json` сначала содержит только batch:

```json
{
  "batch": {
    "counterId": 123, "batchId": "example-2026-10-13",
    "preparedAt": "2026-10-13T10:00:00+03:00",
    "evidence": "private/crm-export-reference",
    "events": [{
      "id": "crm-event-1", "stage": "qualified_lead", "target": "qualified_lead",
      "dateTime": 1791800000,
      "identifier": {"type": "ClientId", "value": "1234567890123456789"},
      "evidence": "private/confirmed-event-reference"
    }]
  }
}
```

`stage`: qualified_lead/appointment/visit/sale. Для подтверждённого дохода можно
добавить price и currency; currency — код из текущего официального списка валют.
Внутренние имена ClientId/UserId/Yclid/PurchaseId — это не заголовки готового CSV.
CSV формируется отдельно по справке Метрики, проверяется до разрешённой отправки.
Скрипт проверяет структуру, даты и дубли внутри пакета, но не создаёт CSV/цели.

```bash
node scripts/yd.mjs offline-verify offline-evidence.json --out offline-check.json
```

Из результата возьми batchHash. Только после фактической загрузки добавь receipt:

```json
{
  "counterId": 123, "batchHash": "SHA256 из offline-check.json",
  "uploadId": "фактический ID квитанции",
  "uploadedAt": "2026-10-13T10:10:00+03:00",
  "processingStatus": "processed", "evidence": "private/upload-receipt.json"
}
```

processingStatus — pending/processed/failed; для failed нужен reason.
После чтения отчёта Метрики добавь matching:

```json
{
  "counterId": 123, "batchHash": "тот же SHA256",
  "checkedAt": "2026-10-13T13:20:00+03:00",
  "evidence": "private/metrika-offline-export.csv",
  "rows": [{"eventId": "crm-event-1", "status": "matched"}]
}
```

Для каждого eventId нужен ровно один статус matched/unmatched/pending.
Для unmatched/pending обязателен reason. События, квитанция и отчёт должны
относиться к одному счётчику и hash пакета; изменение batch требует новой сверки.
Сопоставление eventId со строкой отчёта агент проверяет по исходному
идентификатору/цели/времени, а не по позиции строки.

Результат: prepared → uploaded_pending → processed_unverified → matched либо
partially_matched/unmatched/matching_pending. failed — ошибка обработки.
Ни один локальный статус не доказывает выбор цели для оптимизации в Директе.
Для отчёта передай batch/receipt/matching как performance.offlineConversionEvidence;
полный пакет с идентификаторами остаётся в закрытом каталоге, в metrics попадают
только hash, счётчик, статусы и количества. Повторные загрузки между пакетами
проверяются по журналу; повтор команды проверки ничего не отправляет.
