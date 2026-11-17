"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { CHANGES, SOURCE_CHANGES, OLD_ASSET, patchBundle, prepare } = require("../deploy/new-vps/patch-anh-registration.cjs");
const { replaceOnce } = require("../deploy/new-vps/patch-tne-registration.cjs");
const input = "generated-artifacts/anh-registration/input";
const hasSnapshot = fs.existsSync(input + "/dist/public" + OLD_ASSET);
test("ANH patch rejects unknown releases", () => assert.throws(() => patchBundle("unknown"), /Unrecognized/));
test("ANH live bundle retains earlier registrations and adds code, logo and admin selection", { skip: !hasSnapshot }, () => {
  const before = fs.readFileSync(input + "/dist/public" + OLD_ASSET, "utf8");
  const after = patchBundle(before);
  require("@babel/parser").parse(after, { sourceType: "module" });
  const names = JSON.parse(after.match(/L1=(\[[^\]]+\])/)[1]);
  assert.equal(names.filter(n => n === "에이엔에이치스트럭쳐").length, 1);
  for (const name of ["하나에어로다이나믹스", "에스에프씨", "래블업", "넥스아이", "동원파츠"]) assert.ok(names.includes(name));
  assert.ok(after.includes('에이엔에이치스트럭쳐:"0111R0"'));
  assert.ok(after.includes('label:"종목코드",value:"0111R0"'));
  assert.ok(after.includes('t==="에이엔에이치스트럭쳐"||y'));
  assert.ok(after.includes('i.stockName==="에이엔에이치스트럭쳐"?"/logos/anh-structure-v1.png"'));
  assert.equal(CHANGES.reduceRight((s,[a,b])=>replaceOnce(s,b,a),after),before);
});
test("ANH source patches parse, reverse exactly and prepare a cache-busted release", { skip: !hasSnapshot }, () => {
  for (const [file, changes] of Object.entries(SOURCE_CHANGES)) {
    const before = fs.readFileSync(input + "/source/" + file,"utf8");
    const after = changes.reduce((s,[a,b])=>replaceOnce(s,a,b),before);
    require("@babel/parser").parse(after,{sourceType:"module",plugins:["typescript","jsx"]});
    assert.equal(changes.reduceRight((s,[a,b])=>replaceOnce(s,b,a),after),before);
  }
  const out=fs.mkdtempSync(path.join(os.tmpdir(),"npay-anh-test-"));
  try {
    const {asset}=prepare(input+"/dist",input+"/source","client/public/logos/anh-structure-v1.png",out);
    assert.match(asset,/^\/assets\/index-anh-[a-f0-9]{16}\.js$/);
    assert.ok(fs.readFileSync(out+"/public/index.html","utf8").includes(asset));
  } finally { fs.rmSync(out,{recursive:true,force:true}); }
});
test("ANH SQL inserts once, never changes transactions and retains the full square logo", () => {
  const sql=fs.readFileSync("deploy/new-vps/register-anh.sql","utf8");
  for(const s of ["13600,13600","2026-11-27","2026-11-30","WHERE NOT EXISTS"]) assert.ok(sql.includes(s));
  assert.doesNotMatch(sql,/\b(?:UPDATE|DELETE|TRUNCATE|ALTER)\b/i);
  const png=fs.readFileSync("client/public/logos/anh-structure-v1.png");
  assert.equal(png.readUInt32BE(16),800);
  assert.equal(png.readUInt32BE(20),800);
});
