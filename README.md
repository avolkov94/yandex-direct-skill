# Яндекс Директ для Codex

Скилл помогает собрать поисковую кампанию, проверить объявления, подготовить XLSX для Директ Коммандера и провести аудит действующей рекламы.

## Установка

Понадобятся Git, Node.js 20 или новее и npm. В терминале macOS, Linux или WSL выполните команды.

```sh
git clone https://github.com/avolkov94/yandex-direct-skill.git ~/.agents/skills/yandex-direct
cd ~/.agents/skills/yandex-direct
npm ci
npm run preflight
npm run validate:fixture
```

Откройте новый чат Codex и напишите «Используй $yandex-direct и помоги подготовить бриф для новой поисковой кампании».

Для локальной проверки достаточно демонстрационного проекта. Для запросов к рекламному кабинету нужны собственные права доступа. Порядок подключения описан в [инструкции по API](stages/api-access.md).
