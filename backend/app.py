import io
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import time
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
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
    mp3_bitrate: int = Field(128, ge=32, le=320)
    filename_template: str = Field("LKVY", pattern=r"^[A-Za-z0-9_.-]+$")
    split_min_file_time: float = Field(1.0, ge=0.0, le=300.0)
    split_max_file_time: float = Field(3600.0, ge=10.0, le=86400.0)
    split_max_idle_time: float = Field(1.0, ge=0.1, le=60.0)
    split_tx_drop_shorter_than: float = Field(0.0, ge=0.0, le=300.0)
    retention_hours: int = Field(720, ge=1, le=8760)  # 1 hour to 1 year


class SanRequest(BaseModel):
    sans: list[str]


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
        "mp3_bitrate": 96,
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
    if m := re.search(r"\bbitrate\s*=\s*([0-9]+)", text):
        data["mp3_bitrate"] = int(m.group(1))
    if m := re.search(r"\bsplit_min_file_time\s*=\s*([0-9.]+)", text):
        data["split_min_file_time"] = float(m.group(1))
    if m := re.search(r"\bsplit_max_file_time\s*=\s*([0-9.]+)", text):
        data["split_max_file_time"] = float(m.group(1))
    if m := re.search(r"\bsplit_max_idle_time\s*=\s*([0-9.]+)", text):
        data["split_max_idle_time"] = float(m.group(1))
    if m := re.search(r"\bsplit_tx_drop_shorter_than\s*=\s*([0-9.]+)", text):
        data["split_tx_drop_shorter_than"] = float(m.group(1))
    return data


def read_retention_hours() -> int:
    """Read RETENTION_HOURS from scanner.env, fallback to 720 (30 days)."""
    if not ENV_PATH.exists():
        return 720
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("RETENTION_HOURS="):
            try:
                return int(line.split("=", 1)[1].strip())
            except ValueError:
                pass
    # Fallback: try RETENTION_DAYS and convert to hours
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("RETENTION_DAYS="):
            try:
                return int(line.split("=", 1)[1].strip()) * 24
            except ValueError:
                pass
    return 720


def normalize_san(part: str) -> str:
    # OpenSSL outputs IP as "IP Address:x"; our validation expects "IP:x".
    part = part.strip()
    if part.startswith("IP Address:"):
        return "IP:" + part[len("IP Address:"):]
    return part


@app.get("/api/config")
def get_config():
    data = parse_conf(CONF_PATH)
    data["retention_hours"] = read_retention_hours()
    return data


def estimate_mp3_duration(path: Path, file_size: int) -> float:
    """Estimate MP3 duration from file size and bitrate.

    Instead of decoding the entire file, we probe the first few frames
    to determine average bitrate, then extrapolate from file size.
    Falls back to 0.0 on failure.
    """
    # Common LAME bitrate table (kbps) indexed by MPEG1 Layer3 index.
    # For other modes we fall back to a generic average.
    BITRATES_V1L3 = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0
    ]
    BITRATES_V2L3 = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0
    ]

    try:
        with open(path, "rb") as f:
            # Read enough for a few frames to find a valid sync.
            data = f.read(8192)
    except OSError:
        return 0.0

    # Search for frame sync (0xFFE* or 0xFFF*)
    for i in range(min(len(data) - 4, 4096)):
        if data[i] == 0xFF and (data[i + 1] & 0xE0) == 0xE0:
            header = data[i:i + 4]
            version_bits = (header[1] >> 3) & 0x03
            # 0 = MPEG 2.5, 2 = MPEG 2, 3 = MPEG 1
            if version_bits == 1:
                continue  # reserved
            layer_bits = (header[1] >> 1) & 0x03
            if layer_bits == 0:
                continue  # reserved (Layer I)
            bitrate_index = (header[2] >> 4) & 0x0F
            if bitrate_index == 0 or bitrate_index == 15:
                continue

            if version_bits in (0, 2):
                bitrate_kbps = BITRATES_V2L3[bitrate_index]
            else:
                bitrate_kbps = BITRATES_V1L3[bitrate_index]

            if bitrate_kbps <= 0:
                continue

            # Average bitrate in bytes/sec
            bytes_per_sec = (bitrate_kbps * 1000) / 8
            if bytes_per_sec > 0 and file_size > 0:
                return round(file_size / bytes_per_sec, 1)
            break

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
def list_recordings():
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
    items = [
        {
            "name": name,
            "size": st.st_size,
            "mtime": int(st.st_mtime),
            "duration": estimate_mp3_duration(RECORDINGS_DIR / name, st.st_size),
        }
        for name, st in entries
    ]
    return {"files": items}


@app.post("/api/config", status_code=202)
def save_config(cfg: ScannerConfig):
    return {"request_id": enqueue("record", cfg.model_dump())}


@app.post("/api/tuning/start", status_code=202)
def start_tuning(cfg: ScannerConfig):
    return {"request_id": enqueue("tuning-start", cfg.model_dump())}


@app.post("/api/tuning/stop", status_code=202)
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


@app.get("/api/tls/info")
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


@app.post("/api/tls/regenerate", status_code=202)
def regenerate_tls(req: SanRequest):
    if not req.sans:
        raise HTTPException(status_code=400, detail="Missing SAN entries")
    for entry in req.sans:
        if not re.fullmatch(r"(DNS:[A-Za-z0-9.-]+|IP:[0-9a-fA-F:.]+)", entry):
            raise HTTPException(status_code=400, detail=f"Invalid SAN: {entry}")
    return {"request_id": enqueue("tls-regen", {"sans": req.sans})}


@app.get("/api/status")
def get_status():
    """Return system status: disk usage, recordings summary, and service state."""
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
            "count": recordings_count,
            "total_size_bytes": recordings_size,
        },
        "service": {
            "state": service_state,
        },
    }
