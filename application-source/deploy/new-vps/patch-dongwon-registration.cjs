"use strict";
// Frontend-only extension of the checked live release; no full rebuild.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {replaceOnce} = require("./patch-tne-registration.cjs");
const EXPECTED_SHA256 = "2707f47a81e26fc473bb839d35511014ccf185aaefc378c77fab5a69ac974bcf";
const CHANGES = [
  ['티앤이코리아:{logo:"/logos/tne-korea-v1.png",bg:"#FFFFFF"}',
    '동원파츠:{logo:"/logos/dongwon-parts-v1.png",bg:"#FFFFFF"},티앤이코리아:{logo:"/logos/tne-korea-v1.png",bg:"#FFFFFF"}'],
  ['j=t==="브릴스"||t==="넥스아이"||t==="티앤이코리아"||y',
    'j=t==="브릴스"||t==="넥스아이"||t==="티앤이코리아"||t==="동원파츠"||y'],
  ['L1=["티앤이코리아","넥스아이"', 'L1=["동원파츠","티앤이코리아","넥스아이"'],
  ['if(!g||j||g==="엘리스그룹"||g==="유캐스트"||g==="넥스아이"||g==="티앤이코리아"){D(null),ne(!1);return}',
    'if(!g||j||g==="엘리스그룹"||g==="유캐스트"||g==="넥스아이"||g==="티앤이코리아"||g==="동원파츠"){D(null),ne(!1);return}'],
  ['y=d==="넥스아이"||d==="티앤이코리아"?void 0:m?.[d]',
    'y=d==="넥스아이"||d==="티앤이코리아"||d==="동원파츠"?void 0:m?.[d]'],
  ['logoUrl:i.stockName==="넥스아이"?"/logos/nexi-v1.svg":i.stockName==="티앤이코리아"?"/logos/tne-korea-v1.png":null',
    'logoUrl:i.stockName==="넥스아이"?"/logos/nexi-v1.svg":i.stockName==="티앤이코리아"?"/logos/tne-korea-v1.png":i.stockName==="동원파츠"?"/logos/dongwon-parts-v1.png":null'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "티앤이코리아": { logo: "/logos/tne-korea-v1.png", bg: "#FFFFFF" },',
      '  "동원파츠": { logo: "/logos/dongwon-parts-v1.png", bg: "#FFFFFF" },\n  "티앤이코리아": { logo: "/logos/tne-korea-v1.png", bg: "#FFFFFF" },'],
    ['|| name === "티앤이코리아";', '|| name === "티앤이코리아" || name === "동원파츠";'],
  ],
  "client/src/pages/admin.tsx": [
    ['  "티앤이코리아",', '  "동원파츠",\n  "티앤이코리아",'],
    ['|| stockName === "티앤이코리아")', '|| stockName === "티앤이코리아" || stockName === "동원파츠")'],
  ],
  "client/src/pages/stock-detail.tsx": [
    ['|| stockName === "티앤이코리아" ? undefined', '|| stockName === "티앤이코리아" || stockName === "동원파츠" ? undefined'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['stock.stockName === "티앤이코리아" ? "/logos/tne-korea-v1.png" : null',
      'stock.stockName === "티앤이코리아" ? "/logos/tne-korea-v1.png" : stock.stockName === "동원파츠" ? "/logos/dongwon-parts-v1.png" : null'],
  ],
};
function patchBundle(text) {
  if (crypto.createHash("sha256").update(text).digest("hex") !== EXPECTED_SHA256) throw new Error("Unrecognized frontend release");
  return CHANGES.reduce((s,[a,b]) => replaceOnce(s,a,b), text);
}
function prepare(distRoot, sourceRoot, logoPath, output) {
  const oldAsset = "/assets/index-tne-2707f47a81e26fc4.js";
  const html = fs.readFileSync(path.join(distRoot,"public/index.html"),"utf8");
  const bundle = patchBundle(fs.readFileSync(path.join(distRoot,"public",oldAsset),"utf8"));
  const newAsset = `/assets/index-dongwon-${crypto.createHash("sha256").update(bundle).digest("hex").slice(0,16)}.js`;
  const files = {
    ["public"+newAsset]: bundle,
    "public/index.html": replaceOnce(html,oldAsset,newAsset),
    "public/logos/dongwon-parts-v1.png": fs.readFileSync(logoPath),
  };
  for (const [file,changes] of Object.entries(SOURCE_CHANGES)) {
    files["source/"+file] = changes.reduce((s,[a,b]) => replaceOnce(s,a,b), fs.readFileSync(path.join(sourceRoot,file),"utf8"));
  }
  for (const [file,content] of Object.entries(files)) {
    const target = path.join(output,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,content);
  }
  return {asset:newAsset};
}
module.exports = {CHANGES,SOURCE_CHANGES,EXPECTED_SHA256,patchBundle,prepare};
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 4) throw new Error("Usage: patch-dongwon-registration.cjs <dist> <source> <logo.png> <output>");
  console.log(JSON.stringify(prepare(...args)));
}
