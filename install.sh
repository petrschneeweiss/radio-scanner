#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> [1/8] Aktualizace systému a instalace závislostí..."
sudo apt-get update
sudo apt-get install -y \
  git build-essential cmake pkg-config \
  libmp3lame-dev libshout3-dev libconfig++-dev libfftw3-dev \
  librtlsdr-dev rtl-sdr python3 python3-venv python3-pip

echo "==> [2/8] Blacklist kernelového modulu DVB-T (dvb_usb_rtl28xxu)..."
sudo tee /etc/modprobe.d/blacklist-rtlsdr.conf >/dev/null <<'EOF'
blacklist dvb_usb_rtl28xxu
blacklist rtl2832
blacklist rtl2830
EOF

echo "==> [3/8] Instalace udev pravidel..."
sudo cp "$REPO_DIR/udev/20-rtlsdr.rules" /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger

echo "==> [4/8] Vytvoření uživatele 'radio' a adresářů (/etc/radio-scanner, /srv/radio-scanner/recordings)..."
if ! id -u radio >/dev/null 2>&1; then
  sudo useradd -r -s /usr/sbin/nologin -G plugdev,audio radio
fi
sudo mkdir -p /etc/radio-scanner /srv/radio-scanner/recordings
sudo chown root:root /srv/radio-scanner
sudo chmod 755 /srv/radio-scanner
sudo chown -R radio:plugdev /srv/radio-scanner/recordings

echo "==> [5/8] Kompilace RTLSDR-Airband (včetně -DSOAPYSDR=OFF)..."
if [ ! -f /usr/local/bin/rtl_airband ]; then
  (
    TMP_DIR=$(mktemp -d)
    trap 'rm -rf "${TMP_DIR:-}"' EXIT
    git clone --depth 1 https://github.com/szpajder/RTLSDR-Airband.git "$TMP_DIR/RTLSDR-Airband"
    mkdir -p "$TMP_DIR/RTLSDR-Airband/build"
    cd "$TMP_DIR/RTLSDR-Airband/build"
    cmake -DPLATFORM=generic -DNFM=OFF -DPULSEAUDIO=OFF -DSOAPYSDR=OFF ..
    make -j"$(nproc)"
    sudo make install
  )
else
  echo "    Binárka /usr/local/bin/rtl_airband už existuje, kompilace se přeskakuje."
fi

echo "==> [6/8] Nasazení konfigurace a systemd služby radio-scanner..."
if [ ! -f /etc/radio-scanner/rtl_airband.conf ]; then
  sudo cp "$REPO_DIR/config/rtl_airband.conf.template" /etc/radio-scanner/rtl_airband.conf
fi
sudo cp "$REPO_DIR/systemd/radio-scanner.service" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now radio-scanner.service

echo "==> [7/8] Nastavení oprávnění pro SFTP chroot, skupinu sftp-radio a ACL pro pi..."
sudo apt-get install -y acl
sudo groupadd -f sftp-radio
sudo chown root:root /srv/radio-scanner
sudo chmod 755 /srv/radio-scanner
sudo chown radio:sftp-radio /srv/radio-scanner/recordings
sudo chmod 2770 /srv/radio-scanner/recordings
if id -u pi >/dev/null 2>&1; then
  sudo setfacl -m u:pi:rwx -d -m u:pi:rwx /srv/radio-scanner/recordings
fi


echo "==> [8/8] Nasazení scanner.env, cleanup timeru a SSH drop-inu..."
if [ ! -f /etc/radio-scanner/scanner.env ]; then
  sudo cp "$REPO_DIR/config/scanner.env" /etc/radio-scanner/scanner.env
fi
sudo cp "$REPO_DIR/systemd/radio-cleanup.service" /etc/systemd/system/
sudo cp "$REPO_DIR/systemd/radio-cleanup.timer" /etc/systemd/system/
sudo cp "$REPO_DIR/ssh/90-scanner-sftp.conf" /etc/ssh/sshd_config.d/

sudo systemctl daemon-reload
sudo systemctl enable --now radio-cleanup.timer
sudo sshd -t && sudo systemctl reload ssh

echo "Hotovo. Pro jistotu udělej reboot: sudo reboot"
