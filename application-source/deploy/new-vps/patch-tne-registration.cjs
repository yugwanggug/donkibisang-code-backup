"use strict";
// Extend the exact currently deployed frontend, keeping earlier dist-only fixes.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const EXPECTED_SHA256 = "da4f55402ed1de4d2c54ae2b2357fbeb4dd73b924baf71be63dadeae279eff0f";
const CHANGES = [
  ['넥스아이:{logo:"/logos/nexi-v1.svg",bg:"#FFFFFF"}',
    '티앤이코리아:{logo:"/logos/tne-korea-v1.png",bg:"#FFFFFF"},넥스아이:{logo:"/logos/nexi-v1.svg",bg:"#FFFFFF"}'],
  ['j=t==="브릴스"||t==="넥스아이"||y', 'j=t==="브릴스"||t==="넥스아이"||t==="티앤이코리아"||y'],
  ['L1=["넥스아이","삼성전자"', 'L1=["티앤이코리아","넥스아이","삼성전자"'],
  ['if(!g||j||g==="엘리스그룹"||g==="유캐스트"||g==="넥스아이"){D(null),ne(!1);return}',
    'if(!g||j||g==="엘리스그룹"||g==="유캐스트"||g==="넥스아이"||g==="티앤이코리아"){D(null),ne(!1);return}'],
  ['y=d==="넥스아이"?void 0:m?.[d]', 'y=d==="넥스아이"||d==="티앤이코리아"?void 0:m?.[d]'],
  ['logoUrl:i.stockName==="넥스아이"?"/logos/nexi-v1.svg":null',
    'logoUrl:i.stockName==="넥스아이"?"/logos/nexi-v1.svg":i.stockName==="티앤이코리아"?"/logos/tne-korea-v1.png":null'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "넥스아이": { logo: "/logos/nexi-v1.svg", bg: "#FFFFFF" },', '  "티앤이코리아": { logo: "/logos/tne-korea-v1.png", bg: "#FFFFFF" },\n  "넥스아이": { logo: "/logos/nexi-v1.svg", bg: "#FFFFFF" },'],
    ['|| name === "넥스아이";', '|| name === "넥스아이" || name === "티앤이코리아";'],
  ],
  "client/src/pages/admin.tsx": [
    ['  "넥스아이",', '  "티앤이코리아",\n  "넥스아이",'],
    ['|| stockName === "넥스아이")', '|| stockName === "넥스아이" || stockName === "티앤이코리아")'],
  ],
  "client/src/pages/stock-detail.tsx": [
    ['stockName === "넥스아이" ? undefined', 'stockName === "넥스아이" || stockName === "티앤이코리아" ? undefined'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['stock.stockName === "넥스아이" ? "/logos/nexi-v1.svg" : null',
      'stock.stockName === "넥스아이" ? "/logos/nexi-v1.svg" : stock.stockName === "티앤이코리아" ? "/logos/tne-korea-v1.png" : null'],
  ],
};
function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) throw new Error("Expected exactly one patch target");
  return text.replace(before, after);
}
function patchBundle(text) {
  if (crypto.createHash("sha256").update(text).digest("hex") !== EXPECTED_SHA256) throw new Error("Unrecognized frontend release");
  return CHANGES.reduce((s, [a, b]) => replaceOnce(s, a, b), text);
}
function prepare(distRoot, sourceRoot, logoPath, output) {
  const oldAsset = "/assets/index-nexi-da4f55402ed1de4d.js";
  const html = fs.readFileSync(path.join(distRoot, "public/index.html"), "utf8");
  const bundle = patchBundle(fs.readFileSync(path.join(distRoot, "public", oldAsset), "utf8"));
  const newAsset = `/assets/index-tne-${crypto.createHash("sha256").update(bundle).digest("hex").slice(0,16)}.js`;
  const files = {
    ["public" + newAsset]: bundle,
    "public/index.html": replaceOnce(html, oldAsset, newAsset),
    "public/logos/tne-korea-v1.png": fs.readFileSync(logoPath),
  };
  for (const [file, changes] of Object.entries(SOURCE_CHANGES)) {
    files["source/" + file] = changes.reduce((s, [a,b]) => replaceOnce(s,a,b), fs.readFileSync(path.join(sourceRoot, file), "utf8"));
  }
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(output, file);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content);
  }
  return {asset: newAsset};
}
module.exports = {CHANGES, SOURCE_CHANGES, EXPECTED_SHA256, replaceOnce, patchBundle, prepare};
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 4) throw new Error("Usage: patch-tne-registration.cjs <dist> <source> <logo.png> <output>");
  console.log(JSON.stringify(prepare(...args)));
}
