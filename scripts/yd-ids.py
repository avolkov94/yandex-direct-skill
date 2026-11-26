#!/usr/bin/env python3
"""Кэш идентификаторов, созданных в аккаунте Директа (наборы быстрых ссылок, уточнения).

Зачем: наборы расширений общие для всех кампаний файла. Без кэша каждый повторный
запуск yd-create.sh создавал бы в аккаунте ещё один набор с тем же текстом.

Использование:
  yd-ids.py get <ids.json> <ключ> <хэш тела>     # печатает id через запятую или пусто
  yd-ids.py put <ids.json> <ключ> <хэш> <id,...> # записывает

Если по ключу уже лежит запись с ДРУГИМ хэшем, get завершается с кодом 3: тексты
расширений изменились, и переиспользовать старый набор нельзя — нужно решение человека,
а не молча созданный дубль.
"""
import json
import os
import sys


def load(path):
    if not os.path.exists(path):
        return {}
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def main():
    if len(sys.argv) < 5:
        sys.exit(__doc__)
    cmd, path, key, digest = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
    data = load(path)

    if cmd == 'get':
        rec = data.get(key)
        if not rec:
            return
        if rec.get('hash') != digest:
            sys.exit(
                f"В {path} по ключу «{key}» лежит набор с другим содержимым.\n"
                f"  записан хэш {rec.get('hash')}, у текущего файла {digest}\n"
                "Тексты расширений изменились. Либо вернуть прежние тексты, либо удалить\n"
                f"эту запись из {path} — тогда будет создан новый набор в аккаунте."
            )
        print(','.join(str(x) for x in rec.get('ids', [])))
        return

    if cmd == 'put':
        if len(sys.argv) < 6:
            sys.exit('put требует список идентификаторов')
        ids = [int(x) for x in sys.argv[5].split(',') if x]
        data[key] = {'hash': digest, 'ids': ids}
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
            f.write('\n')
        print(','.join(str(i) for i in ids))
        return

    sys.exit(f'Неизвестная команда: {cmd}')


if __name__ == '__main__':
    main()
