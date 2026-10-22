"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { replaceOnce } = require("./patch-tne-registration.cjs");
const EXPECTED_SHA256 = "e9c1cdd2e2577fb0e81461c1d75130b91b22fd668c5caee233cc68072c0d7eea";
const OLD_ASSET = "/assets/index-dongwon-e9c1cdd2e2577fb0.js";
const CHANGES = [
  ['동원파츠:{logo:"/logos/dongwon-parts-v1.png",bg:"#FFFFFF"}',
    '래블업:{logo:"/logos/lablup-v1.png",bg:"#003333"},동원파츠:{logo:"/logos/dongwon-parts-v1.png",bg:"#FFFFFF"}'],
  ['||t==="동원파츠"||y', '||t==="동원파츠"||t==="래블업"||y'],
  ['L1=["동원파츠"', 'L1=["래블업","동원파츠"'],
  ['||g==="동원파츠"){D(null),ne(!1);return}', '||g==="동원파츠"||g==="래블업"){D(null),ne(!1);return}'],
  ['||d==="동원파츠"?void 0:m?.[d]', '||d==="동원파츠"||d==="래블업"?void 0:m?.[d]'],
  ['i.stockName==="동원파츠"?"/logos/dongwon-parts-v1.png":null',
    'i.stockName==="동원파츠"?"/logos/dongwon-parts-v1.png":i.stockName==="래블업"?"/logos/lablup-v1.png":null'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "동원파츠": { logo: "/logos/dongwon-parts-v1.png", bg: "#FFFFFF" },',
      '  "래블업": { logo: "/logos/lablup-v1.png", bg: "#003333" },\n  "동원파츠": { logo: "/logos/dongwon-parts-v1.png", bg: "#FFFFFF" },'],
    ['|| name === "동원파츠";', '|| name === "동원파츠" || name === "래블업";'],
  ],
  "client/src/pages/admin.tsx": [
    ['  "동원파츠",', '  "래블업",\n  "동원파츠",'],
    ['|| stockName === "동원파츠")', '|| stockName === "동원파츠" || stockName === "래블업")'],
  ],
  "client/src/pages/stock-detail.tsx": [
    ['|| stockName === "동원파츠" ? undefined', '|| stockName === "동원파츠" || stockName === "래블업" ? undefined'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['stock.stockName === "동원파츠" ? "/logos/dongwon-parts-v1.png" : null',
      'stock.stockName === "동원파츠" ? "/logos/dongwon-parts-v1.png" : stock.stockName === "래블업" ? "/logos/lablup-v1.png" : null'],
  ],
};
function patchBundle(text) {
  if (crypto.createHash("sha256").update(text).digest("hex") !== EXPECTED_SHA256) throw new Error("Unrecognized frontend release");
  return CHANGES.reduce((s, [a, b]) => replaceOnce(s, a, b), text);
}
function prepare(distRoot, sourceRoot, logoPath, output) {
  const html = fs.readFileSync(path.join(distRoot, "public/index.html"), "utf8");
  const bundle = patchBundle(fs.readFileSync(path.join(distRoot, "public", OLD_ASSET), "utf8"));
  const newAsset = `/assets/index-lablup-${crypto.createHash("sha256").update(bundle).digest("hex").slice(0, 16)}.js`;
  const files = {
    ["public" + newAsset]: bundle,
    "public/index.html": replaceOnce(html, OLD_ASSET, newAsset),
    "public/logos/lablup-v1.png": fs.readFileSync(logoPath),
  };
  const sourceHashes = [];
  for (const [file, changes] of Object.entries(SOURCE_CHANGES)) {
    const content = fs.readFileSync(path.join(sourceRoot, file), "utf8");
    sourceHashes.push(`${crypto.createHash("sha256").update(content).digest("hex")}  ${file}`);
    files["source/" + file] = changes.reduce((s, [a, b]) => replaceOnce(s, a, b), content);
  }
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(output, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.writeFileSync(path.join(output, "source-before.sha256"), sourceHashes.join("\n") + "\n");
  fs.writeFileSync(path.join(output, "html-before.sha256"), crypto.createHash("sha256").update(html).digest("hex") + "  public/index.html\n");
  fs.writeFileSync(path.join(output, "asset-name.txt"), newAsset + "\n");
  return { asset: newAsset };
}
module.exports = { CHANGES, SOURCE_CHANGES, EXPECTED_SHA256, OLD_ASSET, patchBundle, prepare };
if (require.main === module) {
  if (process.argv.length !== 6) throw new Error("Usage: patch-lablup-registration.cjs <dist> <source> <logo.png> <output>");
  console.log(JSON.stringify(prepare(...process.argv.slice(2))));
}
