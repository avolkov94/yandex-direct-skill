#!/usr/bin/env python3
"""Подстановка домена вместо {{LANDING}} — то же, что делает build-campaign.js.

Использование: yd-landing.py <исходный.json> <https://домен> <куда-писать.json>

Домен нормализуется так же, как в build-campaign.js (строка 142): конечный слэш
отбрасывается, потому что в файле пути начинаются со слэша.
"""
import sys


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    src, landing, dst = sys.argv[1], sys.argv[2].rstrip('/'), sys.argv[3]

    if not landing.startswith(('http://', 'https://')):
        sys.exit(f'Домен должен начинаться с http:// или https://, получено: {landing}')

    text = open(src, encoding='utf-8').read()
    if '{{LANDING}}' not in text:
        sys.exit(f'В {src} нет подстановки {{{{LANDING}}}} — флаг --landing не нужен')

    open(dst, 'w', encoding='utf-8').write(text.replace('{{LANDING}}', landing))


if __name__ == '__main__':
    main()
