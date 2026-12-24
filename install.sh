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
    # Explicitní kontrola: v kontextu `||` se set -e neuplatní.
    sudo install -m "$mode" -o root -g root "$src" "$dst" || {
      echo "CHYBA: instalace $dst selhala" >&2
      exit 1
    }
  fi
  return "$changed"
}

echo "==> [1/10] Aktualizace systému a instalace závislostí..."
# sudo má výchozí env_reset a zahodí DEBIAN_FRONTEND, proto ji předáváme přes `env`.
# Bez toho apt spustí debconf dialog (wizard) pro icecast2 a instalace se zasekne.
APT_ENV=(env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a)
APT_OPTS=(-y -qq -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

# Předvyplnění debconfu: icecast2 nemá nastavení v dialogu, konfiguraci dělá radio-icecast.service.
echo "icecast2 icecast2/icecast-setup boolean false" | sudo debconf-set-selections

sudo "${APT_ENV[@]}" apt-get update -qq
sudo "${APT_ENV[@]}" apt-get install "${APT_OPTS[@]}" \
  acl git build-essential cmake pkg-config \
  libmp3lame-dev libshout3-dev libconfig++-dev libfftw3-dev \
  librtlsdr-dev rtl-sdr nginx openssl icecast2 curl \
  python3 python3-venv python3-pip

# Debian icecast2 se po instalaci sám spustí na 0.0.0.0:8000, což koliduje s API.
# Používáme vlastní jednotku radio-icecast.service na 127.0.0.1:8001.
sudo systemctl disable --now icecast2.service 2>/dev/null || true

echo "==> [2/10] Blacklist kernelového modulu DVB-T (dvb_usb_rtl28xxu)..."
TMP_BL="$(mktemp)"
cat >"$TMP_BL" <<'EOF'
blacklist dvb_usb_rtl28xxu
blacklist rtl2832
blacklist rtl2830
EOF
BL_CHANGED=0
install_if_changed 0644 "$TMP_BL" /etc/modprobe.d/blacklist-rtlsdr.conf || BL_CHANGED=1
rm -f "$TMP_BL"

echo "==> [3/10] Instalace udev pravidel..."
UDEV_CHANGED=0
install_if_changed 0644 "$REPO_DIR/udev/20-rtlsdr.rules" /etc/udev/rules.d/20-rtlsdr.rules || UDEV_CHANGED=1
if [ "$UDEV_CHANGED" -eq 1 ]; then
  sudo udevadm control --reload-rules
  sudo udevadm trigger
fi

echo "==> [4/10] Vytvoření uživatelů a adresářů..."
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
  echo "    Binárka /usr/local/bin/rtl_airband s podporou icecast už existuje, kompilace se přeskakuje."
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
    echo "CHYBA: rtl_airband je přeložený bez podpory libshout (icecast), poslech nebude fungovat." >&2
    echo "       Zkontroluj, že je nainstalovaný libshout3-dev a výstup cmake." >&2
    exit 1
  fi
fi

echo "==> [6/10] Nastavení oprávnění pro SFTP chroot, skupinu sftp-radio a ACL..."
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

echo "==> [7/10] Nasazení konfigurace scanneru, cleanup timeru a SSH drop-inu..."
if [ ! -f /etc/radio-scanner/rtl_airband.conf ]; then
  sudo install -m 0644 -o root -g root "$REPO_DIR/config/rtl_airband.conf.template" /etc/radio-scanner/rtl_airband.conf
fi
if [ ! -f /etc/radio-scanner/scanner.env ]; then
  sudo install -m 0644 -o root -g root "$REPO_DIR/config/scanner.env" /etc/radio-scanner/scanner.env
fi

# Icecast pro poslech: heslo zdroje (čte radio-apply-request) a konfigurace s obou hesly.
# Vygeneruje se jen jednou, další běhy instalace hesla nemění.
ICECAST_PASS=/etc/radio-scanner/icecast-source.pass
if [ ! -f "$ICECAST_PASS" ]; then
  sudo sh -c "umask 077 && openssl rand -hex 24 > '$ICECAST_PASS'"
fi
if [ ! -f /etc/radio-scanner/icecast.xml ]; then
  ADMIN_PASS="$(openssl rand -hex 24)"
  SOURCE_PASS="$(sudo cat "$ICECAST_PASS")"
  sed -e "s/__SOURCE_PASSWORD__/${SOURCE_PASS}/g" -e "s/__ADMIN_PASSWORD__/${ADMIN_PASS}/g" \
    "$REPO_DIR/config/icecast.xml.template" \
    | sudo sh -c 'umask 027 && cat > /etc/radio-scanner/icecast.xml'
  sudo chown root:icecast /etc/radio-scanner/icecast.xml
fi

SYSTEMD_CHANGED=0
API_UNIT_CHANGED=0
for unit in radio-scanner.service radio-cleanup.service radio-cleanup.timer radio-apply.service radio-apply.path radio-icecast.service; do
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

echo "==> [8/10] Instalace helperů, webu a backendu (FastAPI venv)..."
sudo install -m 0755 -o root -g root "$REPO_DIR/scripts/radio-apply-request" /usr/local/bin/radio-apply-request
sudo install -m 0755 -o root -g root "$REPO_DIR/scripts/radio-tls-cert" /usr/local/bin/radio-tls-cert

# Pozůstatky po starém sudo řešení (sudoers pravidlo a helper) odstraníme,
# aby po upgradu nezůstal root přístup navíc.
sudo rm -f /etc/sudoers.d/radio-scanner /usr/local/bin/radio-apply-config

API_CHANGED=0
install_if_changed 0644 "$REPO_DIR/backend/app.py" /opt/radio-scanner/backend/app.py || API_CHANGED=1

if [ ! -f "$REPO_DIR/backend/requirements.txt" ]; then
  echo "CHYBA: Chybí $REPO_DIR/backend/requirements.txt" >&2
  exit 1
fi

REQ_CHANGED=0
install_if_changed 0644 "$REPO_DIR/backend/requirements.txt" /opt/radio-scanner/backend/requirements.txt || REQ_CHANGED=1

if [ ! -x /opt/radio-scanner/venv/bin/uvicorn ] || [ ! -x /opt/radio-scanner/venv/bin/python ]; then
  sudo rm -rf /opt/radio-scanner/venv
  sudo python3 -m venv /opt/radio-scanner/venv
  REQ_CHANGED=1
fi

if [ "$REQ_CHANGED" -eq 1 ]; then
  sudo /opt/radio-scanner/venv/bin/pip install --disable-pip-version-check -q --upgrade pip
  sudo /opt/radio-scanner/venv/bin/pip install --disable-pip-version-check -q -r /opt/radio-scanner/backend/requirements.txt
  API_CHANGED=1
fi

sudo chown -R radio-web:radio-web /opt/radio-scanner

sudo install -m 0644 -o root -g root "$REPO_DIR/web/index.html" /srv/radio-scanner/web/index.html
sudo install -m 0644 -o root -g root "$REPO_DIR/web/settings.html" /srv/radio-scanner/web/settings.html

echo "==> [9/10] Konfigurace nginx a bootstrap SAN TLS certifikátu..."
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

echo "==> [10/10] Aktivace systemd služeb a timerů..."
if [ "$SYSTEMD_CHANGED" -eq 1 ]; then
  sudo systemctl daemon-reload
fi
sudo systemctl enable --now radio-icecast.service
sudo systemctl enable --now radio-scanner.service
sudo systemctl enable --now radio-cleanup.timer

# radio-tuning se spouští jen z UI, nikdy automaticky při bootu
sudo systemctl disable radio-tuning.service 2>/dev/null || true

if [ -f /etc/systemd/system/radio-api.service ]; then
  sudo systemctl enable --now radio-api.service
  if [ "$API_CHANGED" -eq 1 ] || [ "$API_UNIT_CHANGED" -eq 1 ]; then
    sudo systemctl restart radio-api.service
  fi
fi
sudo systemctl enable --now radio-apply.path

echo "Hotovo. Při prvním nasazení nebo změně blacklistu/udev udělej reboot: sudo reboot"
