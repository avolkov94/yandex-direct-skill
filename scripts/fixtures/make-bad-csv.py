#!/usr/bin/env python3
"""Ломает собранный CSV четырьмя способами — для проверки verify-build.mjs.

Использование:
    python3 make-bad-csv.py <исходный.csv> <ломаный.csv>
    node ../verify-build.mjs <каталог с ломаным>

Ожидаемый результат: четыре ошибки и код возврата 1.

Важно: файл читается и пишется с newline='' — иначе Python в текстовом режиме
подменяет CRLF на LF, и проверка переводов строк становится бессмысленной.
На этом я уже один раз попался.
"""

import sys

if len(sys.argv) < 3:
    sys.exit(__doc__)

src, dst = sys.argv[1], sys.argv[2]
text = open(src, encoding='utf-8', newline='').read()
lines = [l for l in text.split('\r\n') if l]

h = lines[0].split('\t')
h[0] = 'ID группы'                      # 1. столбец «только чтение»
h.append('Мой столбец')                 # 2. столбца нет в списке справки
lines[0] = '\t'.join(h)

c = lines[1].split('\t')
c[1] = ''                               # 3. пустое обязательное «Название группы»
lines[1] = '\t'.join(c) + '\tлишнее'    # 4. лишнее поле — ширина не совпадает

open(dst, 'w', encoding='utf-8', newline='').write('\r\n'.join(lines) + '\r\n')
print(f'Ломаный файл записан: {dst} ({len(lines)} строк)')
