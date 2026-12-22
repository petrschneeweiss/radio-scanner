import re
import socket
import subprocess
from pathlib import Path
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

RECORDINGS_DIR = Path("/srv/radio-scanner/recordings")
TUNING_TMP_DIR = Path("/tmp/radio-scanner-tuning")
CONF_PATH = Path("/etc/radio-scanner/rtl_airband.conf")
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
    gain_str = f"{cfg.gain:.1f}".replace(",", ".")
    squelch_int = int(round(cfg.squelch_threshold))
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
    else:
        outputs = f"""
        outputs:
        (
          {{
            type = "file";
            directory = "{TUNING_TMP_DIR}";
            filename_template = "tuning.mp3";
            bitrate = {cfg.mp3_bitrate};
          }}
        );"""
    return f"""devices:
(
  {{
    type = "rtlsdr";
    index = 0;
    centerfreq = {centerfreq};
    gain = {gain_str};
    correction = 0;

    channels:
    (
      {{
        freq = {cfg.freq_mhz:.3f};
        squelch_threshold = {squelch_int};{outputs}
      }}
    );
  }}
);
"""


def parse_conf(path: Path) -> dict:
    data = {
        "freq_mhz": 119.605,
        "gain": 32.8,
        "squelch_threshold": -30,
        "mp3_bitrate": 128,
        "filename_template": "%y%m%d_%H%M%S.mp3",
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
    return data


@app.get("/api/config")
def get_config():
    return parse_conf(CONF_PATH)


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
