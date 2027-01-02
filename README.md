# Radio-Scanner

Turnkey VHF aviation scanner for **Raspberry Pi OS Lite (64-bit)**.
Captures airband audio via RTL-SDR, records MP3 files, and provides a simple web UI
for live tuning and configuration — all managed through systemd units.

## What It Does

- **Records** VHF airband (118–137 MHz) to MP3 files on disk.
- **Streams** live audio via Icecast for browser-based tuning.
- **Serves** a web UI (FastAPI + static HTML) for settings and playback.
- **Manages** TLS certificates with automatic SAN regeneration.
- **Cleans up** old recordings via a daily systemd timer.

## Hardware

| Component | Details |
|-----------|---------|
| SBC | Raspberry Pi 4 (verified) |
| SDR | RTL-SDR Blog V3 |
| Antenna | Wire (test) → Sirio GP 108-136 LB (production) |

> After switching to the outdoor antenna, re-check `gain` and consider an FM filter.

## Installation

```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/petrschneeweiss/radio-scanner.git
cd radio-scanner
sudo bash ./install.sh
sudo reboot
```

## Repository Structure

```text
radio-scanner/
├── install.sh                  # one-shot installer
├── config/                     # templates deployed by install.sh
│   ├── rtl_airband.conf.template
│   ├── icecast.xml.template
│   └── nginx-radio-scanner.conf.template
├── scripts/                    # root helper scripts
│   ├── radio-apply-request     # processes API requests (root)
│   └── radio-tls-cert          # generates TLS cert with SANs
├── systemd/                    # unit files
│   ├── radio-scanner.service   # main recording service
│   ├── radio-tuning.service    # live tuning stream service
│   ├── radio-api.service       # FastAPI web API
│   ├── radio-apply.path        # watches inbox for requests
│   ├── radio-apply.service     # applies requests as root
│   └── radio-icecast.service   # Icecast server (localhost only)
├── backend/
│   ├── app.py                  # FastAPI application
│   └── requirements.txt
└── web/
    ├── index.html              # recordings browser and Settings window
    ├── style.css               # CSS styles
    └── script.js               # JS scripts

```

## Deployed Layout on RPi

```text
/etc/radio-scanner/
├── rtl_airband.conf            # active scanner configuration
├── icecast.xml                 # Icecast config (generated, contains passwords)
├── icecast-source.pass         # source password for rtl_airband (root:root 600)
└── tls/
    ├── fullchain.pem           # TLS certificate
    └── privkey.pem             # TLS private key

/etc/nginx/
├── snippets/radio-san.conf     # server_name + cert paths (auto-generated)
└── sites-available/radio-scanner.conf

/usr/local/bin/
├── radio-apply-request         # root request processor
└── radio-tls-cert              # TLS certificate generator

/opt/radio-scanner/
├── venv/                       # Python virtual environment
└── backend/app.py              # deployed API code

/srv/radio-scanner/
├── web/                        # static HTML files served by nginx
│   ├── index.html
│   ├── style.css               # CSS styles
│   └── script.js               # JS scripts
└── recordings/                 # MP3 output directory

/run/radio-scanner/             # runtime (tmpfs, cleared on reboot)
├── inbox/                      # API writes JSON requests here
├── status/                     # root service writes results here
└── tuning.conf                 # live tuning config (contains password)
```

## Architecture

```
Browser → nginx → FastAPI (radio-api, user: radio-web)
                        │
                        ▼ writes JSON
               /run/radio-scanner/inbox/
                        │
                        ▼ triggers (systemd path unit)
               radio-apply.service (root)
                        │
                        ├─ validates request
                        ├─ writes config / restarts services
                        └─ writes result to status/
                        │
                        ▼
Browser polls GET /api/requests/{id} ← reads status/
```

The API has **no root privileges**. It only writes to `inbox/`. The root
service (`radio-apply`) picks up requests, validates them, applies changes,
and writes results to `status/`. The web UI polls for completion.

## Settings Password

Settings opens as a window above the recordings page. Protection is off after
installation; turn it on in **Settings → Access protection** (password entered
twice). After the window is closed, the same browser can reopen it without the
password for the configured number of minutes (default 5). The lock icon next to
**Settings** is closed when a password is required. Restarting `radio-api` locks
all browsers.

The password hash is stored in `/var/lib/radio-scanner-api/auth.json`. If you
forget the password, delete the file to turn protection off:

```bash
sudo rm /var/lib/radio-scanner-api/auth.json
```

## Key Configuration Files

| File | Purpose |
|------|---------|
| `/etc/radio-scanner/rtl_airband.conf` | Frequency, gain, squelch, recording params |
| `/etc/radio-scanner/scanner.env` | `RETENTION_DAYS=30`, 1–365, set in Settings (cleanup timer) |
| `/etc/nginx/sites-available/radio-scanner.conf` | nginx reverse proxy + TLS |

## Systemd Services

| Unit | Role |
|------|------|
| `radio-scanner.service` | Main recording (rtl_airband → MP3 files) |
| `radio-tuning.service` | Live tuning stream (rtl_airband → Icecast) |
| `radio-icecast.service` | Icecast server on localhost:8001 |
| `radio-api.service` | FastAPI web API on 127.0.0.1:8000 |
| `radio-apply.path` | Watches inbox, triggers apply service |
| `radio-apply.service` | Processes requests as root |
| `radio-cleanup.timer` | Daily cleanup of old recordings |
