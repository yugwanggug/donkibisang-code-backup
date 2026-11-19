"use strict";
const { prepareWithSpec } = require("./patch-sfc-registration.cjs");
const { replaceOnce } = require("./patch-tne-registration.cjs");
const crypto = require("node:crypto");
const EXPECTED_SHA256 = "ba703d110e664c25203b320d801785f3f9e71b110143108ee0a3211a33c1c68e";
const OLD_ASSET = "/assets/index-anh-ba703d110e664c25.js";
const CHANGES = [
  ['에이엔에이치스트럭쳐:{logo:', '다비오:{logo:"/logos/dabeeo-v1.png",bg:"#000016"},에이엔에이치스트럭쳐:{logo:'],
  ['||t==="에이엔에이치스트럭쳐"||y', '||t==="에이엔에이치스트럭쳐"||t==="다비오"||y'],
  ['L1=["에이엔에이치스트럭쳐"', 'L1=["다비오","에이엔에이치스트럭쳐"'],
  ['||g==="에이엔에이치스트럭쳐"){D(null),ne(!1);return}', '||g==="에이엔에이치스트럭쳐"||g==="다비오"){D(null),ne(!1);return}'],
  ['i.stockName==="에이엔에이치스트럭쳐"?"/logos/anh-structure-v1.png":null', 'i.stockName==="에이엔에이치스트럭쳐"?"/logos/anh-structure-v1.png":i.stockName==="다비오"?"/logos/dabeeo-v1.png":null'],
  ['유캐스트:"",에이엔에이치스트럭쳐:', '유캐스트:"",다비오:"",에이엔에이치스트럭쳐:'],
  ['b3={에이엔에이치스트럭쳐:', 'b3={다비오:["DABEEO"],에이엔에이치스트럭쳐:'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "에이엔에이치스트럭쳐":', '  "다비오": { logo: "/logos/dabeeo-v1.png", bg: "#000016" },\n  "에이엔에이치스트럭쳐":'],
    ['const containLogo = name === "에이엔에이치스트럭쳐"', 'const containLogo = name === "다비오" || name === "에이엔에이치스트럭쳐"'],
  ],
  "client/src/pages/admin.tsx": [
    ['const KOREAN_STOCK_LIST = [', 'const KOREAN_STOCK_LIST = [\n  "다비오",'],
    ['if (!stockName || stockSearch ||', 'if (!stockName || stockSearch || stockName === "다비오" ||'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['logoUrl: stock.stockName === "에이엔에이치스트럭쳐"', 'logoUrl: stock.stockName === "다비오" ? "/logos/dabeeo-v1.png" : stock.stockName === "에이엔에이치스트럭쳐"'],
  ],
  "client/src/lib/stocks.ts": [
    ['export const STOCK_CODES: Record<string, string> = {', 'export const STOCK_CODES: Record<string, string> = {\n  "다비오": "",'],
    ['const STOCK_SEARCH_ALIASES: Record<string, readonly string[]> = {', 'const STOCK_SEARCH_ALIASES: Record<string, readonly string[]> = {\n  "다비오": ["DABEEO"],'],
  ],
};
function patchBundle(text) {
  if (crypto.createHash("sha256").update(text).digest("hex") !== EXPECTED_SHA256)
    throw Error("Unrecognized frontend release");
  return CHANGES.reduce((text, [a, b]) => replaceOnce(text, a, b), text);
}
function prepare(...args) {
  return prepareWithSpec({
    expectedSha: EXPECTED_SHA256, oldAsset: OLD_ASSET, label: "dabeeo",
    logo: "dabeeo-v1.png", changes: CHANGES, sourceChanges: SOURCE_CHANGES,
  }, ...args);
}
module.exports = { CHANGES, SOURCE_CHANGES, OLD_ASSET, patchBundle, prepare };
if (require.main === module) console.log(JSON.stringify(prepare(...process.argv.slice(2))));
