# PinBoard Downloader MVP

Минимальное консольное приложение на Python для выгрузки одной доски Pinterest через официальный Pinterest API v5 и OAuth.

## Быстрый путь без Developer App

Если не хочется проходить Pinterest Developers, можно использовать неофициальный сценарий через браузерную автоматизацию:

- скрипт открывает Pinterest в Edge
- при первом запуске даёт войти вручную в браузере
- потом сохраняет локальную сессию в `.session/`
- сначала быстро забирает всё, что Pinterest отдаёт через board feed
- если feed отдаёт меньше, чем сама доска заявляет по `pin_count`, автоматически запускает медленный fallback только для недостающего хвоста
- пропускает уже скачанные `pin_id` при `--resume-dir` и докачивает только новые медиа

Запуск:

```powershell
npm install
node board_downloader.js --board-url "https://www.pinterest.com/username/board-name/"
```

Интерактивный список досок по профилю:

```powershell
node board_downloader.js --profile-url "https://www.pinterest.com/username/"
```

Поведение интерактивного режима:

- сначала показывает все найденные доски профиля и количество пинов
- затем просит ввести номер одной или нескольких досок
- если просто нажать Enter, начинает скачивание всех найденных досок

Сборка zip:

```powershell
node board_downloader.js --board-url "https://www.pinterest.com/username/board-name/" --zip
```

Ограничения этого режима:

- это неофициальный способ, он более хрупкий
- DOM Pinterest может измениться и сломать парсинг
- для первого запуска нужен ручной вход в браузере
- если Pinterest покажет антибот-проверку или капчу, её нужно пройти вручную
- этот сценарий лучше работает от прямого URL доски, чем от имени доски

## Что умеет

- проходит OAuth-авторизацию через браузер и локальный callback `http://localhost:...`
- получает список доступных досок
- выбирает доску по `--board-id` или точному имени `--board`
- постранично получает все пины выбранной доски
- скачивает доступные медиа каждого пина в локальную папку
- сохраняет `metadata.json`
- по флагу `--zip` собирает `.zip`

## Что важно про официальный API

- Официального endpoint'а вида "скачать доску архивом одним вызовом" нет. MVP делает это сам: получает все пины и собирает локальную структуру.
- Базовый сценарий досок и пинов опирается на:
  - `POST /v5/oauth/token`
  - `GET /v5/boards`
  - `GET /v5/boards/{board_id}/pins`
  - `GET /v5/pins/{pin_id}` как fallback, если в листинге пинов не хватает медиа-полей
- Для публичных/обычных досок достаточно `boards:read,pins:read`.
- Для secret boards обычно понадобятся дополнительные scope'ы `boards:read_secret,pins:read_secret`. Их можно задать через `PINTEREST_SCOPES`.
- Для видео есть ограничение API: в схеме Pinterest `video_url` помечен как field, который доступен не всем приложениям. В таких случаях приложение сохраняет cover image, если он есть, и фиксирует это в `metadata.json`.

## Подготовка

1. Нужен Python 3.11+.
2. Создайте Pinterest app в developer dashboard и добавьте redirect URI:

   `http://localhost:8085/`

3. Скопируйте `.env.example` в `.env` и заполните значения.

## Конфигурация

Пример `.env`:

```env
PINTEREST_APP_ID=your_app_id
PINTEREST_APP_SECRET=your_app_secret
REDIRECT_URI=http://localhost:8085/
PINTEREST_SCOPES=boards:read,pins:read
```

Если хотите видеть secret boards и у приложения есть такой доступ, используйте:

```env
PINTEREST_SCOPES=boards:read,pins:read,boards:read_secret,pins:read_secret
```

## Запуск

Список доступных досок:

```powershell
python main.py --list-boards
```

Скачать доску по имени:

```powershell
python main.py --board "My Board"
```

Скачать доску по id:

```powershell
python main.py --board-id "1234567890"
```

Скачать и сразу собрать zip:

```powershell
python main.py --board "My Board" --zip
```

## Результат

После завершения приложение создаёт структуру:

```text
exports/
  my-board_1234567890_YYYYMMDD_HHMMSS/
    media/
      0001_...
      0002_...
    metadata.json
```

В конце CLI выводит:

- сколько пинов найдено
- сколько файлов скачано
- сколько пропущено/упало
- путь к папке или zip-архиву

## Проверка

```powershell
python -m py_compile main.py
python main.py --help
```

## Ограничения и риски

- Нельзя скачать доску "архивом" одной командой API: Pinterest такого endpoint'а не даёт.
- Если у app нет нужных scope'ов или trial access, OAuth/API вернёт ошибку.
- Для secret boards нужны secret scope'ы.
- Для части видео официальный API может не вернуть прямой `video_url`.
- Приложение не использует scraping, HTML-парсинг или эмуляцию браузера Pinterest.
