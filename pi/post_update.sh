#!/bin/sh
# Run by the updater (as root) after a new release is unpacked and made current.
# Installs anything new the release needs. Must be safe to run again and again.
REL=/opt/train-ctrl/current
cp "$REL"/pi/systemd/* /etc/systemd/system/
systemctl daemon-reload
python3 -c "import bleak" 2>/dev/null || apt-get install -y python3-bleak bluez || pip3 install --break-system-packages bleak
usermod -aG dialout,bluetooth train 2>/dev/null || true
systemctl enable train-relay train-web train-hubs train-update.timer train-update-request.path
CFG=/boot/firmware/config.txt; [ -f $CFG ] || CFG=/boot/config.txt
if grep -q '^dtoverlay=disable-bt' $CFG; then
  sed -i 's/^dtoverlay=disable-bt/dtoverlay=miniuart-bt/' $CFG
  grep -q '^core_freq=250' $CFG || echo 'core_freq=250' >> $CFG
  echo "Bluetooth re-enabled for the hub service: reboot the Pi to apply" > /var/lib/train-ctrl/reboot-needed
fi
exit 0
