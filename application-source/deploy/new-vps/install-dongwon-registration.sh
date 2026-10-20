#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/dongwon-registration-stage
app=/opt/npay/current/application
source=/opt/npay-backup-source/current
test "$(systemctl is-active npay)" = active
echo "1d335191defc4ea2483a301be952c848b59a71e61288783a741419c041e48460  $app/dist/public/index.html" | sha256sum -c -
echo "2707f47a81e26fc473bb839d35511014ccf185aaefc378c77fab5a69ac974bcf  $app/dist/public/assets/index-tne-2707f47a81e26fc4.js" | sha256sum -c -
(cd "$source" && sha256sum -c "$stage/source-before.sha256")
(cd "$stage" && sha256sum -c payload.sha256)
/opt/npay/current/runtime/current/bin/node --check "$stage/public/assets/index-dongwon-e9c1cdd2e2577fb0.js"
# Authorized single IPO registration; no schema or member transaction changes.
runuser -u postgres -- psql -X -d npay -v ON_ERROR_STOP=1 < "$stage/register-dongwon.sql"
install -o npay -g npay -m 0644 "$stage/public/assets/index-dongwon-e9c1cdd2e2577fb0.js" "$app/dist/public/assets/"
install -o npay -g npay -m 0644 "$stage/public/logos/dongwon-parts-v1.png" "$app/dist/public/logos/"
for file in client/src/components/stock-icon.tsx client/src/pages/admin.tsx client/src/pages/stock-detail.tsx client/src/pages/ipo-calendar.tsx; do
  install -o root -g root -m 0644 "$stage/source/$file" "$source/$file"
done
install -o root -g root -m 0644 "$stage/public/logos/dongwon-parts-v1.png" "$source/client/public/logos/"
for file in patch-dongwon-registration.cjs DONGWON_REGISTRATION_KO.md register-dongwon.sql install-dongwon-registration.sh; do
  install -o root -g root -m 0644 "$stage/$file" "$source/deploy/new-vps/"
done
install -o npay -g npay -m 0644 "$stage/public/index.html" "$app/dist/public/.index-dongwon-next.html"
mv "$app/dist/public/.index-dongwon-next.html" "$app/dist/public/index.html"
systemctl is-active npay
