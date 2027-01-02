#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install_if_changed() {
  local mode="$1" src="$2" dst="$3"
  local changed=1
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    changed=0
  fi
  if [ "$changed" -eq 1 ]; then
    # Explicit check: inside `||` context, set -e does not apply.
    sudo install -m "$mode" -o root -g root "$src" "$dst" || {
      echo "ERROR: installation of $dst failed" >&2
      exit 1
    }
  fi
  return "$changed"
}

echo "==> [1/10] Updating system packages and installing dependencies..."
# sudo has env_reset by default and drops DEBIAN_FRONTEND, so we pass it via `env`.
# Without this, apt triggers the debconf dialog (wizard) for icecast2 and hangs.
APT_ENV=(env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a)
APT_OPTS=(-y -qq -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

# Pre-seed debconf: icecast2 does not need interactive setup; config is handled by radio-icecast.service.
echo "icecast2 icecast2/icecast-setup boolean false" | sudo debconf-set-selections

sudo "${APT_ENV[@]}" apt-get update -qq
sudo "${APT_ENV[@]}" apt-get install "${APT_OPTS[@]}" \
  acl git build-essential cmake pkg-config \
  libmp3lame-dev libshout3-dev libconfig++-dev libfftw3-dev \
  librtlsdr-dev rtl-sdr nginx openssl icecast2 curl \
  python3 python3-venv python3-pip

# Debian icecast2 auto-starts on 0.0.0.0:8000 after install, conflicting with the API.
# We use our own radio-icecast.service on 127.0.0.1:8001 instead.
sudo systemctl disable --now icecast2.service 2>/dev/null || true

echo "==> [2/10] Blacklisting DVB-T kernel module (dvb_usb_rtl28xxu)..."
TMP_BL="$(mktemp)"
cat >"$TMP_BL" <<'EOF'
blacklist dvb_usb_rtl28xxu
blacklist rtl2832
blacklist rtl2830
EOF
BL_CHANGED=0
install_if_changed 0644 "$TMP_BL" /etc/modprobe.d/blacklist-rtlsdr.conf || BL_CHANGED=1
rm -f "$TMP_BL"

echo "==> [3/10] Installing udev rules..."
UDEV_CHANGED=0
install_if_changed 0644 "$REPO_DIR/udev/20-rtlsdr.rules" /etc/udev/rules.d/20-rtlsdr.rules || UDEV_CHANGED=1
if [ "$UDEV_CHANGED" -eq 1 ]; then
  sudo udevadm control --reload-rules
  sudo udevadm trigger
fi

echo "==> [4/10] Creating users and directories..."
if ! id -u radio >/dev/null 2>&1; then
  sudo useradd -r -s /usr/sbin/nologin -G plugdev,audio radio
fi
if ! id -u radio-web >/dev/null 2>&1; then
  sudo useradd -r -s /usr/sbin/nologin radio-web
fi

sudo mkdir -p \
  /etc/radio-scanner/tls \
  /etc/nginx/snippets \
  /var/www/acme \
  /srv/radio-scanner/recordings \
  /srv/radio-scanner/web \
  /opt/radio-scanner/backend

echo "==> [5/10] Kompilace RTLSDR-Airband (včetně -DSOAPYSDR=OFF)..."
# Ladicí poslech vyžaduje výstup icecast, který vzniká jen s libshout (linkovaným do binárky).
rtl_airband_has_shout() {
  [ -x /usr/local/bin/rtl_airband ] && ldd /usr/local/bin/rtl_airband 2>/dev/null | grep -q libshout
}
if rtl_airband_has_shout; then
  echo "    Binary /usr/local/bin/rtl_airband with icecast support already exists, skipping compilation."
else
  (
    TMP_DIR="$(mktemp -d)"
    trap 'rm -rf "${TMP_DIR:-}"' EXIT
    git clone --depth 1 https://github.com/szpajder/RTLSDR-Airband.git "$TMP_DIR/RTLSDR-Airband"
    cmake -S "$TMP_DIR/RTLSDR-Airband" -B "$TMP_DIR/RTLSDR-Airband/build" \
      -DPLATFORM=generic -DNFM=OFF -DPULSEAUDIO=OFF -DSOAPYSDR=OFF
    cmake --build "$TMP_DIR/RTLSDR-Airband/build" -j"$(nproc)"
    sudo cmake --install "$TMP_DIR/RTLSDR-Airband/build"
  )
  if ! rtl_airband_has_shout; then
    echo "ERROR: rtl_airband was compiled without libshout (icecast) support, listening will not work." >&2
    echo "       Check that libshout3-dev is installed and review the cmake output." >&2
    exit 1
  fi
fi

echo "==> [6/10] Setting up SFTP chroot permissions, sftp-radio group, and ACL..."
sudo groupadd -f sftp-radio
sudo chown root:root /srv/radio-scanner
sudo chmod 755 /srv/radio-scanner
sudo chown radio:sftp-radio /srv/radio-scanner/recordings
sudo chmod 2770 /srv/radio-scanner/recordings

if id -u pi >/dev/null 2>&1; then
  sudo setfacl -m u:pi:rwx -d -m u:pi:rwx /srv/radio-scanner/recordings
fi
if id -u www-data >/dev/null 2>&1; then
  sudo setfacl -m u:www-data:rx -d -m u:www-data:r /srv/radio-scanner/recordings
fi
if id -u radio-web >/dev/null 2>&1; then
  sudo setfacl -m u:radio-web:rx -d -m u:radio-web:rx /srv/radio-scanner/recordings
fi

echo "==> [7/10] Deploying scanner config, cleanup timer, and SSH drop-in..."
if [ ! -f /etc/radio-scanner/rtl_airband.conf ]; then
  sudo install -m 0644 -o root -g root "$REPO_DIR/config/rtl_airband.conf.template" /etc/radio-scanner/rtl_airband.conf
fi
if [ ! -f /etc/radio-scanner/scanner.env ]; then
  sudo install -m 0644 -o root -g root "$REPO_DIR/config/scanner.env" /etc/radio-scanner/scanner.env
fi

# Icecast for listening: source password (read by radio-apply-request) and config with both passwords.
# Generated once; subsequent install runs do not change passwords.

# ICECAST_PASS=/etc/radio-scanner/icecast-source.pass
# if [ ! -f "$ICECAST_PASS" ]; then
#   sudo sh -c "umask 077 && openssl rand -hex 24 > '$ICECAST_PASS'"
# fi
# if [ ! -f /etc/radio-scanner/icecast.xml ]; then
#   ADMIN_PASS="$(openssl rand -hex 24)"
#   SOURCE_PASS="$(sudo cat "$ICECAST_PASS")"
#   sed -e "s/__SOURCE_PASSWORD__/${SOURCE_PASS}/g" -e "s/__ADMIN_PASSWORD__/${ADMIN_PASS}/g" \
#     "$REPO_DIR/config/icecast.xml.template" \
#     | sudo sh -c 'umask 027 && cat > /etc/radio-scanner/icecast.xml'
#   sudo chown root:icecast /etc/radio-scanner/icecast.xml
# fi

# Recording names no longer have a prefix: update a config kept from an older version.
CONF_MIGRATED=0
if grep -q 'filename_template = "[^"]' /etc/radio-scanner/rtl_airband.conf; then
  sudo sed -i 's/filename_template = "[^"]*";/filename_template = "";/' /etc/radio-scanner/rtl_airband.conf
  CONF_MIGRATED=1
fi

ICECAST_SOURCE_PASS=/etc/radio-scanner/icecast-source.pass
ICECAST_ADMIN_PASS=/etc/radio-scanner/icecast-admin.pass

if [ ! -f "$ICECAST_SOURCE_PASS" ]; then
  sudo sh -c "umask 077 && openssl rand -hex 24 > '$ICECAST_SOURCE_PASS'"
fi
if [ ! -f "$ICECAST_ADMIN_PASS" ]; then
  sudo sh -c "umask 077 && openssl rand -hex 24 > '$ICECAST_ADMIN_PASS'"
fi

if [ ! -f /etc/radio-scanner/icecast.xml ]; then
  SOURCE_PASS="$(sudo cat "$ICECAST_SOURCE_PASS")"
  ADMIN_PASS="$(sudo cat "$ICECAST_ADMIN_PASS")"
  sed -e "s/__SOURCE_PASSWORD__/${SOURCE_PASS}/g" -e "s/__ADMIN_PASSWORD__/${ADMIN_PASS}/g" \
    "$REPO_DIR/config/icecast.xml.template" \
    | sudo sh -c 'umask 027 && cat > /etc/radio-scanner/icecast.xml'
  sudo chown root:icecast /etc/radio-scanner/icecast.xml
fi



SYSTEMD_CHANGED=0
API_UNIT_CHANGED=0
for unit in radio-scanner.service radio-cleanup.service radio-cleanup.timer radio-apply.service radio-apply.path radio-icecast.service radio-rename.service radio-rename.path; do
  install_if_changed 0644 "$REPO_DIR/systemd/$unit" "/etc/systemd/system/$unit" || SYSTEMD_CHANGED=1
done
for unit in radio-tuning.service radio-api.service; do
  if [ -f "$REPO_DIR/systemd/$unit" ]; then
    changed_this=0
    install_if_changed 0644 "$REPO_DIR/systemd/$unit" "/etc/systemd/system/$unit" || changed_this=1
    if [ "$changed_this" -eq 1 ]; then
      SYSTEMD_CHANGED=1
      if [ "$unit" = "radio-api.service" ]; then
        API_UNIT_CHANGED=1
      fi
    fi
  fi
done

SSH_CHANGED=0
if [ -f "$REPO_DIR/ssh/90-scanner-sftp.conf" ]; then
  install_if_changed 0644 "$REPO_DIR/ssh/90-scanner-sftp.conf" /etc/ssh/sshd_config.d/90-scanner-sftp.conf || SSH_CHANGED=1
fi
if [ "$SSH_CHANGED" -eq 1 ]; then
  sudo sshd -t
  sudo systemctl reload ssh
fi

echo "==> [8/10] Installing helpers, web UI, and backend (FastAPI venv)..."
sudo install -m 0755 -o root -g root "$REPO_DIR/scripts/radio-apply-request" /usr/local/bin/radio-apply-request
sudo install -m 0755 -o root -g root "$REPO_DIR/scripts/radio-tls-cert" /usr/local/bin/radio-tls-cert
sudo install -m 0755 -o root -g root "$REPO_DIR/scripts/radio-rename-recording" /usr/local/bin/radio-rename-recording

# Remove remnants of the old sudo-based solution (sudoers rule and helper),
# so no extra root access remains after upgrade.
sudo rm -f /etc/sudoers.d/radio-scanner /usr/local/bin/radio-apply-config

API_CHANGED=0
install_if_changed 0644 "$REPO_DIR/backend/app.py" /opt/radio-scanner/backend/app.py || API_CHANGED=1

if [ ! -f "$REPO_DIR/backend/requirements.txt" ]; then
  echo "ERROR: Missing $REPO_DIR/backend/requirements.txt" >&2
  exit 1
fi

REQ_CHANGED=0
install_if_changed 0644 "$REPO_DIR/backend/requirements.txt" /opt/radio-scanner/backend/requirements.txt || REQ_CHANGED=1

if [ ! -x /opt/radio-scanner/venv/bin/uvicorn ] || [ ! -x /opt/radio-scanner/venv/bin/python ]; then
  echo "    Creating Python virtual environment..."
  sudo rm -rf /opt/radio-scanner/venv
  sudo python3 -m venv /opt/radio-scanner/venv
  REQ_CHANGED=1
fi

if [ "$REQ_CHANGED" -eq 1 ]; then
  echo "    Upgrading pip..."
  sudo /opt/radio-scanner/venv/bin/pip install --disable-pip-version-check -q --upgrade pip
  echo "    Installing Python dependencies (this may take a while)..."
  sudo /opt/radio-scanner/venv/bin/pip install --disable-pip-version-check -q -r /opt/radio-scanner/backend/requirements.txt
  API_CHANGED=1
  echo "    Done."
fi

sudo chown -R radio-web:radio-web /opt/radio-scanner

echo "    Deploying web files..."
sudo install -m 0644 -o root -g root "$REPO_DIR/web/index.html" /srv/radio-scanner/web/index.html
# Settings is now a window inside index.html, remove the old separate page.
sudo rm -f /srv/radio-scanner/web/settings.html
sudo install -m 0644 -o root -g root "$REPO_DIR/web/style.css" /srv/radio-scanner/web/style.css
sudo install -m 0644 -o root -g root "$REPO_DIR/web/script.js" /srv/radio-scanner/web/script.js

echo "==> [9/10] Configuring nginx and bootstrapping SAN TLS certificate..."
NGINX_CHANGED=0
install_if_changed 0644 "$REPO_DIR/config/nginx-radio-scanner.conf.template" /etc/nginx/sites-available/radio-scanner.conf || NGINX_CHANGED=1

if [ ! -f /etc/radio-scanner/tls/fullchain.pem ] || [ ! -f /etc/radio-scanner/tls/privkey.pem ]; then
  HOST_SHORT="$(hostname -s)"
  HOST_FQDN="$(hostname -f 2>/dev/null || hostname)"
  HOST_IP="$(hostname -I | awk '{print $1}')"

  SAN_PARTS=("DNS:${HOST_SHORT}")
  SERVER_NAMES=("${HOST_SHORT}")

  if [ -n "$HOST_FQDN" ] && [ "$HOST_FQDN" != "$HOST_SHORT" ]; then
    SAN_PARTS+=("DNS:${HOST_FQDN}")
    SERVER_NAMES+=("${HOST_FQDN}")
  fi
  if [ -n "$HOST_IP" ]; then
    SAN_PARTS+=("IP:${HOST_IP}")
    SERVER_NAMES+=("${HOST_IP}")
  fi

  SAN_STR="$(IFS=,; echo "${SAN_PARTS[*]}")"

  sudo openssl req -x509 -newkey rsa:4096 -sha256 -days 825 -nodes \
    -keyout /etc/radio-scanner/tls/privkey.pem \
    -out /etc/radio-scanner/tls/fullchain.pem \
    -subj "/CN=${SERVER_NAMES[0]}" \
    -addext "subjectAltName=${SAN_STR}"
  sudo chmod 600 /etc/radio-scanner/tls/privkey.pem
  sudo chmod 644 /etc/radio-scanner/tls/fullchain.pem

  if [ ! -f /etc/nginx/snippets/radio-san.conf ]; then
    cat <<EOF | sudo tee /etc/nginx/snippets/radio-san.conf >/dev/null
server_name ${SERVER_NAMES[*]};
ssl_certificate /etc/radio-scanner/tls/fullchain.pem;
ssl_certificate_key /etc/radio-scanner/tls/privkey.pem;
EOF
    NGINX_CHANGED=1
  fi
fi

if [ ! -L /etc/nginx/sites-enabled/radio-scanner.conf ]; then
  sudo ln -sf /etc/nginx/sites-available/radio-scanner.conf /etc/nginx/sites-enabled/radio-scanner.conf
  NGINX_CHANGED=1
fi
if [ -e /etc/nginx/sites-enabled/default ] || [ -L /etc/nginx/sites-enabled/default ]; then
  sudo rm -f /etc/nginx/sites-enabled/default
  NGINX_CHANGED=1
fi

sudo nginx -t
if [ "$NGINX_CHANGED" -eq 1 ] || ! sudo systemctl is-active --quiet nginx; then
  sudo systemctl reload nginx || sudo systemctl start nginx
fi

echo "==> [10/10] Enabling systemd services and timers..."
if [ "$SYSTEMD_CHANGED" -eq 1 ]; then
  sudo systemctl daemon-reload
fi
sudo systemctl enable --now radio-rename.path
sudo systemctl enable --now radio-icecast.service
sudo systemctl enable --now radio-scanner.service
if [ "$CONF_MIGRATED" -eq 1 ]; then
  sudo systemctl try-restart radio-scanner.service
fi
sudo systemctl enable --now radio-cleanup.timer

# radio-tuning is triggered from the UI only, never automatically at boot
sudo systemctl disable radio-tuning.service 2>/dev/null || true

if [ -f /etc/systemd/system/radio-api.service ]; then
  sudo systemctl enable --now radio-api.service
  if [ "$API_CHANGED" -eq 1 ] || [ "$API_UNIT_CHANGED" -eq 1 ]; then
    sudo systemctl restart radio-api.service
  fi
fi
sudo systemctl enable --now radio-apply.path

echo "Done. On first install or after blacklist/udev changes, reboot: sudo reboot"
