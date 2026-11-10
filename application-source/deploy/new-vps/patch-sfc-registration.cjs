"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { replaceOnce } = require("./patch-tne-registration.cjs");
const sha = text => crypto.createHash("sha256").update(text).digest("hex");
const EXPECTED_SHA256 = "33a2dfe5c5b55ab5bc492ec2de92b20e882e5be417adf6071dbe7e53935a3f33";
const OLD_ASSET = "/assets/index-lablup-33a2dfe5c5b55ab5.js";
const CHANGES = [
  ['래블업:{logo:"/logos/lablup-v1.png",bg:"#003333"}',
    '에스에프씨:{logo:"/logos/sfc-v1.png",bg:"#FFFFFF"},래블업:{logo:"/logos/lablup-v1.png",bg:"#003333"}'],
  ['||t==="래블업"||y', '||t==="래블업"||t==="에스에프씨"||y'],
  ['L1=["래블업"', 'L1=["에스에프씨","래블업"'],
  ['||g==="래블업"){D(null),ne(!1);return}', '||g==="래블업"||g==="에스에프씨"){D(null),ne(!1);return}'],
  ['||d==="래블업"?void 0:m?.[d]', '||d==="래블업"||d==="에스에프씨"?void 0:m?.[d]'],
  ['i.stockName==="래블업"?"/logos/lablup-v1.png":null',
    'i.stockName==="래블업"?"/logos/lablup-v1.png":i.stockName==="에스에프씨"?"/logos/sfc-v1.png":null'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "래블업": { logo: "/logos/lablup-v1.png", bg: "#003333" },',
      '  "에스에프씨": { logo: "/logos/sfc-v1.png", bg: "#FFFFFF" },\n  "래블업": { logo: "/logos/lablup-v1.png", bg: "#003333" },'],
    ['|| name === "래블업";', '|| name === "래블업" || name === "에스에프씨";'],
  ],
  "client/src/pages/admin.tsx": [
    ['  "래블업",', '  "에스에프씨",\n  "래블업",'],
    ['|| stockName === "래블업")', '|| stockName === "래블업" || stockName === "에스에프씨")'],
  ],
  "client/src/pages/stock-detail.tsx": [
    ['|| stockName === "래블업" ? undefined', '|| stockName === "래블업" || stockName === "에스에프씨" ? undefined'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['stock.stockName === "래블업" ? "/logos/lablup-v1.png" : null',
      'stock.stockName === "래블업" ? "/logos/lablup-v1.png" : stock.stockName === "에스에프씨" ? "/logos/sfc-v1.png" : null'],
  ],
};
function patchBundle(text) {
  if (sha(text) !== EXPECTED_SHA256) throw Error("Unrecognized frontend release");
  return CHANGES.reduce((s, [a, b]) => replaceOnce(s, a, b), text);
}
function prepare(distRoot, sourceRoot, logoPath, output) {
  return prepareWithSpec({
    expectedSha: EXPECTED_SHA256, oldAsset: OLD_ASSET, label: "sfc",
    logo: "sfc-v1.png", changes: CHANGES, sourceChanges: SOURCE_CHANGES,
  }, distRoot, sourceRoot, logoPath, output);
}
function prepareWithSpec(spec, distRoot, sourceRoot, logoPath, output) {
  const html = fs.readFileSync(path.join(distRoot, "public/index.html"), "utf8");
  const original = fs.readFileSync(path.join(distRoot, "public", spec.oldAsset), "utf8");
  if (sha(original) !== spec.expectedSha) throw Error("Unrecognized frontend release");
  const bundle = spec.changes.reduce((s, [a, b]) => replaceOnce(s, a, b), original);
  const asset = `/assets/index-${spec.label}-${sha(bundle).slice(0, 16)}.js`;
  const files = {
    ["public" + asset]: bundle,
    "public/index.html": replaceOnce(html, spec.oldAsset, asset),
    ["public/logos/" + spec.logo]: fs.readFileSync(logoPath),
  };
  const hashes = [];
  for (const [file, changes] of Object.entries(spec.sourceChanges)) {
    const text = fs.readFileSync(path.join(sourceRoot, file), "utf8");
    hashes.push(`${sha(text)}  ${file}`);
    files["source/" + file] = changes.reduce((s, [a, b]) => replaceOnce(s, a, b), text);
  }
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(output, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.writeFileSync(path.join(output, "source-before.sha256"), hashes.join("\n") + "\n");
  fs.writeFileSync(path.join(output, "html-before.sha256"), sha(html) + "  public/index.html\n");
  fs.writeFileSync(path.join(output, "asset-name.txt"), asset + "\n");
  return { asset };
}
module.exports = { CHANGES, SOURCE_CHANGES, OLD_ASSET, patchBundle, prepare, prepareWithSpec };
if (require.main === module) {
  if (process.argv.length !== 6) throw Error("Expected dist, source, logo and output paths");
  console.log(JSON.stringify(prepare(...process.argv.slice(2))));
}
