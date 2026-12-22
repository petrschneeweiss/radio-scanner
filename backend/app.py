import re
import socket
import subprocess
from pathlib import Path
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

RECORDINGS_DIR = Path("/srv/radio-scanner/recordings")
CERT_PATH = Path("/etc/radio-scanner/tls/fullchain.pem")
HELPER_APPLY = "/usr/local/bin/radio-apply-config"
HELPER_TLS = "/usr/local/bin/radio-tls-cert"

app = FastAPI(title="Radio Scanner API")


class ScannerConfig(BaseModel):
    freq_mhz: float = Field(..., ge=24.0, le=1766.0)
    gain: float = Field(..., ge=0.0, le=50.0)
    squelch_threshold: float = Field(..., le=0.0)
    mp3_bitrate: int = Field(128, ge=32, le=320)
    filename_template: str = Field("%y%m%d_%H%M%S.mp3")


class SanRequest(BaseModel):
    sans: list[str]


def render_conf(cfg: ScannerConfig, record: bool) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_%.-]+\.mp3", cfg.filename_template):
        raise HTTPException(status_code=400, detail="Neplatný filename_template")
    centerfreq = int(round(cfg.freq_mhz * 1_000_000))
    outputs = ""
    if record:
        outputs = f"""
        outputs:
        (
          {{
            type = "file";
            directory = "{RECORDINGS_DIR}";
            filename_template = "{cfg.filename_template}";
            bitrate = {cfg.mp3_bitrate};
          }}
        );"""
    return f"""devices:
(
  {{
    type = "rtlsdr";
    index = 0;
    centerfreq = {centerfreq};
    gain = {cfg.gain};
    correction = 0;

    channels:
    (
      {{
        freq = {cfg.freq_mhz:.3f};
        squelch_threshold = {cfg.squelch_threshold:.1f};{outputs}
      }}
    );
  }}
);
"""


@app.get("/api/recordings")
def list_recordings():
    if not RECORDINGS_DIR.exists():
        return {"files": []}
    items = []
    for p in sorted(RECORDINGS_DIR.glob("*.mp3"), key=lambda x: x.stat().st_mtime, reverse=True):
        if p.name.endswith(".tmp"):
            continue
        st = p.stat()
        items.append({"name": p.name, "size": st.st_size, "mtime": int(st.st_mtime)})
    return {"files": items}


@app.post("/api/config")
def save_config(cfg: ScannerConfig):
    payload = render_conf(cfg, record=True).encode("utf-8")
    proc = subprocess.run(["sudo", "-n", HELPER_APPLY, "record"], input=payload, capture_output=True)
    if proc.returncode != 0:
        raise HTTPException(status_code=500, detail=proc.stderr.decode("utf-8", "ignore"))
    return {"status": "ok", "centerfreq": int(round(cfg.freq_mhz * 1_000_000))}


@app.post("/api/tuning/start")
def start_tuning(cfg: ScannerConfig):
    payload = render_conf(cfg, record=False).encode("utf-8")
    proc = subprocess.run(["sudo", "-n", HELPER_APPLY, "tuning-start"], input=payload, capture_output=True)
    if proc.returncode != 0:
        raise HTTPException(status_code=500, detail=proc.stderr.decode("utf-8", "ignore"))
    return {"status": "tuning"}


@app.post("/api/tuning/stop")
def stop_tuning():
    proc = subprocess.run(["sudo", "-n", HELPER_APPLY, "tuning-stop"], capture_output=True)
    if proc.returncode != 0:
        raise HTTPException(status_code=500, detail=proc.stderr.decode("utf-8", "ignore"))
    return {"status": "recording"}


@app.get("/api/tls/info")
def tls_info():
    defaults = [f"DNS:{socket.gethostname()}"]
    if not CERT_PATH.exists():
        return {"sans": defaults}
    out = subprocess.run(
        ["openssl", "x509", "-in", str(CERT_PATH), "-noout", "-ext", "subjectAltName"],
        capture_output=True, text=True
    )
    sans = [part.strip() for part in out.stdout.replace("X509v3 Subject Alternative Name:", "").split(",") if part.strip()]
    return {"sans": sans or defaults}


@app.post("/api/tls/regenerate")
def regenerate_tls(req: SanRequest):
    if not req.sans:
        raise HTTPException(status_code=400, detail="Chybí SAN položky")
    for entry in req.sans:
        if not re.fullmatch(r"(DNS:[A-Za-z0-9.-]+|IP:[0-9a-fA-F:.]+)", entry):
            raise HTTPException(status_code=400, detail=f"Neplatný SAN: {entry}")
    proc = subprocess.run(["sudo", "-n", HELPER_TLS, *req.sans], capture_output=True)
    if proc.returncode != 0:
        raise HTTPException(status_code=500, detail=proc.stderr.decode("utf-8", "ignore"))
    return {"status": "ok", "sans": req.sans}
