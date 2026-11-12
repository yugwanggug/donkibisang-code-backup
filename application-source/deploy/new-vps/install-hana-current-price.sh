#!/usr/bin/env bash
set -euo pipefail
stage=/opt/npay/hana-current-price-stage
app=/opt/npay/current/application
source=/opt/npay-backup-source/current
node=/opt/npay/current/runtime/current/bin/node
systemctl is-active --quiet npay
(cd "$stage" && sha256sum -c payload.sha256)
module=$("$node" -p "require('$stage/metadata.json').moduleName")
[[ "$module" =~ ^portfolio-valuation-[a-f0-9]{16}\.cjs$ ]]
expected=$("$node" -p "require('$stage/metadata.json').originalBackendSha256")
echo "$expected  $app/dist/index.cjs" | sha256sum -c -
"$node" --check "$stage/index.cjs"
"$node" --check "$stage/$module"
cp -p "$app/dist/index.cjs" "$stage/backend-before.cjs"
install -o npay -g npay -m 0644 "$stage/$module" "$app/dist/"
install -o npay -g npay -m 0644 "$stage/index.cjs" "$app/dist/.index-hana-next.cjs"
mv "$app/dist/.index-hana-next.cjs" "$app/dist/index.cjs"
if ! systemctl restart npay || ! systemctl is-active --quiet npay; then
  cp -p "$stage/backend-before.cjs" "$app/dist/index.cjs"
  systemctl restart npay
  exit 1
fi
install -o root -g root -m 0644 "$stage/portfolio-valuation-prices.ts" "$source/shared/"
install -o root -g root -m 0644 "$stage/portfolio-valuation-middleware.ts" "$source/server/"
install -o root -g root -m 0644 "$stage/build-portfolio-price-patch.cjs" "$source/script/"
install -o root -g root -m 0644 "$stage/portfolio-valuation.test.ts" "$source/tests/"
install -o root -g root -m 0644 "$stage/install-hana-current-price.sh" "$source/deploy/new-vps/"
echo hana_current_price_installed
