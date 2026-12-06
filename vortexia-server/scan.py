#!/usr/bin/env python3
"""
Vortexia Scan 2 — upload gate for VortexiaChat.

Caddy sends every file upload (POST /autumn/...) here first. The gate:

  1. reads the upload (only in memory, never written to disk);
  2. checks the FILE NAME: dangerous extensions (scripts, shortcuts, disk images,
     installers, macro documents, HTML...) and hidden-direction characters
     that make "fotoexe.jpg" look like "fotogpj.exe";
  3. checks the CONTENT, whatever the name says:
       - Windows programs (MZ), shortcuts (.lnk), help files (.chm),
         disk images (.iso/.vhd), HTA applications, MSI installers;
       - Office documents with macros, ActiveX, or links to remote templates
         (the trick used to download malware when a document is opened);
       - RTF documents with embedded objects; PDFs with JavaScript/launch
         actions/embedded files;
       - .zip archives: the name and content of every file inside (also one
         level of nested .zip), with limits against "zip bombs"; names inside
         password-protected archives are checked too;
  4. checks the SHA-256 fingerprint of the file (and of every file inside a
     .zip) in known-malware databases. Only the fingerprint leaves the server:
       - Team Cymru Malware Hash Registry (DNS, no key);
       - Kaspersky Threat Intelligence Portal (if KASPERSKY_API_KEY is set);
       - an optional local list /data/blocklist.txt;
  5. if everything is fine, passes the upload unchanged to Stoat's file
     server (autumn); otherwise answers 400 with a reason in Russian.

If a malware database cannot be reached in time it is skipped ("fail-open"),
so uploads keep working when an outside service is down. The name and content
checks never need the internet.

Only the Python standard library is used: no third-party packages.
"""

import asyncio
import hashlib
import io
import json
import logging
import os
import re
import socket
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

# ---------------- settings ----------------

LISTEN_HOST = os.environ.get("LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "8092"))
AUTUMN_HOST = os.environ.get("AUTUMN_HOST", "autumn")
AUTUMN_PORT = int(os.environ.get("AUTUMN_PORT", "14704"))
MAX_BODY = int(os.environ.get("MAX_BODY", str(26 * 1024 * 1024)))
MAX_PARALLEL = int(os.environ.get("MAX_PARALLEL", "2"))
LOOKUP_TIMEOUT = float(os.environ.get("LOOKUP_TIMEOUT", "4"))
KASPERSKY_API_KEY = os.environ.get("KASPERSKY_API_KEY", "").strip()
USE_CYMRU = os.environ.get("USE_CYMRU", "1") != "0"
# 1 = programs (.exe/.dll) inside a .zip are allowed (but fingerprint-checked)
ZIP_ALLOW_PROGRAMS = os.environ.get("ZIP_ALLOW_PROGRAMS", "1") != "0"
ZIP_MAX_FILES = int(os.environ.get("ZIP_MAX_FILES", "200"))
ZIP_MAX_UNPACKED = int(os.environ.get("ZIP_MAX_UNPACKED", str(200 * 1024 * 1024)))
ZIP_MAX_LOOKUPS = int(os.environ.get("ZIP_MAX_LOOKUPS", "50"))
# files inside a zip bigger than this are only fingerprinted + checked by head/tail
ZIP_FULL_CHECK_BYTES = int(os.environ.get("ZIP_FULL_CHECK_BYTES", str(8 * 1024 * 1024)))
BLOCKLIST_FILE = os.environ.get("BLOCKLIST_FILE", "/data/blocklist.txt")
LOG_FILE = os.environ.get("LOG_FILE", "/data/scan.log")
CACHE_SIZE = 5000

# Extensions that are never allowed, neither as the upload nor inside a .zip
BLOCKED_EXT = {
    # programs / libraries / drivers / screensavers / control panel items
    "exe", "dll", "scr", "com", "pif", "cpl", "ocx", "sys", "drv", "apk",
    # installers and packages
    "msi", "msp", "mst", "appx", "appxbundle", "msix", "msixbundle",
    "appinstaller", "application", "gadget", "diagcab", "xll",
    # scripts
    "bat", "cmd", "ps1", "psm1", "psd1", "ps1xml", "vbs", "vbe", "js", "jse",
    "wsf", "wsh", "wsc", "sct", "hta", "reg", "inf", "msc", "scf",
    # shortcuts and special Windows files
    "lnk", "url", "chm", "library-ms", "settingcontent-ms", "search-ms",
    # disk images (they hide files from Windows "downloaded from internet" checks)
    "iso", "img", "vhd", "vhdx",
    # macro-enabled Office files and OneNote
    "docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "potm", "ppam", "ppsm",
    "sldm", "one",
    # web pages (opened locally they can run scripts and drop files)
    "htm", "html", "xhtml", "mht", "mhtml", "svg",
}
# Inside a .zip these are allowed when ZIP_ALLOW_PROGRAMS=1 (fingerprint-checked)
ZIP_PROGRAM_EXT = {"exe", "dll"}

# Characters that change text direction or are invisible: used to fake names
BAD_NAME_CHARS = {
    "‪", "‫", "‬", "‭", "‮",
    "⁦", "⁧", "⁨", "⁩", "‎", "‏", "؜",
}

KASPERSKY_BLOCK = {"Malware"}

log = logging.getLogger("vortexia-scan")
_pool = ThreadPoolExecutor(max_workers=4)
_cache: "OrderedDict[str, tuple[bool, str]]" = OrderedDict()
_slots = asyncio.Semaphore(MAX_PARALLEL)


class Blocked(Exception):
    """Raised with a Russian, user-facing reason."""


def setup_logging() -> None:
    handlers = [logging.StreamHandler()]
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        handlers.append(logging.FileHandler(LOG_FILE, encoding="utf-8"))
    except OSError:
        pass
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s",
                        handlers=handlers)


# ---------------- file name checks ----------------

def extension(name: str) -> str:
    """Last extension, the way Windows sees it (trailing dots/spaces ignored)."""
    name = unicodedata.normalize("NFKC", name).strip().rstrip(". ").lower()
    name = name.replace("\\", "/").rsplit("/", 1)[-1]
    for long_ext in ("library-ms", "settingcontent-ms", "search-ms"):
        if name.endswith("." + long_ext):
            return long_ext
    return name.rsplit(".", 1)[-1] if "." in name else ""


def check_name(name: str, inside_zip: bool = False) -> None:
    where = "в архиве " if inside_zip else ""
    if any(c in BAD_NAME_CHARS for c in name) or any(
            unicodedata.category(c) == "Cc" for c in name):
        raise Blocked(f"имя файла {where}«{clean(name)}» содержит скрытые символы, "
                      f"которыми подделывают расширение")
    ext = extension(name)
    if ext in BLOCKED_EXT and not (inside_zip and ZIP_ALLOW_PROGRAMS and ext in ZIP_PROGRAM_EXT):
        raise Blocked(f"файлы .{ext} отправлять нельзя ({where}«{clean(name)}»)")


def clean(name: str) -> str:
    name = "".join(c for c in name if c not in BAD_NAME_CHARS and unicodedata.category(c) != "Cc")
    return name[-80:]


# ---------------- content checks (no internet needed) ----------------

OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
MSI_CLSID = bytes.fromhex("84100c0000000000c000000000000046")
PDF_BAD = re.compile(rb"/(JavaScript|JS|Launch|EmbeddedFile|RichMedia)\b")
RTF_BAD = re.compile(rb"\\(objdata|objupdate|objemb|objlink|objautlink|objocx)", re.I)
EXT_REL = re.compile(
    rb'Type="[^"]*/(attachedTemplate|oleObject|frame|subDocument|externalLinkPath)"[^>]*TargetMode="External"'
    rb'|TargetMode="External"[^>]*Type="[^"]*/(attachedTemplate|oleObject|frame|subDocument|externalLinkPath)"',
    re.I)


def pdf_names(data: bytes) -> bytes:
    """Decode #xx escapes in PDF names (/J#61vaScript -> /JavaScript)."""
    return re.sub(rb"#([0-9a-fA-F]{2})", lambda m: bytes([int(m.group(1), 16)]), data)


def check_content(data: bytes, where: str = "") -> None:
    head = data[:4096]
    if head[:2] == b"MZ" and b"PE\0\0" in data[:4096]:
        if not (where and ZIP_ALLOW_PROGRAMS):
            raise Blocked(f"{where}это программа Windows")
        return
    if head[:8] == b"\x4c\x00\x00\x00\x01\x14\x02\x00":
        raise Blocked(f"{where}это ярлык Windows (.lnk)")
    if head[:4] == b"ITSF":
        raise Blocked(f"{where}это файл справки Windows (.chm)")
    if len(data) > 34822 and (data[32769:32774] == b"CD001" or data[34817:34822] == b"CD001"):
        raise Blocked(f"{where}это образ диска (.iso)")
    if head[:8] in (b"conectix", b"vhdxfile") or data[-512:-504] == b"conectix":
        raise Blocked(f"{where}это образ диска (.vhd)")
    if b"<hta:application" in data[:65536].lower():
        raise Blocked(f"{where}это HTA-приложение")
    if head[:8] == OLE_MAGIC:
        if MSI_CLSID in data[:65536] or MSI_CLSID in data:
            raise Blocked(f"{where}это установщик Windows (.msi)")
        if b"_VBA_PROJECT" in data or "_VBA_PROJECT".encode("utf-16-le") in data:
            raise Blocked(f"{where}документ Office с макросами")
        if "Ole10Native".encode("utf-16-le") in data:
            raise Blocked(f"{where}документ Office со встроенным файлом-пакетом")
        return
    if head[:5].lower() == b"{\\rtf" or head[:4] == b"{\\rt":
        if RTF_BAD.search(data):
            raise Blocked(f"{where}документ RTF со встроенными объектами")
        return
    if head[:5] == b"%PDF-" or b"%PDF-" in head[:1024]:
        m = PDF_BAD.search(pdf_names(data))
        if m:
            raise Blocked(f"{where}PDF с активным содержимым ({m.group(1).decode()})")
        return
    if head[:4] == b"PK\x03\x04":
        check_zip(data, where)


def check_office_zip(zf: zipfile.ZipFile, names: list, where: str) -> None:
    lower = [n.lower() for n in names]
    if any(n.endswith("vbaproject.bin") or n.endswith("vbadata.xml") for n in lower):
        raise Blocked(f"{where}документ Office с макросами")
    if any(n.startswith(("word/activex/", "xl/activex/", "ppt/activex/")) for n in lower):
        raise Blocked(f"{where}документ Office с ActiveX")
    for name in names:
        if name.lower().endswith(".rels"):
            try:
                rel = zf.read(name)
            except Exception:
                continue
            if EXT_REL.search(rel):
                raise Blocked(f"{where}документ Office загружает шаблон или объект из интернета")


def check_zip(data: bytes, where: str = "", depth: int = 0, collect: list = None) -> list:
    """Checks names and content of files inside a .zip. Returns inner SHA-256 list."""
    hashes = collect if collect is not None else []
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        return hashes
    with zf:
        infos = [i for i in zf.infolist() if not i.is_dir()]
        names = [i.filename for i in infos]
        # Office (docx/xlsx/pptx) is also a zip: extra checks, no fingerprint lookups
        # for its internal parts, but names and content of the parts are still checked
        office = any(n.lower() == "[content_types].xml" for n in names)
        if office:
            check_office_zip(zf, names, where)
        if any(n.lower() == "androidmanifest.xml" for n in names):
            raise Blocked(f"{where}это установщик Android (.apk)")
        for info in infos:
            check_name(info.filename, inside_zip=True)
        if len(infos) > ZIP_MAX_FILES:
            log.info("zip: %d files, only first %d checked", len(infos), ZIP_MAX_FILES)
        unpacked = 0
        for info in infos[:ZIP_MAX_FILES]:
            if info.flag_bits & 0x1:
                continue  # password-protected: name already checked above
            if unpacked + info.file_size > ZIP_MAX_UNPACKED:
                log.info("zip: unpacked size limit reached")
                break
            # Read in pieces: hash everything, keep the whole file in memory only
            # when it is small; for big files keep just the beginning and the end.
            h = hashlib.sha256()
            kept = bytearray()
            tail = b""
            size = 0
            try:
                with zf.open(info) as f:
                    while True:
                        chunk = f.read(1024 * 1024)
                        if not chunk:
                            break
                        size += len(chunk)
                        unpacked += len(chunk)
                        if unpacked > ZIP_MAX_UNPACKED:
                            break
                        h.update(chunk)
                        if len(kept) < ZIP_FULL_CHECK_BYTES:
                            kept += chunk
                        tail = (tail + chunk)[-512:]
            except (zipfile.BadZipFile, NotImplementedError, RuntimeError, OSError, EOFError) as e:
                log.info("zip: cannot read %r: %s", info.filename, e)
                continue
            if unpacked > ZIP_MAX_UNPACKED:
                log.info("zip: unpacked size limit reached")
                break
            if not office:
                hashes.append(h.hexdigest())
            inner_where = f"в архиве «{clean(info.filename)}»: "
            if size <= ZIP_FULL_CHECK_BYTES:
                inner = bytes(kept)
            else:  # big file: beginning (incl. ISO/OLE/PDF headers) + VHD footer area
                inner = bytes(kept[:65536]) + tail
            kept = bytearray()
            if inner[:4] == b"PK\x03\x04":
                if depth < 1 and size <= ZIP_FULL_CHECK_BYTES:
                    check_zip(inner, inner_where, depth + 1, hashes)
            else:
                check_content(inner, inner_where)
    return hashes


# ---------------- malware databases (only the fingerprint is sent) ----------------

def load_blocklist() -> set:
    hashes = set()
    try:
        with open(BLOCKLIST_FILE, encoding="utf-8") as f:
            for line in f:
                line = line.split("#", 1)[0].strip().lower()
                if len(line) == 64 and all(c in "0123456789abcdef" for c in line):
                    hashes.add(line)
    except FileNotFoundError:
        pass
    except OSError as e:
        log.warning("cannot read blocklist: %s", e)
    return hashes


def check_cymru(sha256: str):
    name = f"{sha256[:32]}.{sha256[32:]}.hash.cymru.com"
    try:
        infos = socket.getaddrinfo(name, None, socket.AF_INET)
    except socket.gaierror:
        return None
    return "Team Cymru" if any(i[4][0] == "127.0.0.2" for i in infos) else None


def check_kaspersky(sha256: str):
    if not KASPERSKY_API_KEY:
        return None
    req = urllib.request.Request(
        "https://opentip.kaspersky.com/api/v1/search/hash?request=" + sha256,
        headers={"x-api-key": KASPERSKY_API_KEY, "user-agent": "vortexia-scan"})
    try:
        with urllib.request.urlopen(req, timeout=LOOKUP_TIMEOUT) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise
    status = (data.get("FileGeneralInfo") or {}).get("FileStatus", "")
    if status in KASPERSKY_BLOCK or data.get("Zone", "") == "Red":
        names = ",".join(d.get("DetectionName", "") for d in data.get("DetectionsInfo") or [])
        return "Kaspersky " + (names or status or "Red")
    return None


async def run_check(name, func, sha256):
    loop = asyncio.get_running_loop()
    try:
        return await asyncio.wait_for(loop.run_in_executor(_pool, func, sha256), LOOKUP_TIMEOUT)
    except asyncio.TimeoutError:
        log.warning("%s timed out for %s (skipped)", name, sha256)
    except Exception as e:
        log.warning("%s failed for %s: %s (skipped)", name, sha256, e)
    return None


async def hash_verdict(sha256: str):
    if sha256 in _cache:
        _cache.move_to_end(sha256)
        return _cache[sha256]
    if sha256 in load_blocklist():
        result = (True, "локальный список")
    else:
        checks = []
        if USE_CYMRU:
            checks.append(run_check("cymru", check_cymru, sha256))
        if KASPERSKY_API_KEY:
            checks.append(run_check("kaspersky", check_kaspersky, sha256))
        reasons = [r for r in await asyncio.gather(*checks) if r]
        result = (bool(reasons), ", ".join(reasons))
    _cache[sha256] = result
    while len(_cache) > CACHE_SIZE:
        _cache.popitem(last=False)
    return result


async def inspect_file(name: str, data: bytes) -> None:
    """Raises Blocked with a reason, or returns when the file is fine."""
    check_name(name)
    loop = asyncio.get_running_loop()
    inner = await loop.run_in_executor(_pool, inspect_content, data)
    hashes = [hashlib.sha256(data).hexdigest()] + inner[:ZIP_MAX_LOOKUPS]
    results = await asyncio.gather(*(hash_verdict(h) for h in hashes))
    for i, (bad, reason) in enumerate(results):
        if bad:
            what = "файл" if i == 0 else "файл внутри архива"
            raise Blocked(f"{what} известен как вирус ({reason})")


def inspect_content(data: bytes) -> list:
    if data[:4] == b"PK\x03\x04":
        return check_zip(data)
    check_content(data)
    return []


# ---------------- HTTP gate ----------------

def parse_headers(raw: bytes):
    lines = raw.decode("latin-1").split("\r\n")
    request_line = lines[0]
    headers = []
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers.append((k.strip(), v.strip()))
    return request_line, headers


def header(headers, name):
    for k, v in headers:
        if k.lower() == name:
            return v
    return None


async def read_body(reader, headers) -> bytes:
    length = header(headers, "content-length")
    if length is not None:
        n = int(length)
        if n > MAX_BODY:
            raise Blocked("файл слишком большой")
        return await reader.readexactly(n)
    if (header(headers, "transfer-encoding") or "").lower() == "chunked":
        body = bytearray()
        while True:
            size = int((await reader.readuntil(b"\r\n")).split(b";")[0].strip(), 16)
            if size == 0:
                await reader.readuntil(b"\r\n")
                return bytes(body)
            body += await reader.readexactly(size)
            await reader.readexactly(2)
            if len(body) > MAX_BODY:
                raise Blocked("файл слишком большой")
    return b""


def multipart_files(body: bytes, content_type: str):
    m = re.search(r'boundary="?([^";]+)"?', content_type or "")
    if not m:
        return []
    boundary = b"--" + m.group(1).encode("latin-1")
    files = []
    for part in body.split(boundary)[1:]:
        if part.startswith(b"--"):
            break
        part = part[2:] if part.startswith(b"\r\n") else part
        head, sep, content = part.partition(b"\r\n\r\n")
        if not sep:
            continue
        if content.endswith(b"\r\n"):
            content = content[:-2]
        disp = ""
        for line in head.decode("utf-8", "replace").split("\r\n"):
            if line.lower().startswith("content-disposition:"):
                disp = line
        fn = re.search(r'filename\*=(?:UTF-8\'\')?([^;]+)', disp, re.I)
        if fn:
            name = urllib.request.unquote(fn.group(1).strip('"'))
        else:
            fn = re.search(r'filename="((?:[^"\\]|\\.)*)"', disp) or re.search(r"filename=([^;]+)", disp)
            if not fn:
                continue
            name = fn.group(1).replace('\\"', '"').replace("%22", '"')
        files.append((name, content))
    return files


def reply(writer, status: int, payload: dict) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    writer.write(
        f"HTTP/1.1 {status} {'OK' if status == 200 else 'Bad Request'}\r\n"
        f"Content-Type: application/json; charset=utf-8\r\n"
        f"Content-Length: {len(body)}\r\n"
        f"Access-Control-Allow-Origin: *\r\n"
        f"Connection: close\r\n\r\n".encode("latin-1") + body)


async def forward(request_line, headers, body) -> bytes:
    r, w = await asyncio.wait_for(asyncio.open_connection(AUTUMN_HOST, AUTUMN_PORT), 10)
    skip = {"content-length", "transfer-encoding", "connection", "keep-alive", "expect"}
    out = [request_line]
    out += [f"{k}: {v}" for k, v in headers if k.lower() not in skip]
    out += [f"Content-Length: {len(body)}", "Connection: close", "", ""]
    w.write("\r\n".join(out).encode("latin-1") + body)
    await w.drain()
    response = await asyncio.wait_for(r.read(), 120)
    w.close()
    return response


async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    started = time.monotonic()
    try:
        raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 30)
        request_line, headers = parse_headers(raw[:-4])
        method = request_line.split(" ", 1)[0].upper()
        try:
            body = await asyncio.wait_for(read_body(reader, headers), 120)
        except Blocked as e:
            reply(writer, 413, {"type": "VortexiaBlocked", "reason": str(e)})
            return
        if method == "POST":
            async with _slots:
                files = multipart_files(body, header(headers, "content-type"))
                try:
                    for name, data in files:
                        await inspect_file(name, data)
                except Blocked as e:
                    log.warning("BLOCKED %r (%d bytes): %s", clean(files[0][0]) if files else "?",
                                len(body), e)
                    reply(writer, 400, {"type": "VortexiaBlocked", "reason": str(e)})
                    return
                log.info("ok %r (%d bytes, %d ms)", clean(files[0][0]) if files else "-",
                         len(body), (time.monotonic() - started) * 1000)
        writer.write(await forward(request_line, headers, body))
    except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError,
            ConnectionError):
        pass
    except Exception as e:
        log.error("gate error: %s", e)
        try:
            reply(writer, 502, {"type": "InternalError"})
        except Exception:
            pass
    finally:
        try:
            await writer.drain()
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def main() -> None:
    setup_logging()
    server = await asyncio.start_server(handle, LISTEN_HOST, LISTEN_PORT, limit=65536)
    dbs = (["Team Cymru"] if USE_CYMRU else []) + (["Kaspersky"] if KASPERSKY_API_KEY else [])
    log.info("Vortexia Scan 2 gate on %s:%d -> %s:%d, databases: %s, local blocklist: %d",
             LISTEN_HOST, LISTEN_PORT, AUTUMN_HOST, AUTUMN_PORT, ", ".join(dbs) or "none",
             len(load_blocklist()))
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
