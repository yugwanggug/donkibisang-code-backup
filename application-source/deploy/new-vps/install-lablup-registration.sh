#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/lablup-registration-stage
app=/opt/npay/current/application
source=/opt/npay-backup-source/current
test "$(systemctl is-active npay)" = active
(cd "$app/dist" && sha256sum -c "$stage/html-before.sha256")
echo "e9c1cdd2e2577fb0e81461c1d75130b91b22fd668c5caee233cc68072c0d7eea  $app/dist/public/assets/index-dongwon-e9c1cdd2e2577fb0.js" | sha256sum -c -
(cd "$source" && sha256sum -c "$stage/source-before.sha256")
(cd "$stage" && sha256sum -c payload.sha256)
asset=$(cat "$stage/asset-name.txt")
[[ "$asset" =~ ^/assets/index-lablup-[a-f0-9]{16}\.js$ ]]
/opt/npay/current/runtime/current/bin/node --check "$stage/public$asset"
runuser -u postgres -- psql -X -d npay -v ON_ERROR_STOP=1 < "$stage/register-lablup.sql"
install -o npay -g npay -m 0644 "$stage/public$asset" "$app/dist/public/assets/"
install -o npay -g npay -m 0644 "$stage/public/logos/lablup-v1.png" "$app/dist/public/logos/"
for file in client/src/components/stock-icon.tsx client/src/pages/admin.tsx client/src/pages/stock-detail.tsx client/src/pages/ipo-calendar.tsx; do
  install -o root -g root -m 0644 "$stage/source/$file" "$source/$file"
done
install -o root -g root -m 0644 "$stage/public/logos/lablup-v1.png" "$source/client/public/logos/"
for file in patch-lablup-registration.cjs LABLUP_REGISTRATION_KO.md register-lablup.sql install-lablup-registration.sh; do
  install -o root -g root -m 0644 "$stage/$file" "$source/deploy/new-vps/"
done
install -o npay -g npay -m 0644 "$stage/public/index.html" "$app/dist/public/.index-lablup-next.html"
mv "$app/dist/public/.index-lablup-next.html" "$app/dist/public/index.html"
systemctl is-active npay
