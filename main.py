import argparse
import base64
import json
import mimetypes
import os
import secrets
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


API_BASE_URL = "https://api.pinterest.com/v5"
AUTH_BASE_URL = "https://www.pinterest.com/oauth/"
DEFAULT_REDIRECT_URI = "http://localhost:8085/"
DEFAULT_SCOPES = "boards:read,pins:read"
USER_AGENT = "pinboard-downloader-mvp/1.0"
RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}
DEFAULT_PAGE_SIZE = 100
DEFAULT_TIMEOUT = 30
DEFAULT_MAX_ATTEMPTS = 4


class AppError(Exception):
    pass


def load_dotenv(env_path: Path) -> None:
    if not env_path.exists():
        return

    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("'").strip('"')
        os.environ.setdefault(key, value)


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def ensure_directory(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def slugify(value: str) -> str:
    cleaned = "".join(ch.lower() if ch.isalnum() else "-" for ch in value)
    collapsed = "-".join(part for part in cleaned.split("-") if part)
    return collapsed or "board"


def normalize_scopes(value: str) -> str:
    parts = []
    for chunk in value.replace(" ", ",").split(","):
        item = chunk.strip()
        if item and item not in parts:
            parts.append(item)
    return ",".join(parts)


def parse_json_bytes(payload: bytes) -> dict:
    if not payload:
        return {}
    return json.loads(payload.decode("utf-8"))


def build_pinterest_pin_url(pin_id: str) -> str:
    return f"https://www.pinterest.com/pin/{pin_id}/"


def read_json_file(path: Path) -> dict:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def write_json_file(path: Path, payload: dict) -> None:
    ensure_directory(path.parent)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def request_with_retries(
    request: urllib.request.Request,
    timeout: int = DEFAULT_TIMEOUT,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
):
    last_error = None

    for attempt in range(1, max_attempts + 1):
        try:
            return urllib.request.urlopen(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            last_error = error
            if error.code not in RETRYABLE_STATUS_CODES or attempt == max_attempts:
                raise
            retry_after = error.headers.get("Retry-After")
            delay = float(retry_after) if retry_after and retry_after.isdigit() else min(2 ** (attempt - 1), 8)
            time.sleep(delay)
        except urllib.error.URLError as error:
            last_error = error
            if attempt == max_attempts:
                raise
            time.sleep(min(2 ** (attempt - 1), 8))

    raise AppError(f"Request failed after retries: {last_error}")


class OAuthCallbackServer:
    def __init__(self, redirect_uri: str):
        parsed = urllib.parse.urlparse(redirect_uri)
        if parsed.scheme != "http":
            raise AppError("REDIRECT_URI must use http:// for the local callback server.")
        if parsed.hostname not in {"localhost", "127.0.0.1"}:
            raise AppError("REDIRECT_URI host must be localhost or 127.0.0.1.")
        if not parsed.port:
            raise AppError("REDIRECT_URI must include an explicit port, for example http://localhost:8085/.")

        self._host = parsed.hostname
        self._port = parsed.port
        self._path = parsed.path or "/"
        self.result = {}

    def wait_for_code(self, timeout_seconds: int = 180) -> dict:
        server = self._build_server()
        deadline = time.time() + timeout_seconds

        with server:
            server.timeout = 1
            while time.time() < deadline and not self.result:
                server.handle_request()

        if not self.result:
            raise AppError("Timed out waiting for the Pinterest OAuth callback.")
        return self.result

    def _build_server(self) -> HTTPServer:
        callback_state = self

        class CallbackHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != callback_state._path:
                    self.send_response(404)
                    self.end_headers()
                    return

                query = urllib.parse.parse_qs(parsed.query)
                callback_state.result = {key: values[0] for key, values in query.items()}

                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(
                    b"<html><body><h2>Authorization received.</h2><p>You can close this window and return to the terminal.</p></body></html>"
                )

            def log_message(self, format, *args):
                return

        return HTTPServer((self._host, self._port), CallbackHandler)


class OAuthTokenManager:
    def __init__(self, app_id: str, app_secret: str, redirect_uri: str, scopes: str, token_path: Path):
        self.app_id = app_id
        self.app_secret = app_secret
        self.redirect_uri = redirect_uri
        self.scopes = normalize_scopes(scopes)
        self.token_path = token_path

    def get_access_token(self) -> str:
        token = self._load_token()
        if token and self._token_is_usable(token):
            return token["access_token"]

        if token and token.get("refresh_token"):
            refreshed = self.refresh_token(token["refresh_token"])
            return refreshed["access_token"]

        authorized = self.authorize_user()
        return authorized["access_token"]

    def refresh_access_token_if_possible(self) -> bool:
        token = self._load_token()
        refresh_token = token.get("refresh_token")
        if not refresh_token:
            return False
        self.refresh_token(refresh_token)
        return True

    def authorize_user(self) -> dict:
        state = secrets.token_urlsafe(24)
        server = OAuthCallbackServer(self.redirect_uri)
        auth_url = self._build_authorization_url(state)

        print("Opening Pinterest authorization page in your browser...")
        opened = webbrowser.open(auth_url)
        if not opened:
            print("Open this URL manually to continue authorization:")
            print(auth_url)

        callback = server.wait_for_code()
        if callback.get("state") != state:
            raise AppError("OAuth state mismatch. Please try again.")
        if "error" in callback:
            raise AppError(f"Pinterest OAuth returned an error: {callback['error']}")
        code = callback.get("code")
        if not code:
            raise AppError("Pinterest OAuth callback did not include an authorization code.")

        token = self._exchange_code(code)
        self._save_token(token)
        return token

    def refresh_token(self, refresh_token: str) -> dict:
        payload = {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        }
        token = self._post_token(payload)
        if "refresh_token" not in token:
            token["refresh_token"] = refresh_token
        self._save_token(token)
        return token

    def _build_authorization_url(self, state: str) -> str:
        query = urllib.parse.urlencode(
            {
                "consumer_id": self.app_id,
                "redirect_uri": self.redirect_uri,
                "response_type": "code",
                "scope": self.scopes,
                "state": state,
            }
        )
        return f"{AUTH_BASE_URL}?{query}"

    def _exchange_code(self, code: str) -> dict:
        payload = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": self.redirect_uri,
        }
        return self._post_token(payload)

    def _post_token(self, payload: dict) -> dict:
        encoded = urllib.parse.urlencode(payload).encode("utf-8")
        basic_token = base64.b64encode(f"{self.app_id}:{self.app_secret}".encode("utf-8")).decode("ascii")
        request = urllib.request.Request(
            f"{API_BASE_URL}/oauth/token",
            data=encoded,
            method="POST",
            headers={
                "Authorization": f"Basic {basic_token}",
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept": "application/json",
                "User-Agent": USER_AGENT,
            },
        )

        try:
            with request_with_retries(request) as response:
                token = parse_json_bytes(response.read())
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")
            raise AppError(f"Pinterest token request failed with HTTP {error.code}: {detail}") from error

        token["issued_at"] = now_utc().isoformat()
        expires_in = token.get("expires_in")
        if expires_in is not None:
            token["expires_at"] = (now_utc() + timedelta(seconds=int(expires_in) - 120)).isoformat()
        token["scopes"] = token.get("scope", self.scopes)
        return token

    def _load_token(self) -> dict:
        return read_json_file(self.token_path)

    def _save_token(self, token: dict) -> None:
        payload = {
            "access_token": token.get("access_token"),
            "refresh_token": token.get("refresh_token"),
            "expires_in": token.get("expires_in"),
            "expires_at": token.get("expires_at"),
            "issued_at": token.get("issued_at"),
            "scope": token.get("scope"),
            "scopes": token.get("scopes"),
            "token_type": token.get("token_type"),
        }
        write_json_file(self.token_path, payload)

    def _token_is_usable(self, token: dict) -> bool:
        access_token = token.get("access_token")
        if not access_token:
            return False
        expires_at = token.get("expires_at")
        if not expires_at:
            return True
        try:
            expiry = datetime.fromisoformat(expires_at)
        except ValueError:
            return True
        return expiry > now_utc()


class PinterestApiClient:
    def __init__(self, token_manager: OAuthTokenManager, request_delay: float):
        self.token_manager = token_manager
        self.request_delay = request_delay

    def get_json(self, path: str, params: dict | None = None, retry_on_401: bool = True) -> dict:
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        access_token = self.token_manager.get_access_token()
        request = urllib.request.Request(
            f"{API_BASE_URL}{path}{query}",
            headers={
                "Authorization": f"Bearer {access_token}",
                "Accept": "application/json",
                "User-Agent": USER_AGENT,
            },
        )

        try:
            with request_with_retries(request) as response:
                payload = parse_json_bytes(response.read())
        except urllib.error.HTTPError as error:
            if error.code == 401 and retry_on_401 and self.token_manager.refresh_access_token_if_possible():
                return self.get_json(path, params=params, retry_on_401=False)
            detail = error.read().decode("utf-8", errors="replace")
            raise AppError(f"Pinterest API request failed for {path} with HTTP {error.code}: {detail}") from error

        if self.request_delay > 0:
            time.sleep(self.request_delay)
        return payload

    def list_boards(self, page_size: int) -> list[dict]:
        return self._paginate("/boards", page_size=page_size)

    def get_board(self, board_id: str) -> dict:
        return self.get_json(f"/boards/{board_id}")

    def list_board_pins(self, board_id: str, page_size: int) -> list[dict]:
        return self._paginate(f"/boards/{board_id}/pins", page_size=page_size)

    def get_pin(self, pin_id: str) -> dict:
        return self.get_json(f"/pins/{pin_id}")

    def _paginate(self, path: str, page_size: int) -> list[dict]:
        items = []
        bookmark = None

        while True:
            params = {"page_size": page_size}
            if bookmark:
                params["bookmark"] = bookmark
            page = self.get_json(path, params=params)
            items.extend(page.get("items", []))
            bookmark = page.get("bookmark")
            if not bookmark:
                break

        return items


def get_best_image_url(images: dict | None) -> str | None:
    if not isinstance(images, dict):
        return None

    best_url = None
    best_area = -1
    for value in images.values():
        if not isinstance(value, dict):
            continue
        url = value.get("url")
        if not url:
            continue
        width = int(value.get("width") or 0)
        height = int(value.get("height") or 0)
        area = width * height
        if area > best_area:
            best_area = area
            best_url = url

    return best_url


def extract_media_candidates(pin: dict) -> list[dict]:
    media = pin.get("media") or {}
    media_type = media.get("media_type")
    candidates = []

    if media_type == "image" or (not media_type and media.get("images")):
        image_url = get_best_image_url(media.get("images"))
        if image_url:
            candidates.append({"kind": "image", "url": image_url, "index": 1})
        return candidates

    if media_type == "video":
        if media.get("video_url"):
            candidates.append({"kind": "video", "url": media["video_url"], "index": 1})
        elif media.get("cover_image_url"):
            candidates.append({"kind": "video_cover", "url": media["cover_image_url"], "index": 1})
        else:
            image_url = get_best_image_url(media.get("images"))
            if image_url:
                candidates.append({"kind": "video_cover", "url": image_url, "index": 1})
        return candidates

    if media_type == "multiple_images":
        for index, item in enumerate(media.get("items") or [], start=1):
            image_url = get_best_image_url(item.get("images"))
            if image_url:
                candidates.append({"kind": "image", "url": image_url, "index": index})
        return candidates

    if media_type in {"multiple_videos", "multiple_mixed"}:
        for index, item in enumerate(media.get("items") or [], start=1):
            video_url = item.get("video_url")
            if video_url:
                candidates.append({"kind": "video", "url": video_url, "index": index})
                continue
            cover_image = item.get("cover_image_url") or get_best_image_url(item.get("images"))
            if cover_image:
                kind = "video_cover" if item.get("item_type") == "video" or item.get("video_url") else "image"
                candidates.append({"kind": kind, "url": cover_image, "index": index})
        return candidates

    return candidates


def guess_extension(url: str, content_type: str | None = None) -> str:
    parsed = urllib.parse.urlparse(url)
    ext = Path(parsed.path).suffix
    if ext:
        return ext
    if content_type:
        guessed = mimetypes.guess_extension(content_type.split(";")[0].strip())
        if guessed:
            return guessed
    return ".bin"


def download_media(url: str, target_stem: Path) -> Path:
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
        },
    )

    try:
        with request_with_retries(request, timeout=60) as response:
            content_type = response.headers.get("Content-Type")
            extension = guess_extension(url, content_type)
            final_path = target_stem.with_suffix(extension)
            temp_path = target_stem.with_suffix(".part")
            with temp_path.open("wb") as output:
                shutil.copyfileobj(response, output)
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise AppError(f"Media download failed with HTTP {error.code}: {detail}") from error
    except urllib.error.URLError as error:
        raise AppError(f"Media download failed: {error.reason}") from error

    temp_path.replace(final_path)
    return final_path


def resolve_board(api_client: PinterestApiClient, board_name: str | None, board_id: str | None, page_size: int) -> dict:
    if board_id:
        return api_client.get_board(board_id)

    boards = api_client.list_boards(page_size=page_size)
    if not board_name:
        raise AppError("Provide either --board or --board-id, or use --list-boards.")

    normalized = board_name.strip().lower()
    matches = [board for board in boards if str(board.get("name", "")).strip().lower() == normalized]
    if not matches:
        raise AppError(f'Board named "{board_name}" was not found in the authorized account.')
    if len(matches) > 1:
        board_list = ", ".join(f'{board.get("name")} ({board.get("id")})' for board in matches)
        raise AppError(f'Multiple boards matched "{board_name}". Use --board-id instead. Matches: {board_list}')
    return matches[0]


def list_boards_command(api_client: PinterestApiClient, page_size: int) -> int:
    boards = api_client.list_boards(page_size=page_size)
    if not boards:
        print("No boards found for the authorized account.")
        return 0

    print("Available boards:")
    for board in boards:
        name = board.get("name") or "<unnamed>"
        board_id = board.get("id") or "unknown"
        privacy = board.get("privacy") or "unknown"
        print(f"- {name} | id={board_id} | privacy={privacy}")
    return 0


def build_output_directory(base_output: Path, board: dict) -> Path:
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    board_name = board.get("name") or "board"
    board_id = board.get("id") or "unknown"
    directory_name = f"{slugify(board_name)}_{board_id}_{timestamp}"
    return ensure_directory(base_output / directory_name)


def export_board(
    api_client: PinterestApiClient,
    board: dict,
    page_size: int,
    output_dir: Path,
    zip_result: bool,
) -> dict:
    board_folder = build_output_directory(output_dir, board)
    media_folder = ensure_directory(board_folder / "media")
    pins = api_client.list_board_pins(str(board["id"]), page_size=page_size)

    metadata_items = []
    downloaded_files = 0
    failed_files = 0
    sequence_number = 0

    print(f'Found {len(pins)} pin(s) on "{board.get("name", board.get("id"))}".')

    for pin in pins:
        pin_id = str(pin.get("id") or "")
        candidates = extract_media_candidates(pin)
        if not candidates and pin_id:
            pin = api_client.get_pin(pin_id)
            candidates = extract_media_candidates(pin)

        if not candidates:
            failed_files += 1
            metadata_items.append(
                {
                    "sequence_number": None,
                    "pin_id": pin_id,
                    "pin_title": pin.get("title"),
                    "pin_note": pin.get("description"),
                    "source_url": pin.get("link"),
                    "pinterest_pin_url": build_pinterest_pin_url(pin_id) if pin_id else None,
                    "media_kind": None,
                    "source_media_url": None,
                    "relative_file_path": None,
                    "status": "missing_media",
                    "error": "No downloadable media URL was exposed by the official API response.",
                }
            )
            continue

        for candidate in candidates:
            sequence_number += 1
            stem = media_folder / f"{sequence_number:04d}_{pin_id}_{candidate['index']}"
            try:
                final_path = download_media(candidate["url"], stem)
                downloaded_files += 1
                status = "downloaded"
                error = None
                relative_path = str(final_path.relative_to(board_folder)).replace("\\", "/")
                filename = final_path.name
            except AppError as download_error:
                failed_files += 1
                status = "failed"
                error = str(download_error)
                relative_path = None
                filename = None

            metadata_items.append(
                {
                    "sequence_number": sequence_number,
                    "pin_id": pin_id,
                    "pin_title": pin.get("title"),
                    "pin_note": pin.get("description"),
                    "source_url": pin.get("link"),
                    "pinterest_pin_url": build_pinterest_pin_url(pin_id) if pin_id else None,
                    "media_kind": candidate["kind"],
                    "source_media_url": candidate["url"],
                    "file_name": filename,
                    "relative_file_path": relative_path,
                    "status": status,
                    "error": error,
                }
            )

    metadata = {
        "generated_at": now_utc().isoformat(),
        "board": {
            "id": board.get("id"),
            "name": board.get("name"),
            "description": board.get("description"),
            "privacy": board.get("privacy"),
        },
        "summary": {
            "pins_found": len(pins),
            "media_items_attempted": sequence_number,
            "files_downloaded": downloaded_files,
            "files_failed_or_skipped": failed_files,
        },
        "items": metadata_items,
    }
    write_json_file(board_folder / "metadata.json", metadata)

    result_path = board_folder
    if zip_result:
        archive_path = shutil.make_archive(str(board_folder), "zip", root_dir=board_folder.parent, base_dir=board_folder.name)
        result_path = Path(archive_path)

    return {
        "pins_found": len(pins),
        "files_downloaded": downloaded_files,
        "files_failed_or_skipped": failed_files,
        "result_path": result_path,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download one of your Pinterest boards using the official Pinterest API and OAuth."
    )
    parser.add_argument("--board", help="Exact board name to download.")
    parser.add_argument("--board-id", help="Board id to download.")
    parser.add_argument("--list-boards", action="store_true", help="List accessible boards and exit.")
    parser.add_argument("--zip", action="store_true", help="Create a .zip archive after download.")
    parser.add_argument("--output", default="exports", help="Base output directory. Default: exports")
    parser.add_argument("--page-size", type=int, default=DEFAULT_PAGE_SIZE, help="Pinterest page size. Default: 100")
    parser.add_argument(
        "--request-delay",
        type=float,
        default=0.2,
        help="Delay between Pinterest API calls in seconds. Default: 0.2",
    )
    args = parser.parse_args()

    if args.page_size < 1:
        parser.error("--page-size must be greater than 0.")
    if args.list_boards:
        return args
    if bool(args.board) == bool(args.board_id):
        parser.error("Provide exactly one of --board or --board-id, or use --list-boards.")
    return args


def build_token_manager(project_root: Path) -> OAuthTokenManager:
    load_dotenv(project_root / ".env")

    app_id = os.getenv("PINTEREST_APP_ID")
    app_secret = os.getenv("PINTEREST_APP_SECRET")
    redirect_uri = os.getenv("REDIRECT_URI", DEFAULT_REDIRECT_URI)
    scopes = os.getenv("PINTEREST_SCOPES", DEFAULT_SCOPES)
    token_file = Path(os.getenv("PINTEREST_TOKEN_FILE", project_root / ".tokens" / "pinterest_token.json"))

    missing = [name for name, value in {"PINTEREST_APP_ID": app_id, "PINTEREST_APP_SECRET": app_secret}.items() if not value]
    if missing:
        joined = ", ".join(missing)
        raise AppError(f"Missing required configuration: {joined}. Fill in .env or environment variables first.")

    return OAuthTokenManager(
        app_id=app_id,
        app_secret=app_secret,
        redirect_uri=redirect_uri,
        scopes=scopes,
        token_path=token_file,
    )


def main() -> int:
    args = parse_args()
    project_root = Path(__file__).resolve().parent
    token_manager = build_token_manager(project_root)
    api_client = PinterestApiClient(token_manager, request_delay=args.request_delay)

    if args.list_boards:
        return list_boards_command(api_client, page_size=args.page_size)

    board = resolve_board(api_client, board_name=args.board, board_id=args.board_id, page_size=args.page_size)
    result = export_board(
        api_client=api_client,
        board=board,
        page_size=args.page_size,
        output_dir=Path(args.output),
        zip_result=args.zip,
    )

    print("")
    print("Completed.")
    print(f"Pins found: {result['pins_found']}")
    print(f"Files downloaded successfully: {result['files_downloaded']}")
    print(f"Files skipped or failed: {result['files_failed_or_skipped']}")
    print(f"Result path: {result['result_path'].resolve()}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AppError as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(1)
