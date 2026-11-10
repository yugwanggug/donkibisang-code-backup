"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { activeTlsDomain, DEFAULT_PATHS } = require("../deploy/new-vps/backup/run.cjs");

test("a recovery can back up its approved certificate without reviving old domains", () => {
  assert.equal(activeTlsDomain({ NPAY_BACKUP_TLS_DOMAIN: "stunlistedpro.net" }, true),
    "stunlistedpro.net");
  assert.equal(activeTlsDomain({}, true), "unlistedpro-st.net");
  assert.equal(activeTlsDomain({}, false), "unlisted-pro.net");
  assert.ok(DEFAULT_PATHS.configs.some(c => c.target.endsWith("/privkey.pem")));
});

test("certificate configuration cannot escape the certificate directory", () => {
  for (const domain of ["../secret", "/etc/shadow", "bad\n.net", "foo..net",
    "-bad.net", "bad-.net", "singlelabel", "x".repeat(64) + ".net"]) {
    assert.throws(() => activeTlsDomain({ NPAY_BACKUP_TLS_DOMAIN: domain }));
  }
});
