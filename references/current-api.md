# Актуальные точки опоры Яндекс Директа

Проверено: **2026-10-01**. Только официальные страницы Яндекса. Перед денежным
запуском перепроверить записи старше 93 дней.

| Факт, используемый v2 | Официальный источник |
|---|---|
| `Keywords.add` создаёт фразы и автотаргетинг; специальная фраза — `---autotargeting` | https://yandex.ru/dev/direct/doc/ru/keywords/add |
| Современные настройки — `AutotargetingSettings.Categories` и `BrandOptions`; `AutotargetingCategories` устарело | https://yandex.ru/dev/direct/doc/ru/keywords/add |
| На поиске автотаргетинг обязателен; в группе допустим один автотаргетинг | https://yandex.ru/dev/direct/doc/ru/best-practice/auto-targeting |
| Поля автотаргетинга можно перечитать через `Keywords.get` | https://yandex.ru/dev/direct/doc/ru/keywords/get |
| Комбинаторное объявление API имеет 1–7 заголовков и 1–3 текста | https://yandex.ru/dev/direct/doc/ru/ads/get |
| Запуск через API состоит из отдельных операций создания, модерации и запуска; создание не равно запуску | https://yandex.ru/dev/direct/doc/ru/best-practice/launch-campaign |
| ЕПК через API использует endpoint v501 | https://yandex.ru/dev/direct/doc/ru/campaigns/campaigns |
| Автоприменение рекомендаций управляется в интерфейсе кампании | https://yandex.ru/support/direct/ru/campaigns/auto-recommendations |

## Политика при расхождении

Если схема/ответ API расходится с этим файлом, остановить выпуск, сохранить
обезличенный запрос, код/текст ошибки и ссылку на свежую официальную страницу.
Не подгонять payload перебором в production.

## DynamicPlaces при создании ЕПК

Проверка 14.10.2026 по [Campaigns.add](https://yandex.ru/dev/direct/doc/ru/campaigns/add), UnifiedCampaignSearchStrategyAdd → PlacementTypes: DynamicPlaces при add следует SearchResults. Текущий payload search передаёт YES для обоих; network отключает Search через SERVING_OFF. Перед планом запиши явный выбор обоих мест. Для требования «выдача без динамических мест» нужен отдельный ручной маршрут с текущей настройкой и разрешённым save → fresh readback. Наличие get/update поля не доказывает реализованный setter; schema/api-plan не расширены.
