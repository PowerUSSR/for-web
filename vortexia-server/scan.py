#!/usr/bin/env python3
"""
Vortexia Scan — a tiny virus checker for VortexiaChat file uploads.

Stoat's file server (autumn) can send every uploaded file to a ClamAV daemon
(clamd) before saving it. This program speaks the same small clamd protocol,
so autumn talks to it exactly as it would talk to ClamAV, but instead of a
1+ GB virus database in memory it only:

  1. computes the SHA-256 fingerprint of the file (the file itself never
     leaves the server and is never written to disk);
  2. asks known-malware databases whether that fingerprint is a known virus:
       - Team Cymru Malware Hash Registry (DNS lookup, no key needed);
       - Kaspersky Threat Intelligence Portal (only if KASPERSKY_API_KEY is set);
       - an optional local list of blocked fingerprints (/data/blocklist.txt);
  3. for .zip archives, also opens the archive in memory and checks the
     fingerprint of every file inside it (up to sensible limits);
  4. answers autumn "FOUND" (upload is rejected) or "OK" (upload is saved).

If a database cannot be reached in time, that database is skipped and the file
is allowed ("fail-open"), so the chat keeps working when a service is down.

Only the Python standard library is used: no third-party packages.
"""

import asyncio
import hashlib
import io
import json
import logging
import os
import socket
import struct
import time
import urllib.error
import urllib.request
import zipfile
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

LISTEN_HOST = os.environ.get("LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "3310"))
LOOKUP_TIMEOUT = float(os.environ.get("LOOKUP_TIMEOUT", "4"))
MAX_STREAM_BYTES = int(os.environ.get("MAX_STREAM_BYTES", str(200 * 1024 * 1024)))
KASPERSKY_API_KEY = os.environ.get("KASPERSKY_API_KEY", "").strip()
USE_CYMRU = os.environ.get("USE_CYMRU", "1") != "0"
BLOCKLIST_FILE = os.environ.get("BLOCKLIST_FILE", "/data/blocklist.txt")
LOG_FILE = os.environ.get("LOG_FILE", "/data/scan.log")
CACHE_SIZE = 5000
# .zip archives up to this size are opened and every file inside is checked
ZIP_MAX_BYTES = int(os.environ.get("ZIP_MAX_BYTES", str(25 * 1024 * 1024)))
ZIP_MAX_FILES = int(os.environ.get("ZIP_MAX_FILES", "50"))
ZIP_MAX_UNPACKED = int(os.environ.get("ZIP_MAX_UNPACKED", str(200 * 1024 * 1024)))

# Kaspersky verdicts that mean "this is a virus" (others are only logged)
KASPERSKY_BLOCK = {"Malware"}

log = logging.getLogger("vortexia-scan")
_pool = ThreadPoolExecutor(max_workers=4)
_cache: "OrderedDict[str, tuple[bool, str]]" = OrderedDict()


def setup_logging() -> None:
    handlers = [logging.StreamHandler()]
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        handlers.append(logging.FileHandler(LOG_FILE, encoding="utf-8"))
    except OSError:
        pass
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=handlers,
    )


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


# ---------- databases (each returns a reason string, or None when clean/unknown) ----------

def check_cymru(sha256: str):
    """Team Cymru MHR: <first 32>.<last 32>.hash.cymru.com -> 127.0.0.2 means malware."""
    name = f"{sha256[:32]}.{sha256[32:]}.hash.cymru.com"
    try:
        infos = socket.getaddrinfo(name, None, socket.AF_INET)
    except socket.gaierror:
        return None  # NXDOMAIN: not known as malware
    if any(info[4][0] == "127.0.0.2" for info in infos):
        return "TeamCymru"
    return None


def check_kaspersky(sha256: str):
    """Kaspersky OpenTIP hash lookup (only the fingerprint is sent)."""
    if not KASPERSKY_API_KEY:
        return None
    req = urllib.request.Request(
        "https://opentip.kaspersky.com/api/v1/search/hash?request=" + sha256,
        headers={"x-api-key": KASPERSKY_API_KEY, "user-agent": "vortexia-scan"},
    )
    try:
        with urllib.request.urlopen(req, timeout=LOOKUP_TIMEOUT) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None  # unknown file
        raise
    status = (data.get("FileGeneralInfo") or {}).get("FileStatus", "")
    zone = data.get("Zone", "")
    if status in KASPERSKY_BLOCK or zone == "Red":
        names = ",".join(d.get("DetectionName", "") for d in data.get("DetectionsInfo") or [])
        return "Kaspersky:" + (names or status or zone)
    if status and status not in ("Clean", "NotCategorized", "NoThreats"):
        log.info("kaspersky says %s for %s (allowed)", status, sha256)
    return None


async def run_check(name: str, func, sha256: str):
    loop = asyncio.get_running_loop()
    try:
        return await asyncio.wait_for(
            loop.run_in_executor(_pool, func, sha256), timeout=LOOKUP_TIMEOUT
        )
    except asyncio.TimeoutError:
        log.warning("%s timed out for %s (skipped)", name, sha256)
    except Exception as e:  # network errors, quota, bad answers -> skip
        log.warning("%s failed for %s: %s (skipped)", name, sha256, e)
    return None


async def verdict(sha256: str):
    if sha256 in _cache:
        _cache.move_to_end(sha256)
        return _cache[sha256]

    if sha256 in load_blocklist():
        result = (True, "LocalBlocklist")
    else:
        checks = []
        if USE_CYMRU:
            checks.append(run_check("cymru", check_cymru, sha256))
        if KASPERSKY_API_KEY:
            checks.append(run_check("kaspersky", check_kaspersky, sha256))
        reasons = [r for r in await asyncio.gather(*checks) if r]
        result = (bool(reasons), "+".join(reasons))

    _cache[sha256] = result
    while len(_cache) > CACHE_SIZE:
        _cache.popitem(last=False)
    return result


def zip_inner_hashes(data: bytes) -> list:
    """SHA-256 of every file inside a .zip (no files are written to disk).

    Limits protect the server from "zip bombs": at most ZIP_MAX_FILES files and
    ZIP_MAX_UNPACKED bytes in total are unpacked; encrypted files are skipped.
    """
    hashes = []
    unpacked = 0
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                if len(hashes) >= ZIP_MAX_FILES:
                    log.info("zip: more than %d files, rest not checked", ZIP_MAX_FILES)
                    break
                if info.flag_bits & 0x1:  # password-protected entry
                    log.info("zip: encrypted entry %r not checked", info.filename)
                    continue
                h = hashlib.sha256()
                try:
                    with zf.open(info) as f:
                        while True:
                            chunk = f.read(65536)
                            if not chunk:
                                break
                            unpacked += len(chunk)
                            if unpacked > ZIP_MAX_UNPACKED:
                                log.info("zip: unpacked size limit reached, rest not checked")
                                return hashes
                            h.update(chunk)
                except (zipfile.BadZipFile, NotImplementedError, RuntimeError, OSError) as e:
                    log.info("zip: cannot read %r: %s", info.filename, e)
                    continue
                hashes.append(h.hexdigest())
    except zipfile.BadZipFile:
        pass  # not a real zip archive
    return hashes


# ---------- clamd protocol ----------

async def read_command(reader: asyncio.StreamReader) -> bytes:
    """Commands look like b'zPING\\0', b'nPING\\n' or b'PING\\n'."""
    first = await reader.readexactly(1)
    if first == b"z":
        return (await reader.readuntil(b"\0"))[:-1]
    if first == b"n":
        return (await reader.readuntil(b"\n"))[:-1]
    return first + (await reader.readuntil(b"\n"))[:-1]


async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        cmd = await asyncio.wait_for(read_command(reader), timeout=30)
        if cmd == b"PING":
            writer.write(b"PONG\0")
        elif cmd == b"VERSION":
            writer.write(b"VortexiaScan 1.0\0")
        elif cmd == b"INSTREAM":
            started = time.monotonic()
            h = hashlib.sha256()
            total = 0
            zip_buf = bytearray()
            maybe_zip = None  # decided from the first bytes
            while True:
                size = struct.unpack(">I", await asyncio.wait_for(reader.readexactly(4), timeout=60))[0]
                if size == 0:
                    break
                total += size
                if total > MAX_STREAM_BYTES:
                    writer.write(b"INSTREAM size limit exceeded. ERROR\0")
                    return
                remaining = size
                while remaining:
                    chunk = await asyncio.wait_for(reader.read(min(remaining, 65536)), timeout=60)
                    if not chunk:
                        raise asyncio.IncompleteReadError(b"", remaining)
                    h.update(chunk)
                    remaining -= len(chunk)
                    if maybe_zip is None and len(zip_buf) + len(chunk) >= 4:
                        maybe_zip = bytes((zip_buf + chunk)[:4]) == b"PK\x03\x04"
                    if maybe_zip is not False:
                        if len(zip_buf) + len(chunk) <= ZIP_MAX_BYTES:
                            zip_buf += chunk
                        else:
                            maybe_zip = False
                            zip_buf = bytearray()
            sha256 = h.hexdigest()
            infected, reason = await verdict(sha256)
            if not infected and maybe_zip and zip_buf:
                loop = asyncio.get_running_loop()
                inner = await loop.run_in_executor(_pool, zip_inner_hashes, bytes(zip_buf))
                zip_buf = bytearray()
                results = await asyncio.gather(*(verdict(x) for x in inner))
                bad = [r for (bad_, r) in results if bad_]
                if bad:
                    infected, reason = True, "InZip-" + bad[0]
                log.info("zip %s: %d files inside checked", sha256, len(inner))
            ms = int((time.monotonic() - started) * 1000)
            if infected:
                log.warning("BLOCKED %s (%d bytes, %s, %d ms)", sha256, total, reason, ms)
                writer.write(f"stream: Vortexia.{reason} FOUND\0".encode())
            else:
                log.info("ok %s (%d bytes, %d ms)", sha256, total, ms)
                writer.write(b"stream: OK\0")
        else:
            writer.write(b"UNKNOWN COMMAND\0")
        await writer.drain()
    except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError):
        pass
    except Exception as e:
        log.error("connection error: %s", e)
    finally:
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def main() -> None:
    setup_logging()
    server = await asyncio.start_server(handle, LISTEN_HOST, LISTEN_PORT)
    sources = (["TeamCymru"] if USE_CYMRU else []) + (["Kaspersky"] if KASPERSKY_API_KEY else [])
    log.info("Vortexia Scan listening on %s:%d, databases: %s, local blocklist: %d hashes",
             LISTEN_HOST, LISTEN_PORT, ", ".join(sources) or "none", len(load_blocklist()))
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
