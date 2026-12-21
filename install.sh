#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Aktualizace systému a instalace závislostí..."
sudo apt-get update
sudo apt-get install -y \
  git build-essential cmake pkg-config \
  libmp3lame-dev libshout3-dev libconfig++-dev libfftw3-dev \
  librtlsdr-dev rtl-sdr python3 python3-venv python3-pip

echo "==> Blacklist kernelového modulu DVB-T (dvb_usb_rtl28xxu)..."
sudo tee /etc/modprobe.d/blacklist-rtlsdr.conf >/dev/null <<'EOF'
blacklist dvb_usb_rtl28xxu
blacklist rtl2832
blacklist rtl2830
EOF

echo "==> Instalace udev pravidel..."
sudo cp "$REPO_DIR/udev/20-rtlsdr.rules" /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger

echo "==> Vytvoření uživatele 'radio' a adresářů..."
if ! id -u radio >/dev/null 2>&1; then
  sudo useradd -r -s /usr/sbin/nologin -G plugdev,audio radio
fi
sudo mkdir -p /etc/radio-scanner /var/lib/radio-scanner/recordings
sudo chown -R radio:plugdev /var/lib/radio-scanner

echo "==> Kompilace RTLSDR-Airband..."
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
fi

echo "==> Nasazení konfigurace a systemd služby..."
if [ ! -f /etc/radio-scanner/rtl_airband.conf ]; then
  sudo cp "$REPO_DIR/config/rtl_airband.conf.template" /etc/radio-scanner/rtl_airband.conf
fi
sudo cp "$REPO_DIR/systemd/radio-scanner.service" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now radio-scanner.service


echo "==> Nastavení oprávnění pro SFTP chroot a skupiny sftp-radio..."
sudo groupadd -f sftp-radio
sudo chown root:root /var/lib/radio-scanner
sudo chmod 755 /var/lib/radio-scanner
sudo chown radio:sftp-radio /var/lib/radio-scanner/recordings
sudo chmod 750 /var/lib/radio-scanner/recordings

echo "==> Nasazení scanner.env, cleanup timeru a SSH drop-inu..."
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
