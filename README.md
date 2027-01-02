# Radio-Scanner

Turnkey VHF aviation scanner for **Raspberry Pi OS Lite (64-bit)**.
Captures airband audio via RTL-SDR, records MP3 files, and provides a simple web UI
for live tuning and configuration — all managed through systemd units.

## About

This application records **aviation radio communication at flying club
airfields**. It was developed for **Aeroklub Vyškov, Czechia**.

The goal was a simple, low-cost system that:

- records radio communication,
- automatically splits it into separate transmissions,
- saves them as MP3 files.

The whole solution runs on a mini computer such as a Raspberry Pi with an
RTL-SDR dongle. Recordings are accessible through a **web interface** and over
**SFTP** (SFTP access is [still in development](#sftp-access)).

> **Project status:** under development.

> **Easy to deploy:** installation is kept as simple as possible — a single
> script does the setup, so anyone who can flash an SD card and type a few
> commands in a terminal should be able to manage it. See
> [Prerequisites](#prerequisites) and [Installation](#installation).

## Screenshots

*Taken with demo data.*

**Recordings**

![Web page with the list of recordings](docs/images/web-recordings.png)

**Settings**

<img src="docs/images/web-settings.png" alt="Settings window" width="500">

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

> 📷 *Photo of the Raspberry Pi, RTL-SDR dongle and antenna — to be added.*

## Prerequisites

You need:

- the hardware listed above, a power supply and a microSD card,
- a computer with an SD card reader,
- a network with internet access for the Raspberry Pi (the installation
  downloads packages, and the clock is set from the internet).

### 1. Prepare the SD card

1. Download and install [Raspberry Pi Imager](https://www.raspberrypi.com/software/).
2. Choose your Raspberry Pi model.
3. As the operating system choose **Raspberry Pi OS (other) → Raspberry Pi OS
   Lite (64-bit)**.
4. Choose the SD card as the storage.
5. In the OS customisation step set the hostname (for example `scanner`), user
   name and password, Wi-Fi (not needed with a network cable) and **enable SSH**.
6. Write the card.

> 📷 *Screenshots of Raspberry Pi Imager — to be added.*

### 2. Start the Raspberry Pi

1. Insert the SD card, plug in the RTL-SDR dongle with the antenna and connect
   the power.
2. From your computer open a terminal (PowerShell on Windows) and log in, using
   the user name and hostname you have set:

```bash
ssh user@scanner.local
```

## Installation

```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/petrschneeweiss/radio-scanner.git
cd radio-scanner
sudo bash ./install.sh
sudo reboot
```

Run these commands on the Raspberry Pi. The first installation takes a while,
because RTL-SDR-Airband is compiled from source.

## First Steps

1. Open `https://<IP address of the Raspberry Pi>` in a web browser. The address
   can be found in your router, or by running `hostname -I` on the Raspberry Pi.
2. The browser shows a **certificate warning**, see [below](#certificate).
   Continue to the page.
3. Click **Settings**, enter the frequency of your airfield and adjust gain and
   squelch. **Listen while tuning** plays the live signal, recording is paused
   meanwhile.
4. Click **Save and start recording**.
5. Optionally protect Settings with a [password](#settings-password).

### Certificate

The installation creates a **self-signed** TLS certificate. The connection is
encrypted, but the browser cannot verify who issued the certificate, so it shows
a warning. The names and addresses in the certificate can be changed in
**Settings → TLS SAN Certificate**.

> 🚧 Certificate handling is still in development.

## SFTP Access

> 🚧 **In development.** The installation already prepares a read-only SFTP
> area for the `sftp-radio` group, but it does not create or configure any SFTP
> user yet.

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
│   ├── radio-rename-recording  # removes the leading "_" from recording names
│   └── radio-tls-cert          # generates TLS cert with SANs
├── systemd/                    # unit files
│   ├── radio-scanner.service   # main recording service
│   ├── radio-tuning.service    # live tuning stream service
│   ├── radio-api.service       # FastAPI web API
│   ├── radio-apply.path        # watches inbox for requests
│   ├── radio-apply.service     # applies requests as root
│   ├── radio-icecast.service   # Icecast server (localhost only)
│   ├── radio-rename.path       # watches for new recordings
│   └── radio-rename.service    # renames them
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
├── radio-rename-recording      # renames new recordings
└── radio-tls-cert              # TLS certificate generator

/opt/radio-scanner/
├── venv/                       # Python virtual environment
└── backend/app.py              # deployed API code

/srv/radio-scanner/
├── web/                        # static HTML files served by nginx
│   ├── index.html
│   ├── style.css               # CSS styles
│   └── script.js               # JS scripts
└── recordings/                 # MP3 output, YYYYMMDD_HHMMSS.mp3 (UTC)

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
| `radio-rename.path` | Renames new recordings to `YYYYMMDD_HHMMSS.mp3` |

## Legal Notice

Rules for receiving, recording, storing and sharing radio communication differ
between countries. **Whoever installs or operates this software and hardware is
solely responsible for complying with all applicable laws and for obtaining any
required permissions.** The authors accept no responsibility or liability for
how it is used.

## Built With

This project relies on the work of these projects, each under its own license:

| Project | Used for |
|---------|----------|
| [RTLSDR-Airband](https://github.com/szpajder/RTLSDR-Airband) | receiving, squelch, splitting and MP3 recording |
| [rtl-sdr](https://osmocom.org/projects/rtl-sdr/wiki) | driver for the RTL-SDR dongle |
| [LAME](https://lame.sourceforge.io/) | MP3 encoding |
| [Icecast](https://icecast.org/) and [libshout](https://icecast.org/download/) | live listening while tuning |
| [FFTW](https://www.fftw.org/) | signal processing |
| [libconfig](https://github.com/hyperrealm/libconfig) | RTLSDR-Airband configuration files |
| [FastAPI](https://fastapi.tiangolo.com/), [Uvicorn](https://www.uvicorn.org/), [Pydantic](https://docs.pydantic.dev/) | web API |
| [nginx](https://nginx.org/) | web server and reverse proxy |
| [OpenSSL](https://www.openssl.org/) | TLS certificates |
| [Raspberry Pi OS](https://www.raspberrypi.com/software/) | operating system |

## License

The code in this repository is released under the [MIT License](LICENSE). The
projects listed above keep their own licenses (RTLSDR-Airband, for example, is
licensed under the GPL).
