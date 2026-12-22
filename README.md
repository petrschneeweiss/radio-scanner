# radio-scanner

Samostatná „turnkey“ instalace VHF leteckého scanneru na **Raspberry Pi OS Lite (64-bit)** postavená nad `RTLSDR-Airband`, `systemd` jednotkami a izolovaným SFTP přístupem pro stahování nahrávek.

## Hardware a provozní poznámky
- **Cílový hardware:** Raspberry Pi 4 + RTL-SDR dongle (ověřováno na řadě Blog V3).
- **Anténa:** dočasně kus drátu pro testy; cílově venkovní **Sirio GP 108-136 LB** (po přechodu hlídat `gain` a případný FM filtr).
- **Konfigurace:** `/etc/radio-scanner/rtl_airband.conf` (v repu je šablona s `correction = 0` a výchozím kanálem) a `/etc/radio-scanner/scanner.env` (`RETENTION_DAYS=30`).

## Čistá instalace
1. Nainstaluj `git` (na čerstvém RPi OS Lite nebývá předinstalovaný):
   ```bash
   sudo apt-get update && sudo apt-get install -y git
   git clone https://github.com/petrschneeweiss/radio-scanner.git

   bash -n install.sh && sudo bash ./install.sh


git clone [https://github.com/petrschneeweiss/radio-scanner.git](https://github.com/petrschneeweiss/radio-scanner.git)
cd radio-scanner
bash -n install.sh
./install.sh
sudo reboot


## Struktura repozitáře
```text
radio-scanner/
├── install.sh
├── config/
│   ├── rtl_airband.conf.template
│   ├── icecast.xml.template
│   └── nginx-radio-scanner.conf.template
├── scripts/
│   ├── radio-apply-request
│   └── radio-tls-cert
├── systemd/
│   ├── radio-scanner.service
│   ├── radio-tuning.service
│   ├── radio-api.service
│   ├── radio-apply.path
│   ├── radio-apply.service
│   └── radio-icecast.service
├── backend/
│   ├── app.py
│   └── requirements.txt
└── web/
    ├── index.html
    └── settings.html


Placing on RPi
/etc/radio-scanner/
├── rtl_airband.conf
├── icecast.xml            # generuje install.sh, obsahuje hesla
├── icecast-source.pass    # heslo zdroje pro rtl_airband (root, 600)
└── tls/
    ├── fullchain.pem
    └── privkey.pem

/etc/nginx/
├── snippets/
│   └── radio-san.conf
└── sites-available/
    └── radio-scanner.conf

/usr/local/bin/
├── radio-apply-request
└── radio-tls-cert

/opt/radio-scanner/
├── venv/
└── backend/
    └── app.py

/srv/radio-scanner/
├── web/
│   ├── index.html
│   └── settings.html
└── recordings/

/run/radio-scanner/
├── inbox/        # požadavky z API (zapisuje radio-web)
├── status/       # výsledky požadavků (zapisuje root služba)
└── tuning.conf

Architektura: API nemá root oprávnění. Zapíše JSON do inbox/, radio-apply.path
spustí radio-apply.service (root), který požadavek ověří, aplikuje a výsledek
zapíše do status/. Settings page výsledek dočítá přes GET /api/requests/{id}.

/var/www/acme/

