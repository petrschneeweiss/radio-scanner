import io
import json
import calendar
import hashlib
import os
import re
import secrets
import socket
import stat
import subprocess
import threading
import time
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

# API does not run with root privileges. Requests are written to the inbox
# directory and results are read from the status directory. They are processed
# by the root service radio-apply.service, triggered by the path unit
# radio-apply.path (see scripts/radio-apply-request).
RUN_DIR = Path("/run/radio-scanner")
INBOX_DIR = RUN_DIR / "inbox"
STATUS_DIR = RUN_DIR / "status"
RECORDINGS_DIR = Path("/srv/radio-scanner/recordings")
CONF_PATH = Path("/etc/radio-scanner/rtl_airband.conf")
ENV_PATH = Path("/etc/radio-scanner/scanner.env")
CERT_PATH = Path("/etc/radio-scanner/tls/fullchain.pem")
REQUEST_ID_RE = re.compile(r"[0-9a-f]{32}")

# Password protection of Settings. STATE_DIRECTORY is set by systemd
# (StateDirectory= in radio-api.service) and survives reboots.
AUTH_PATH = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/radio-scanner-api")) / "auth.json"
SESSION_COOKIE = "radio_settings"
DEFAULT_UNLOCK_MINUTES = 5
# While the Settings window is open the browser refreshes its session every
# 20 s, but background tabs may be throttled to once a minute.
OPEN_WINDOW_MIN_SECONDS = 150
MAX_LOGIN_FAILURES = 5
LOGIN_BLOCK_SECONDS = 60

auth_lock = threading.Lock()
sessions: dict[str, float] = {}  # token -> expiry (time.monotonic)
login_failures: dict[str, tuple[int, float]] = {}  # client IP -> (count, last failure)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # /run/radio-scanner is created by RuntimeDirectory; subdirectories are
    # created here (owned by radio-web, so the API can write to them).
    INBOX_DIR.mkdir(parents=True, exist_ok=True)
    STATUS_DIR.mkdir(parents=True, exist_ok=True)
    yield


app = FastAPI(title="Radio Scanner API", lifespan=lifespan)


class ScannerConfig(BaseModel):
    freq_mhz: float = Field(..., ge=24.0, le=1766.0)
    gain: float = Field(..., ge=0.0, le=50.0)
    squelch_threshold: float = Field(..., ge=-200.0, le=0.0)
    filename_template: str = Field("LKVY", pattern=r"^[A-Za-z0-9_.-]+$")
    split_min_file_time: float = Field(1.0, ge=0.0, le=300.0)
    split_max_file_time: float = Field(3600.0, ge=10.0, le=86400.0)
    split_max_idle_time: float = Field(1.0, ge=0.1, le=60.0)
    split_tx_drop_shorter_than: float = Field(0.0, ge=0.0, le=300.0)
    retention_days: int = Field(..., ge=1, le=365)  # no default: it drives deletion


class SanRequest(BaseModel):
    sans: list[str]


class LoginRequest(BaseModel):
    password: str = Field(..., max_length=128)


class AuthSettings(BaseModel):
    enabled: bool
    password: str = Field("", max_length=128)  # empty = keep the current one
    password_repeat: str = Field("", max_length=128)
    timeout_minutes: int = Field(..., ge=1, le=1440)


def read_auth() -> dict:
    """Stored protection settings. A missing file means no protection.

    A damaged file raises, so the API fails closed instead of unlocking.
    """
    try:
        return json.loads(AUTH_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"timeout_minutes": DEFAULT_UNLOCK_MINUTES}


def write_auth(auth: dict) -> None:
    tmp = AUTH_PATH.with_name(".auth.json.tmp")
    tmp.write_text(json.dumps(auth), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, AUTH_PATH)


def hash_password(password: str, salt: bytes) -> str:
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1).hex()


def session_token(request: Request) -> str | None:
    """Token of a valid (not expired) session, otherwise None."""
    token = request.cookies.get(SESSION_COOKIE)
    with auth_lock:
        if token and sessions.get(token, 0) > time.monotonic():
            return token
    return None


def refresh_session(token: str, seconds: float) -> None:
    with auth_lock:
        if token in sessions:
            sessions[token] = time.monotonic() + seconds


def start_session(response: Response, auth: dict) -> None:
    token = secrets.token_urlsafe(32)
    now = time.monotonic()
    with auth_lock:
        for old in [t for t, expiry in sessions.items() if expiry <= now]:
            del sessions[old]
        sessions[token] = now + open_window_seconds(auth)
    response.set_cookie(
        SESSION_COOKIE, token, path="/api", secure=True, httponly=True, samesite="strict",
    )


def open_window_seconds(auth: dict) -> float:
    return max(auth["timeout_minutes"] * 60, OPEN_WINDOW_MIN_SECONDS)


def require_unlocked(request: Request) -> None:
    """Reject the request if Settings is password protected and locked."""
    auth = read_auth()
    if not auth.get("hash"):
        return
    token = session_token(request)
    if token is None:
        raise HTTPException(status_code=401, detail="Settings is locked")
    refresh_session(token, open_window_seconds(auth))


protected = [Depends(require_unlocked)]


@app.get("/api/auth/status")
def auth_status(request: Request):
    """Lock state for the lock icon. Does not extend the session."""
    auth = read_auth()
    enabled = bool(auth.get("hash"))
    return {
        "enabled": enabled,
        "unlocked": not enabled or session_token(request) is not None,
        "timeout_minutes": auth["timeout_minutes"],
    }


@app.post("/api/auth/login")
def auth_login(req: LoginRequest, request: Request, response: Response):
    auth = read_auth()
    if not auth.get("hash"):
        return {"ok": True}

    client = request.client.host if request.client else ""
    with auth_lock:
        count, last = login_failures.get(client, (0, 0.0))
        if time.monotonic() - last > LOGIN_BLOCK_SECONDS:
            count = 0
        if count >= MAX_LOGIN_FAILURES:
            raise HTTPException(status_code=429, detail="Too many attempts, wait a minute")
        # Counted before the check, so parallel requests cannot bypass the limit.
        login_failures[client] = (count + 1, time.monotonic())

    digest = hash_password(req.password, bytes.fromhex(auth["salt"]))
    if not secrets.compare_digest(digest, auth["hash"]):
        raise HTTPException(status_code=403, detail="Wrong password")

    with auth_lock:
        login_failures.pop(client, None)
    start_session(response, auth)
    return {"ok": True}


@app.post("/api/auth/touch", dependencies=protected)
def auth_touch():
    """Keep the session alive while the Settings window is open."""
    return {"ok": True}


@app.post("/api/auth/leave")
def auth_leave(request: Request):
    """The Settings window was closed, start the unlock countdown."""
    if token := session_token(request):
        refresh_session(token, read_auth()["timeout_minutes"] * 60)
    return {"ok": True}


@app.post("/api/auth/lock")
def auth_lock_now(request: Request, response: Response):
    with auth_lock:
        sessions.pop(request.cookies.get(SESSION_COOKIE, ""), None)
    response.delete_cookie(SESSION_COOKIE, path="/api")
    return {"ok": True}


@app.post("/api/auth/settings", dependencies=protected)
def save_auth_settings(req: AuthSettings, response: Response):
    auth = read_auth()
    new_auth = {"timeout_minutes": req.timeout_minutes}
    password_changed = False

    if req.enabled:
        if req.password or req.password_repeat:
            if req.password != req.password_repeat:
                raise HTTPException(status_code=400, detail="Passwords do not match")
            if len(req.password) < 4:
                raise HTTPException(status_code=400, detail="Password must have at least 4 characters")
            salt = secrets.token_bytes(16)
            new_auth["salt"] = salt.hex()
            new_auth["hash"] = hash_password(req.password, salt)
            password_changed = True
        elif auth.get("hash"):
            new_auth["salt"] = auth["salt"]
            new_auth["hash"] = auth["hash"]
        else:
            raise HTTPException(status_code=400, detail="Enter the password twice")

    write_auth(new_auth)

    # A new or removed password ends all sessions. The browser that has just
    # set a password stays unlocked.
    if password_changed or not req.enabled:
        with auth_lock:
            sessions.clear()
    if password_changed:
        start_session(response, new_auth)
    return {"ok": True}


def enqueue(action: str, payload: dict) -> str:
    """Write a request to inbox atomically (tmp file + rename)."""
    request_id = secrets.token_hex(16)
    body = json.dumps({"id": request_id, "action": action, **payload}).encode("utf-8")
    tmp = INBOX_DIR / f".{request_id}.tmp"
    tmp.write_bytes(body)
    # Time prefix ensures correct processing order.
    os.replace(tmp, INBOX_DIR / f"{time.time_ns():020d}-{request_id}.json")
    return request_id


def parse_conf(path: Path) -> dict:
    data = {
        "freq_mhz": 119.605,
        "gain": 32.8,
        "squelch_threshold": -30,
        "filename_template": "LKVY",
        "split_min_file_time": 1.0,
        "split_max_file_time": 3600.0,
        "split_max_idle_time": 1.0,
        "split_tx_drop_shorter_than": 0.0,
    }
    if not path.exists():
        return data

    text = path.read_text(encoding="utf-8", errors="ignore")
    if m := re.search(r"\bgain\s*=\s*([0-9]+(?:[.,][0-9]+)?)", text):
        data["gain"] = float(m.group(1).replace(",", "."))
    if m := re.search(r"\bfreq\s*=\s*([0-9]+(?:[.,][0-9]+)?)", text):
        data["freq_mhz"] = float(m.group(1).replace(",", "."))
    elif m := re.search(r"\bcenterfreq\s*=\s*([0-9]+)", text):
        data["freq_mhz"] = round(int(m.group(1)) / 1_000_000, 3)
    if m := re.search(r"\bsquelch_threshold\s*=\s*(-?[0-9]+)", text):
        data["squelch_threshold"] = int(m.group(1))
    if m := re.search(r'filename_template\s*=\s*"([^"]+)"', text):
        data["filename_template"] = m.group(1)
    if m := re.search(r"\bsplit_min_file_time\s*=\s*([0-9.]+)", text):
        data["split_min_file_time"] = float(m.group(1))
    if m := re.search(r"\bsplit_max_file_time\s*=\s*([0-9.]+)", text):
        data["split_max_file_time"] = float(m.group(1))
    if m := re.search(r"\bsplit_max_idle_time\s*=\s*([0-9.]+)", text):
        data["split_max_idle_time"] = float(m.group(1))
    if m := re.search(r"\bsplit_tx_drop_shorter_than\s*=\s*([0-9.]+)", text):
        data["split_tx_drop_shorter_than"] = float(m.group(1))
    return data


def read_retention_days() -> int:
    """Read RETENTION_DAYS from scanner.env, fallback to 30.

    RETENTION_HOURS was written by older versions and is rounded up to whole
    days. It is removed from the file on the next save.
    """
    if not ENV_PATH.exists():
        return 30
    values = {}
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        key, _, value = line.strip().partition("=")
        try:
            values[key] = int(value.strip())
        except ValueError:
            pass
    if "RETENTION_HOURS" in values:
        return -(-values["RETENTION_HOURS"] // 24)
    return values.get("RETENTION_DAYS", 30)

def normalize_san(part: str) -> str:
    # OpenSSL outputs IP as "IP Address:x"; our validation expects "IP:x".
    part = part.strip()
    if part.startswith("IP Address:"):
        return "IP:" + part[len("IP Address:"):]
    return part


@app.get("/api/config", dependencies=protected)
def get_config():
    data = parse_conf(CONF_PATH)
    data["retention_days"] = read_retention_days()
    return data


def calculate_duration(name: str, mtime: int) -> float:
    """Calculate duration from filename start time and file modification time.

    RTL-SDR-Airband closes the file shortly after transmission ends, so mtime
    approximates the recording end time (typically 1-2 s late). Good enough
    for an indicative value and needs no file reads.
    """
    m = re.search(r'_(\d{8})_(\d{6})', name)
    if not m:
        return 0.0
    try:
        start_dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S")
        start_ts = calendar.timegm(start_dt.timetuple())
        return max(0.0, round(mtime - start_ts, 1))
    except ValueError:
        return 0.0


class DownloadRequest(BaseModel):
    files: list[str] = Field(..., min_length=1)


def sanitize_filename(name: str) -> str:
    """Remove path separators and special characters."""
    return re.sub(r'[/\\:*?"<>|]', '_', name)


@app.post("/api/download")
def download_recordings(req: DownloadRequest):
    """Return a single MP3 directly, or a ZIP archive of selected recordings.

    Single file: returned as-is with its original filename.
    Multiple files: ZIP stored (no compression), filename format:
        recordings_<start_date>-<end_date>_<count>.zip
    """
    if not req.files:
        raise HTTPException(status_code=400, detail="No files selected")
    
    # Validate files and extract timestamps
    valid_files = []
    timestamps = []
    
    for name in req.files:
        safe_name = sanitize_filename(name)
        file_path = RECORDINGS_DIR / safe_name
        if not file_path.is_file():
            raise HTTPException(status_code=404, detail=f"File not found: {safe_name}")
        valid_files.append(safe_name)

        # Extract date from filename (format: LKVY_YYYYMMDD_HHMMSS.mp3)
        m = re.search(r'_(\d{8})_\d{6}', safe_name)
        if m:
            try:
                dt = datetime.strptime(m.group(1), "%Y%m%d")
                timestamps.append(dt)
            except ValueError:
                pass

    # Single file: return directly without zipping
    if len(valid_files) == 1:
        file_path = RECORDINGS_DIR / valid_files[0]
        return FileResponse(
            path=file_path,
            media_type="audio/mpeg",
            filename=valid_files[0],
        )

    # Multiple files: create ZIP with date-only range
    if timestamps:
        start = min(timestamps).strftime("%Y%m%d")
        end = max(timestamps).strftime("%Y%m%d")
        count = len(valid_files)
        zip_filename = f"recordings_{start}-{end}_{count}.zip"
    else:
        fallback_ts = datetime.utcnow().strftime("%Y%m%d")
        zip_filename = f"recordings_{fallback_ts}_{len(valid_files)}.zip"
    
    # Create ZIP in memory (stored, no compression)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_STORED) as zf:
        for name in valid_files:
            file_path = RECORDINGS_DIR / name
            zf.write(file_path, name)
    
    buffer.seek(0)
    
    return StreamingResponse(
        buffer,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{zip_filename}"'}
    )


@app.get("/api/recordings")
def list_recordings(if_none_match: str | None = Header(None)):
    if not RECORDINGS_DIR.is_dir():
        return {"files": []}

    entries: list[tuple[str, os.stat_result]] = []
    with os.scandir(RECORDINGS_DIR) as it:
        for entry in it:
            if not entry.name.endswith(".mp3"):
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                continue
            entries.append((entry.name, st))

    entries.sort(key=lambda item: item[1].st_mtime, reverse=True)

    # ETag lets the client skip the download while the directory is unchanged.
    digest = hashlib.sha1()
    for name, st in entries:
        digest.update(f"{name}:{st.st_size}:{int(st.st_mtime)}\n".encode())
    etag = f'"{digest.hexdigest()}"'
    # nginx may turn the ETag into a weak one (W/ prefix) when it compresses.
    if if_none_match and if_none_match.removeprefix("W/") == etag:
        return Response(status_code=304, headers={"ETag": etag})

    # Duration is calculated from filename timestamp and mtime
    items = [
        {
            "name": name,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "duration": calculate_duration(name, int(st.st_mtime)),
        }
        for name, st in entries
    ]
    return JSONResponse({"files": items}, headers={"ETag": etag})


@app.post("/api/config", status_code=202, dependencies=protected)
def save_config(cfg: ScannerConfig):
    return {"request_id": enqueue("record", cfg.model_dump())}


@app.post("/api/tuning/start", status_code=202, dependencies=protected)
def start_tuning(cfg: ScannerConfig):
    return {"request_id": enqueue("tuning-start", cfg.model_dump())}


@app.post("/api/tuning/stop", status_code=202, dependencies=protected)
def stop_tuning():
    return {"request_id": enqueue("tuning-stop", {})}


@app.get("/api/requests/{request_id}")
def request_status(request_id: str):
    if not REQUEST_ID_RE.fullmatch(request_id):
        raise HTTPException(status_code=400, detail="Invalid request ID")
    status_file = STATUS_DIR / f"{request_id}.json"
    if status_file.exists():
        return json.loads(status_file.read_text(encoding="utf-8"))
    if any(INBOX_DIR.glob(f"*-{request_id}.json")):
        return {"id": request_id, "state": "queued"}
    raise HTTPException(status_code=404, detail="Unknown request")


@app.get("/api/tls/info", dependencies=protected)
def tls_info():
    defaults = [f"DNS:{socket.gethostname()}"]
    if not CERT_PATH.exists():
        return {"sans": defaults}
    out = subprocess.run(
        ["openssl", "x509", "-in", str(CERT_PATH), "-noout", "-ext", "subjectAltName"],
        capture_output=True, text=True, timeout=10,
    )
    body = out.stdout.replace("X509v3 Subject Alternative Name:", "")
    sans = [normalize_san(part) for part in body.split(",") if part.strip()]
    return {"sans": sans or defaults}


@app.post("/api/tls/regenerate", status_code=202, dependencies=protected)
def regenerate_tls(req: SanRequest):
    if not req.sans:
        raise HTTPException(status_code=400, detail="Missing SAN entries")
    for entry in req.sans:
        if not re.fullmatch(r"(DNS:[A-Za-z0-9.-]+|IP:[0-9a-fA-F:.]+)", entry):
            raise HTTPException(status_code=400, detail=f"Invalid SAN: {entry}")
    return {"request_id": enqueue("tls-regen", {"sans": req.sans})}


def timedatectl(*args: str) -> str:
    """Run timedatectl (no root required), return "" on any failure."""
    try:
        result = subprocess.run(
            ["timedatectl", *args], capture_output=True, text=True, timeout=5,
        )
    except (subprocess.TimeoutExpired, OSError):
        return ""
    return result.stdout.strip() if result.returncode == 0 else ""


def read_time_status() -> dict:
    """Current system time and the NTP server used by systemd-timesyncd."""
    synchronized = timedatectl("show", "--property=NTPSynchronized", "--value") == "yes"
    server = ""
    if synchronized:
        server = (
            timedatectl("show-timesync", "--property=ServerName", "--value")
            or timedatectl("show-timesync", "--property=ServerAddress", "--value")
        )
    return {"epoch": time.time(), "synchronized": synchronized, "server": server}


@app.get("/api/status")
def get_status():
    """Return system status: time, disk usage, recordings summary, and service state."""
    import shutil

    # Disk usage for the volume containing recordings
    disk_total = 0
    disk_used = 0
    disk_free = 0
    if RECORDINGS_DIR.exists():
        try:
            usage = shutil.disk_usage(RECORDINGS_DIR)
            disk_total = usage.total
            disk_used = usage.used
            disk_free = usage.free
        except OSError:
            pass

    # Recordings summary: count and total size
    recordings_count = 0
    recordings_size = 0
    recordings_ok = False
    if RECORDINGS_DIR.is_dir():
        try:
            with os.scandir(RECORDINGS_DIR) as it:
                for entry in it:
                    if not entry.name.endswith(".mp3"):
                        continue
                    try:
                        st = entry.stat()
                    except OSError:
                        continue
                    recordings_count += 1
                    recordings_size += st.st_size
            recordings_ok = True
        except OSError:
            pass

    # Service state via systemctl (no root required for is-active)
    service_state = "unknown"
    try:
        result = subprocess.run(
            ["systemctl", "is-active", "radio-scanner.service"],
            capture_output=True, text=True, timeout=5,
        )
        service_state = result.stdout.strip() or "unknown"
    except (subprocess.TimeoutExpired, OSError):
        pass

    return {
        "disk": {
            "total_bytes": disk_total,
            "used_bytes": disk_used,
            "free_bytes": disk_free,
        },
        "recordings": {
            "ok": recordings_ok,
            "count": recordings_count,
            "total_size_bytes": recordings_size,
        },
        "service": {
            "state": service_state,
        },
        # Read last, so the timestamp is as close to the response as possible.
        "time": read_time_status(),
    }
