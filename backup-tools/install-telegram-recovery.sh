#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/telegram-recovery-stage
tools=/opt/npay-backup
test "$(systemctl is-active npay)" = active
test "$(systemctl show npay-backup.service -p ActiveState --value)" = inactive
echo "a8af454b002f1527bf9b2b7044c3ed6df33387df9bbf2a7799fe5040f711a224  $tools/monitor-client.cjs" | sha256sum -c -
echo "77650e9badc2fbbb401d5b05ae7db7105b7cb9c3df9818092cbb9d59f56cf2be  $tools/run.cjs" | sha256sum -c -
(cd "$stage" && sha256sum -c payload.sha256)
for file in telegram-notifier.cjs replay-telegram-outcomes.cjs monitor-client.cjs run.cjs; do
  /opt/npay/current/runtime/current/bin/node --check "$stage/$file"
done
# Config is installed separately through private stdin; never part of payload.
test "$(stat -c '%a:%u:%h' /etc/npay-backup/telegram.json)" = 600:0:1
for file in telegram-notifier.cjs replay-telegram-outcomes.cjs monitor-client.cjs run.cjs npay-backup-telegram.service npay-backup-telegram.timer TELEGRAM_RECOVERY_KO.md install-telegram-recovery.sh; do
  install -o root -g root -m 0644 "$stage/$file" "$tools/.$file.next"
  mv "$tools/.$file.next" "$tools/$file"
done
install -o root -g root -m 0644 "$stage/npay-backup-telegram.service" /etc/systemd/system/
install -o root -g root -m 0644 "$stage/npay-backup-telegram.timer" /etc/systemd/system/
systemctl daemon-reload
# No backup, database, app, external monitor reset or seed is executed here.
/opt/npay/current/runtime/current/bin/node "$tools/telegram-notifier.cjs" --test
/opt/npay/current/runtime/current/bin/node "$tools/replay-telegram-outcomes.cjs" 2026-10-19T15:00:00.000Z
systemctl enable --now npay-backup-telegram.timer
systemctl start npay-backup-telegram.service
systemctl restart npay-backup-report.service
systemctl is-enabled npay-backup.timer npay-backup-report.timer npay-backup-telegram.timer
systemctl is-active npay
