#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/sfc-registration-stage
app=/opt/npay/current/application
source=/opt/npay-backup-source/current
test "$(systemctl is-active npay)" = active
(cd "$app/dist" && sha256sum -c "$stage/html-before.sha256")
echo "33a2dfe5c5b55ab5bc492ec2de92b20e882e5be417adf6071dbe7e53935a3f33  $app/dist/public/assets/index-lablup-33a2dfe5c5b55ab5.js" | sha256sum -c -
(cd "$source" && sha256sum -c "$stage/source-before.sha256")
(cd "$stage" && sha256sum -c payload.sha256)
asset=$(cat "$stage/asset-name.txt")
[[ "$asset" =~ ^/assets/index-sfc-[a-f0-9]{16}\.js$ ]]
/opt/npay/current/runtime/current/bin/node --check "$stage/public$asset"
cp -p "$app/dist/public/index.html" "$stage/index-before.html"
runuser -u postgres -- psql -X -d npay -v ON_ERROR_STOP=1 < "$stage/register-sfc.sql"
install -o npay -g npay -m 0644 "$stage/public$asset" "$app/dist/public/assets/"
install -o npay -g npay -m 0644 "$stage/public/logos/sfc-v1.png" "$app/dist/public/logos/"
for file in client/src/components/stock-icon.tsx client/src/pages/admin.tsx client/src/pages/stock-detail.tsx client/src/pages/ipo-calendar.tsx; do
  install -o root -g root -m 0644 "$stage/source/$file" "$source/$file"
done
install -o root -g root -m 0644 "$stage/public/logos/sfc-v1.png" "$source/client/public/logos/"
for file in patch-sfc-registration.cjs register-sfc.sql install-sfc-registration.sh; do
  install -o root -g root -m 0644 "$stage/$file" "$source/deploy/new-vps/"
done
install -o npay -g npay -m 0644 "$stage/public/index.html" "$app/dist/public/.index-sfc-next.html"
mv "$app/dist/public/.index-sfc-next.html" "$app/dist/public/index.html"
systemctl is-active npay
