#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/tne-registration-stage
app=/opt/npay/current/application
source=/opt/npay-backup-source/current
test "$(systemctl is-active npay)" = active
echo "07d75d40519de8e65ad8a885aa69125965a994da15af5f30857e2f1e754a755f  $app/dist/public/index.html" | sha256sum -c -
echo "da4f55402ed1de4d2c54ae2b2357fbeb4dd73b924baf71be63dadeae279eff0f  $app/dist/public/assets/index-nexi-da4f55402ed1de4d.js" | sha256sum -c -
(cd "$source" && sha256sum -c "$stage/source-before.sha256")
(cd "$stage" && sha256sum -c payload.sha256)
/opt/npay/current/runtime/current/bin/node --check "$stage/public/assets/index-tne-2707f47a81e26fc4.js"
# Isolated IPO registration only, never a schema migration or trade correction.
runuser -u postgres -- psql -X -d npay -v ON_ERROR_STOP=1 < "$stage/register-tne.sql"
install -o npay -g npay -m 0644 "$stage/public/assets/index-tne-2707f47a81e26fc4.js" "$app/dist/public/assets/"
install -o npay -g npay -m 0644 "$stage/public/logos/tne-korea-v1.png" "$app/dist/public/logos/"
for file in client/src/components/stock-icon.tsx client/src/pages/admin.tsx client/src/pages/stock-detail.tsx client/src/pages/ipo-calendar.tsx; do
  install -o root -g root -m 0644 "$stage/source/$file" "$source/$file"
done
install -o root -g root -m 0644 "$stage/public/logos/tne-korea-v1.png" "$source/client/public/logos/"
for file in patch-tne-registration.cjs TNE_REGISTRATION_KO.md register-tne.sql install-tne-registration.sh; do
  install -o root -g root -m 0644 "$stage/$file" "$source/deploy/new-vps/"
done
install -o npay -g npay -m 0644 "$stage/public/index.html" "$app/dist/public/.index-tne-next.html"
mv "$app/dist/public/.index-tne-next.html" "$app/dist/public/index.html"
systemctl is-active npay
