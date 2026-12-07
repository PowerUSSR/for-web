"""
VortexiaChat extras: soundboard service + emoji cache.

EMOJI CACHE
  GET /emoji/{pack}/{codepoint}.svg
  Standard emoji pictures normally come from static.stoat.chat, which can be
  slow from Russia. The first time an emoji is asked for, we download it once
  and keep it on disk; after that every user gets it straight from our server
  (and their browser keeps it for a year).

SOUNDBOARD

Stores short sounds for each server (group) and checks the limits:
  * only the owner (creator) of a server can add or delete its sounds
  * at most MAX_PER_SERVER sounds per server (10)
  * at most MAX_TOTAL sounds on the whole chat (100)
  * each sound at most MAX_SECONDS long (5 s) and the upload at most MAX_UPLOAD_BYTES (1 MB)

Uploads are converted to small Ogg/Opus files (~40 KB for 5 s).
Who is calling is checked with the user's own session token against the
VortexiaChat API, exactly like the chat itself does.

NEWS («Обновления VortexiaChat»)
  Posts with a title, text (markdown), a cover picture and up to 6 photos.
  Everybody who is logged in can read them (the session token is checked); only the accounts listed in
  NEWS_OWNERS can publish or delete. Pictures are re-encoded to WebP (this also
  removes any hidden data inside them) and limited to 1920 px.
  Caddy serves these under /news (no prefix stripping):
    GET    /news/latest            newest post (format of Stoat's changelog API, login needed)
    GET    /news/posts             all posts, newest first (login needed)
    GET    /news/me                {"can_publish": bool}
    POST   /news/posts             publish (owner; multipart: title, text, cover, images)
    DELETE /news/posts/{id}        delete (owner)
    GET    /news/img/{file}.webp   a picture

Soundboard routes (Caddy serves them under /soundboard):
  GET    /servers/{server}/sounds            list + limits (server members)
  POST   /servers/{server}/sounds            add (owner; multipart: name, file)
  DELETE /servers/{server}/sounds/{id}       delete (owner)
  GET    /sounds/{id}.ogg                    the sound file
"""

import asyncio
import json
import os
import re
import secrets
import shutil
import tempfile
import time

from aiohttp import ClientSession, web

API_URL = os.environ.get("API_URL", "http://api:14702").rstrip("/")
DATA = os.environ.get("DATA_DIR", "/data")
MAX_PER_SERVER = int(os.environ.get("MAX_PER_SERVER", "10"))
MAX_TOTAL = int(os.environ.get("MAX_TOTAL", "100"))
MAX_SECONDS = float(os.environ.get("MAX_SECONDS", "5"))
# 5 s of uncompressed WAV, 48 kHz stereo 16-bit = 960 KB, so 1 MB fits any normal 5 s file
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_BYTES", str(1024 * 1024)))
MAX_NAME = 32

EMOJI_ORIGIN = os.environ.get("EMOJI_ORIGIN", "https://static.stoat.chat/emoji").rstrip("/")
EMOJI_PACKS = {"fluent-3d", "fluent-color", "fluent-flat", "mutant", "noto", "twemoji"}
RE_EMOJI_FILE = re.compile(r"^[0-9a-f]+(-[0-9a-f]+)*\.svg$")
EMOJI_DIR = os.path.join(DATA, "emoji-cache")
emoji_locks: dict[str, asyncio.Lock] = {}

NEWS_DIR = os.path.join(DATA, "news")
NEWS_IMG = os.path.join(NEWS_DIR, "img")
NEWS_INDEX = os.path.join(NEWS_DIR, "posts.json")
NEWS_OWNERS = {x.strip() for x in os.environ.get("NEWS_OWNERS", "").split(",") if x.strip()}
NEWS_MAX_IMAGES = 6
NEWS_MAX_IMAGE_BYTES = 8 * 1024 * 1024
NEWS_MAX_TITLE = 120
NEWS_MAX_TEXT = 8000
RE_NEWS_IMG = re.compile(r"^[0-9a-f]{16}\.webp$")
news_lock = asyncio.Lock()

SOUNDS = os.path.join(DATA, "sounds")
INDEX = os.path.join(DATA, "index.json")
lock = asyncio.Lock()


def load() -> list[dict]:
    try:
        with open(INDEX, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return []


def save(items: list[dict]) -> None:
    tmp = INDEX + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False)
    os.replace(tmp, INDEX)


def fail(status: int, text: str):
    return web.json_response({"error": text}, status=status)


async def whoami(request: web.Request, server: str) -> tuple[str, dict] | web.Response:
    """Check the session token: returns (user id, server) or an error response."""
    token = request.headers.get("X-Session-Token", "")
    if not token:
        return fail(401, "Нужно войти в чат.")
    headers = {"X-Session-Token": token}
    session: ClientSession = request.app["http"]
    async with session.get(f"{API_URL}/users/@me", headers=headers) as r:
        if r.status != 200:
            return fail(401, "Сессия недействительна, войдите заново.")
        me = await r.json()
    async with session.get(f"{API_URL}/servers/{server}", headers=headers) as r:
        if r.status != 200:
            return fail(403, "Вы не состоите в этой группе.")
        srv = await r.json()
    return me["_id"], srv


def public(item: dict) -> dict:
    return {
        "id": item["id"],
        "name": item["name"],
        "duration": item["duration"],
        "url": f"sounds/{item['id']}.ogg",
    }


def limits(items: list[dict], server: str) -> dict:
    return {
        "server_used": sum(1 for i in items if i["server"] == server),
        "server_max": MAX_PER_SERVER,
        "total_used": len(items),
        "total_max": MAX_TOTAL,
        "max_seconds": MAX_SECONDS,
        "max_upload_bytes": MAX_UPLOAD_BYTES,
    }


async def run(*args: str) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT
    )
    out, _ = await asyncio.wait_for(proc.communicate(), 30)
    return proc.returncode or 0, out.decode(errors="ignore")


async def list_sounds(request: web.Request):
    server = request.match_info["server"]
    who = await whoami(request, server)
    if isinstance(who, web.Response):
        return who
    me, srv = who
    items = load()
    return web.json_response(
        {
            "sounds": [public(i) for i in items if i["server"] == server],
            "limits": limits(items, server),
            "is_owner": srv.get("owner") == me,
        }
    )


async def add_sound(request: web.Request):
    server = request.match_info["server"]
    who = await whoami(request, server)
    if isinstance(who, web.Response):
        return who
    me, srv = who
    if srv.get("owner") != me:
        return fail(403, "Добавлять звуки может только создатель группы.")

    name, data = "", b""
    reader = await request.multipart()
    async for part in reader:
        if part.name == "name":
            name = (await part.text()).strip()[:MAX_NAME]
        elif part.name == "file":
            data = await part.read(decode=False)
            if len(data) > MAX_UPLOAD_BYTES:
                return fail(413, f"Файл больше {MAX_UPLOAD_BYTES // 1024} КБ.")
    if not name:
        return fail(400, "Укажите название звука.")
    if not data:
        return fail(400, "Выберите звуковой файл.")

    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "in")
        dst = os.path.join(tmp, "out.ogg")
        with open(src, "wb") as f:
            f.write(data)
        code, out = await run(
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=nw=1:nk=1", src,
        )
        try:
            duration = float(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return fail(400, "Не получилось прочитать звук. Подойдут mp3, ogg, wav, m4a.")
        if duration > MAX_SECONDS + 0.05:
            return fail(400, f"Звук длиннее {MAX_SECONDS:g} секунд ({duration:.1f} с). Обрежьте его.")
        code, out = await run(
            "ffmpeg", "-v", "error", "-y", "-i", src, "-vn", "-ac", "2", "-ar", "48000",
            "-c:a", "libopus", "-b:a", "64k", dst,
        )
        if code != 0 or not os.path.exists(dst):
            return fail(400, "Не получилось обработать звук.")

        async with lock:
            items = load()
            if sum(1 for i in items if i["server"] == server) >= MAX_PER_SERVER:
                return fail(409, f"В группе уже {MAX_PER_SERVER} звуков — это максимум.")
            if len(items) >= MAX_TOTAL:
                return fail(409, f"На всём чате уже {MAX_TOTAL} звуков — это максимум.")
            sid = secrets.token_hex(8)
            os.makedirs(SOUNDS, exist_ok=True)
            # the temp folder and /data are different disks in Docker:
            # copy instead of rename
            shutil.copyfile(dst, os.path.join(SOUNDS, f"{sid}.ogg"))
            item = {
                "id": sid,
                "server": server,
                "name": name,
                "duration": round(duration, 2),
                "created_by": me,
                "created_at": int(time.time()),
            }
            items.append(item)
            save(items)
    return web.json_response({"sound": public(item), "limits": limits(items, server)})


async def delete_sound(request: web.Request):
    server = request.match_info["server"]
    sid = request.match_info["id"]
    who = await whoami(request, server)
    if isinstance(who, web.Response):
        return who
    me, srv = who
    if srv.get("owner") != me:
        return fail(403, "Удалять звуки может только создатель группы.")
    async with lock:
        items = load()
        keep = [i for i in items if not (i["id"] == sid and i["server"] == server)]
        if len(keep) == len(items):
            return fail(404, "Звук не найден.")
        save(keep)
    try:
        os.remove(os.path.join(SOUNDS, f"{sid}.ogg"))
    except FileNotFoundError:
        pass
    return web.json_response({"limits": limits(keep, server)})


async def get_file(request: web.Request):
    sid = request.match_info["id"]
    if not sid.isalnum():
        raise web.HTTPNotFound()
    path = os.path.join(SOUNDS, f"{sid}.ogg")
    if not os.path.exists(path):
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Content-Type": "audio/ogg", "Cache-Control": "public, max-age=31536000, immutable"}
    )


async def get_emoji(request: web.Request):
    pack = request.match_info["pack"]
    name = request.match_info["file"]
    if pack not in EMOJI_PACKS or not RE_EMOJI_FILE.match(name):
        raise web.HTTPNotFound()
    folder = os.path.join(EMOJI_DIR, pack)
    path = os.path.join(folder, name)
    headers = {"Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=31536000, immutable"}
    if not os.path.exists(path):
        lock_ = emoji_locks.setdefault(path, asyncio.Lock())
        async with lock_:
            if not os.path.exists(path):
                session: ClientSession = request.app["http"]
                try:
                    async with session.get(f"{EMOJI_ORIGIN}/{pack}/{name}?v=1", timeout=20) as r:
                        if r.status != 200:
                            emoji_locks.pop(path, None)
                            raise web.HTTPNotFound()
                        body = await r.read()
                except web.HTTPException:
                    raise
                except Exception:
                    emoji_locks.pop(path, None)
                    raise web.HTTPBadGateway()
                os.makedirs(folder, exist_ok=True)
                tmp = path + ".tmp"
                with open(tmp, "wb") as f:
                    f.write(body)
                os.replace(tmp, path)
        emoji_locks.pop(path, None)
    return web.FileResponse(path, headers=headers)


# ---------------- news ----------------

def news_load() -> list[dict]:
    try:
        with open(NEWS_INDEX, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return []


def news_save(items: list[dict]) -> None:
    os.makedirs(NEWS_DIR, exist_ok=True)
    tmp = NEWS_INDEX + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False)
    os.replace(tmp, NEWS_INDEX)


NEWS_REACTIONS = ["👍", "❤️", "🔥", "😂", "😮", "👎"]


def news_public(post: dict, me: str = "") -> dict:
    reacts = post.get("reactions", {})
    return {
        "reactions": [
            {"emoji": e, "count": len(reacts.get(e, [])), "mine": me in reacts.get(e, [])}
            for e in NEWS_REACTIONS
        ],
        "id": post["id"],
        "title": post["title"],
        "markdown_content": post["text"],
        "published_at": post["published_at"],
        "cover": f"/news/img/{post['cover']}" if post.get("cover") else None,
        "images": [f"/news/img/{x}" for x in post.get("images", [])],
        "author": "VortexiaChat",
    }


async def news_user(request: web.Request) -> str | web.Response:
    token = request.headers.get("X-Session-Token", "")
    if not token:
        return fail(401, "Нужно войти в чат.")
    session: ClientSession = request.app["http"]
    async with session.get(f"{API_URL}/users/@me", headers={"X-Session-Token": token}) as r:
        if r.status != 200:
            return fail(401, "Сессия недействительна, войдите заново.")
        return (await r.json())["_id"]


IMAGE_MAGIC = (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a")


def looks_like_image(data: bytes) -> bool:
    return data.startswith(IMAGE_MAGIC) or (data[:4] == b"RIFF" and data[8:12] == b"WEBP")


async def store_image(data: bytes) -> str | None:
    """Re-encode a picture to WebP (max 1920 px). Returns the file name or None."""
    if not looks_like_image(data):
        return None
    name = secrets.token_hex(8) + ".webp"
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "in")
        dst = os.path.join(tmp, "out.webp")
        with open(src, "wb") as f:
            f.write(data)
        code, _ = await run(
            "ffmpeg", "-v", "error", "-y", "-i", src, "-frames:v", "1",
            "-vf", "scale='min(1920,iw)':-2", "-map_metadata", "-1",
            "-c:v", "libwebp", "-quality", "85", dst,
        )
        if code != 0 or not os.path.exists(dst):
            return None
        os.makedirs(NEWS_IMG, exist_ok=True)
        shutil.copyfile(dst, os.path.join(NEWS_IMG, name))
    return name


async def news_latest(request: web.Request):
    me = await news_user(request)
    if isinstance(me, web.Response):
        return me
    items = news_load()
    if not items:
        return fail(404, "Новостей пока нет.")
    return web.json_response(news_public(items[0], me), headers={"Cache-Control": "no-cache"})


async def news_list(request: web.Request):
    me = await news_user(request)
    if isinstance(me, web.Response):
        return me
    return web.json_response(
        {"posts": [news_public(p, me) for p in news_load()]}, headers={"Cache-Control": "no-cache"}
    )


async def news_me(request: web.Request):
    me = await news_user(request)
    if isinstance(me, web.Response):
        return me
    return web.json_response({"can_publish": me in NEWS_OWNERS})


async def news_publish(request: web.Request):
    me = await news_user(request)
    if isinstance(me, web.Response):
        return me
    if me not in NEWS_OWNERS:
        return fail(403, "Публиковать обновления может только администратор VortexiaChat.")

    title, text, cover, images = "", "", None, []
    reader = await request.multipart()
    async for part in reader:
        if part.name == "title":
            title = (await part.text()).strip()[:NEWS_MAX_TITLE]
        elif part.name == "text":
            text = (await part.text()).strip()[:NEWS_MAX_TEXT]
        elif part.name in ("cover", "images"):
            data = await part.read(decode=False)
            if not data:
                continue
            if len(data) > NEWS_MAX_IMAGE_BYTES:
                return fail(413, f"Картинка «{part.filename}» больше 8 МБ.")
            if part.name == "images" and len(images) >= NEWS_MAX_IMAGES:
                return fail(400, f"Можно прикрепить не больше {NEWS_MAX_IMAGES} фото.")
            stored = await store_image(data)
            if not stored:
                return fail(400, f"«{part.filename}» — не картинка. Подойдут JPG, PNG, WebP, GIF.")
            if part.name == "cover":
                cover = stored
            else:
                images.append(stored)
    if not title:
        return fail(400, "Напишите заголовок.")
    if not text and not cover and not images:
        return fail(400, "Добавьте текст или картинку.")

    post = {
        "id": secrets.token_hex(8),
        "title": title,
        "text": text,
        "cover": cover,
        "images": images,
        "published_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "author_id": me,
    }
    async with news_lock:
        items = news_load()
        items.insert(0, post)
        news_save(items)
    return web.json_response(news_public(post, me))


async def news_react(request: web.Request):
    """Toggle one reaction of the current user on a post."""
    me = await news_user(request)
    if isinstance(me, web.Response):
        return me
    try:
        body = await request.json()
    except Exception:
        return fail(400, "Неверный запрос.")
    emoji = body.get("emoji") if isinstance(body, dict) else None
    if emoji not in NEWS_REACTIONS:
        return fail(400, "Такой реакции нет.")
    pid = request.match_info["id"]
    async with news_lock:
        items = news_load()
        post = next((p for p in items if p["id"] == pid), None)
        if not post:
            return fail(404, "Пост не найден.")
        users = post.setdefault("reactions", {}).setdefault(emoji, [])
        if me in users:
            users.remove(me)
        else:
            users.append(me)
        news_save(items)
    return web.json_response(news_public(post, me))


async def news_delete(request: web.Request):
    me = await news_user(request)
    if isinstance(me, web.Response):
        return me
    if me not in NEWS_OWNERS:
        return fail(403, "Удалять обновления может только администратор VortexiaChat.")
    pid = request.match_info["id"]
    async with news_lock:
        items = news_load()
        post = next((p for p in items if p["id"] == pid), None)
        if not post:
            return fail(404, "Пост не найден.")
        news_save([p for p in items if p["id"] != pid])
    for name in ([post["cover"]] if post.get("cover") else []) + post.get("images", []):
        try:
            os.remove(os.path.join(NEWS_IMG, name))
        except FileNotFoundError:
            pass
    return web.json_response({"deleted": pid})


async def news_image(request: web.Request):
    name = request.match_info["file"]
    if not RE_NEWS_IMG.match(name):
        raise web.HTTPNotFound()
    path = os.path.join(NEWS_IMG, name)
    if not os.path.exists(path):
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable"}
    )


async def startup(app: web.Application):
    app["http"] = ClientSession()


async def cleanup(app: web.Application):
    await app["http"].close()


def main():
    os.makedirs(SOUNDS, exist_ok=True)
    # big enough for a news post with a cover and 6 photos; soundboard checks its own 1 MB limit
    app = web.Application(client_max_size=(NEWS_MAX_IMAGES + 1) * NEWS_MAX_IMAGE_BYTES + 256 * 1024)
    app.router.add_get("/servers/{server}/sounds", list_sounds)
    app.router.add_post("/servers/{server}/sounds", add_sound)
    app.router.add_delete("/servers/{server}/sounds/{id}", delete_sound)
    app.router.add_get("/sounds/{id}.ogg", get_file)
    app.router.add_get("/emoji/{pack}/{file}", get_emoji)
    app.router.add_get("/news/latest", news_latest)
    app.router.add_get("/news/posts", news_list)
    app.router.add_get("/news/me", news_me)
    app.router.add_post("/news/posts", news_publish)
    app.router.add_delete("/news/posts/{id}", news_delete)
    app.router.add_post("/news/posts/{id}/react", news_react)
    app.router.add_get("/news/img/{file}", news_image)
    app.on_startup.append(startup)
    app.on_cleanup.append(cleanup)
    os.makedirs(EMOJI_DIR, exist_ok=True)
    os.makedirs(NEWS_IMG, exist_ok=True)
    print(f"vortexia extras started (emoji cache + soundboard + news)", flush=True)
    print(f"news publishers: {', '.join(sorted(NEWS_OWNERS)) or 'nobody'}", flush=True)
    print(f"soundboard: {MAX_PER_SERVER} per group, {MAX_TOTAL} total, {MAX_SECONDS:g} s max", flush=True)
    web.run_app(app, host="0.0.0.0", port=8090, print=None)


if __name__ == "__main__":
    main()
