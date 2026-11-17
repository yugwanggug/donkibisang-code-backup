#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/anh-registration-stage
app=/opt/npay/current/application
source=/opt/npay-backup-source/current
node=/opt/npay/current/runtime/current/bin/node
systemctl is-active --quiet npay
(cd "$stage" && sha256sum -c payload.sha256)
(cd "$app/dist" && sha256sum -c "$stage/html-before.sha256")
(cd "$source" && sha256sum -c "$stage/source-before.sha256")
expected=$("$node" -p "require('$stage/metadata.json').originalBackendSha256")
echo "$expected  $app/dist/index.cjs" | sha256sum -c -
asset=$(cat "$stage/asset-name.txt")
module=$("$node" -p "require('$stage/metadata.json').moduleName")
[[ "$asset" =~ ^/assets/index-anh-[a-f0-9]{16}\.js$ ]]
[[ "$module" =~ ^portfolio-valuation-[a-f0-9]{16}\.cjs$ ]]
"$node" --check "$stage/index.cjs"
"$node" --check "$stage/$module"
"$node" --check "$stage/public$asset"
cp -p "$app/dist/index.cjs" "$stage/backend-before.cjs"
cp -p "$app/dist/public/index.html" "$stage/index-before.html"
# Insert only; conflicting existing registration aborts before deployment.
runuser -u postgres -- psql -X -d npay -v ON_ERROR_STOP=1 < "$stage/register-anh.sql"
install -o npay -g npay -m 0644 "$stage/public$asset" "$app/dist/public/assets/"
install -o npay -g npay -m 0644 "$stage/public/logos/anh-structure-v1.png" "$app/dist/public/logos/"
install -o npay -g npay -m 0644 "$stage/$module" "$app/dist/"
install -o npay -g npay -m 0644 "$stage/index.cjs" "$app/dist/.index-anh-next.cjs"
mv "$app/dist/.index-anh-next.cjs" "$app/dist/index.cjs"
install -o npay -g npay -m 0644 "$stage/public/index.html" "$app/dist/public/.index-anh-next.html"
mv "$app/dist/public/.index-anh-next.html" "$app/dist/public/index.html"
if ! systemctl restart npay || ! systemctl is-active --quiet npay; then
  cp -p "$stage/backend-before.cjs" "$app/dist/index.cjs"
  cp -p "$stage/index-before.html" "$app/dist/public/index.html"
  systemctl restart npay
  exit 1
fi
for file in client/src/components/stock-icon.tsx client/src/pages/admin.tsx client/src/pages/stock-detail.tsx client/src/pages/ipo-calendar.tsx client/src/lib/stocks.ts; do
  install -o root -g root -m 0644 "$stage/source/$file" "$source/$file"
done
install -o root -g root -m 0644 "$stage/public/logos/anh-structure-v1.png" "$source/client/public/logos/"
install -o root -g root -m 0644 "$stage/portfolio-valuation-prices.ts" "$source/shared/"
install -o root -g root -m 0644 "$stage/portfolio-valuation-middleware.ts" "$source/server/"
for file in patch-anh-registration.cjs register-anh.sql install-anh-registration.sh; do
  install -o root -g root -m 0644 "$stage/$file" "$source/deploy/new-vps/"
done
for file in anh-registration.test.cjs anh-search.test.ts portfolio-valuation.test.ts; do
  install -o root -g root -m 0644 "$stage/$file" "$source/tests/"
done
echo anh_registration_installed
