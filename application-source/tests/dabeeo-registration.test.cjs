"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { CHANGES, SOURCE_CHANGES, OLD_ASSET, patchBundle, prepare } = require("../deploy/new-vps/patch-dabeeo-registration.cjs");
const { replaceOnce } = require("../deploy/new-vps/patch-tne-registration.cjs");
const input = "generated-artifacts/dabeeo-registration/input";
const hasSnapshot = fs.existsSync(input + "/dist/public" + OLD_ASSET);
test("Dabeeo patch rejects unknown releases", () => assert.throws(() => patchBundle("unknown"), /Unrecognized/));
test("Dabeeo release adds all pickers and logos while preserving every unrelated bundle byte", { skip: !hasSnapshot }, () => {
  const before = fs.readFileSync(input + "/dist/public" + OLD_ASSET, "utf8");
  const after = patchBundle(before);
  require("@babel/parser").parse(after, { sourceType: "module" });
  const names = JSON.parse(after.match(/L1=(\[[^\]]+\])/)[1]);
  assert.equal(names.filter(n => n === "다비오").length, 1);
  for (const name of ["에이엔에이치스트럭쳐", "하나에어로다이나믹스", "에스에프씨", "래블업", "넥스아이", "동원파츠"]) assert.ok(names.includes(name));
  assert.ok(after.includes('다비오:""'));
  assert.ok(after.includes('t==="다비오"||y'));
  assert.ok(after.includes('i.stockName==="다비오"?"/logos/dabeeo-v1.png"'));
  assert.equal(CHANGES.reduceRight((s,[a,b])=>replaceOnce(s,b,a),after),before);
});
test("Dabeeo source patches parse and prepare a cache-busted release", { skip: !hasSnapshot }, () => {
  for (const [file, changes] of Object.entries(SOURCE_CHANGES)) {
    const before = fs.readFileSync(input + "/source/" + file,"utf8");
    const after = changes.reduce((s,[a,b])=>replaceOnce(s,a,b),before);
    require("@babel/parser").parse(after,{sourceType:"module",plugins:["typescript","jsx"]});
    assert.equal(changes.reduceRight((s,[a,b])=>replaceOnce(s,b,a),after),before);
  }
  const out=fs.mkdtempSync(path.join(os.tmpdir(),"npay-dabeeo-test-"));
  try {
    const {asset}=prepare(input+"/dist",input+"/source","client/public/logos/dabeeo-v1.png",out);
    assert.match(asset,/^\/assets\/index-dabeeo-[a-f0-9]{16}\.js$/);
    assert.ok(fs.readFileSync(out+"/public/index.html","utf8").includes(asset));
  } finally { fs.rmSync(out,{recursive:true,force:true}); }
});
test("Dabeeo inserts only the approved dates and price, never transactions", () => {
  const sql=fs.readFileSync("deploy/new-vps/register-dabeeo.sql","utf8");
  for(const s of ["16000,16000","2026-12-09","2026-12-10","WHERE NOT EXISTS"]) assert.ok(sql.includes(s));
  assert.doesNotMatch(sql,/\b(?:UPDATE|DELETE|TRUNCATE|ALTER)\b/i);
  const png=fs.readFileSync("client/public/logos/dabeeo-v1.png");
  assert.equal(png.readUInt32BE(16),552);
  assert.equal(png.readUInt32BE(20),552);
});
