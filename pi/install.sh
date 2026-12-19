#!/bin/sh
# train-ctrl installer for Raspberry Pi OS (Bookworm or later).
# Run from a checkout of the repository:   sudo sh pi/install.sh
# It installs the checkout as the first release; after that the updater takes over.
set -e
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
SRC=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(cat "$SRC/VERSION" 2>/dev/null || echo 0.0.0-local)

apt-get update
apt-get install -y mosquitto mosquitto-clients python3-serial python3-paho-mqtt python3-yaml bluez
apt-get install -y python3-bleak || pip3 install --break-system-packages bleak

id train >/dev/null 2>&1 || useradd --system --user-group --groups dialout --home-dir /var/lib/train-ctrl --shell /usr/sbin/nologin train
usermod -aG dialout,bluetooth train
install -d -o train -g train /var/lib/train-ctrl
install -d /etc/train-ctrl /opt/train-ctrl/releases
[ -f /etc/train-ctrl/config.yaml ] || install -m 640 -g train "$SRC/pi/config.example.yaml" /etc/train-ctrl/config.yaml

REL=/opt/train-ctrl/releases/$VERSION
rm -rf "$REL"; mkdir -p "$REL"
cp -r "$SRC/pi" "$SRC/web" "$REL/"
mkdir -p "$REL/firmware"
# Bluetooth must stay on for the Powered Up hubs: move it to the mini UART so the full UART
# stays on GPIO14/15 for the bridge (replaces the older disable-bt advice).
CFG=/boot/firmware/config.txt; [ -f $CFG ] || CFG=/boot/config.txt
if grep -q '^dtoverlay=disable-bt' $CFG; then sed -i 's/^dtoverlay=disable-bt/dtoverlay=miniuart-bt/' $CFG; NEED_REBOOT=1; fi
grep -q '^dtoverlay=miniuart-bt' $CFG || { echo 'dtoverlay=miniuart-bt' >> $CFG; NEED_REBOOT=1; }
grep -q '^core_freq=250' $CFG || { echo 'core_freq=250' >> $CFG; NEED_REBOOT=1; }
# release tarballs include built firmware; a plain checkout may have some in firmware/dist
[ -d "$SRC/firmware/dist" ] && cp "$SRC"/firmware/dist/* "$REL/firmware/" 2>/dev/null || true
echo "$VERSION" > "$REL/VERSION"
ln -sfn "$REL" /opt/train-ctrl/current

cp "$SRC/pi/mosquitto-train.conf" /etc/mosquitto/conf.d/train.conf
cp "$SRC"/pi/systemd/* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mosquitto
systemctl restart mosquitto
systemctl enable --now train-relay train-web train-hubs train-update.timer train-update-request.path

IP=$(hostname -I | awk '{print $1}')
echo
echo "train-ctrl $VERSION installed."
echo "  Web interface:  http://$IP/"
echo "  Edit /etc/train-ctrl/config.yaml for Wi-Fi (module updates) and the GitHub token."
[ -n "$NEED_REBOOT" ] && echo "  Reboot once now (sudo reboot): the serial port and Bluetooth settings changed."
