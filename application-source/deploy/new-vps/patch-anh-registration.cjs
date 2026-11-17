"use strict";
const { prepareWithSpec } = require("./patch-sfc-registration.cjs");
const { replaceOnce } = require("./patch-tne-registration.cjs");
const crypto = require("node:crypto");
const EXPECTED_SHA256 = "b38f4bb8c9a02731bdfdc02733f4c95dd71c111d5f4b3a35e0f71807bb0d3f27";
const OLD_ASSET = "/assets/index-hana-b38f4bb8c9a02731.js";
const CHANGES = [
  ['하나에어로다이나믹스:{logo:', '에이엔에이치스트럭쳐:{logo:"/logos/anh-structure-v1.png",bg:"#FFFFFF"},하나에어로다이나믹스:{logo:'],
  ['||t==="하나에어로다이나믹스"||y', '||t==="하나에어로다이나믹스"||t==="에이엔에이치스트럭쳐"||y'],
  ['L1=["하나에어로다이나믹스"', 'L1=["에이엔에이치스트럭쳐","하나에어로다이나믹스"'],
  ['||g==="하나에어로다이나믹스"){D(null),ne(!1);return}', '||g==="하나에어로다이나믹스"||g==="에이엔에이치스트럭쳐"){D(null),ne(!1);return}'],
  ['i.stockName==="하나에어로다이나믹스"?"/logos/hana-aero-v1.png":null', 'i.stockName==="하나에어로다이나믹스"?"/logos/hana-aero-v1.png":i.stockName==="에이엔에이치스트럭쳐"?"/logos/anh-structure-v1.png":null'],
  ['유캐스트:""}', '유캐스트:"",에이엔에이치스트럭쳐:"0111R0"}'],
  ['b3={유캐스트:["EUCAST"]}', 'b3={에이엔에이치스트럭쳐:["ANH","ANH Structure"],유캐스트:["EUCAST"]}'],
  ['[j.startDate&&j.endDate?{label:"청약기간"', '[d==="에이엔에이치스트럭쳐"?{label:"종목코드",value:"0111R0",icon:By}:null,j.startDate&&j.endDate?{label:"청약기간"'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "브릴스":', '  "에이엔에이치스트럭쳐": { logo: "/logos/anh-structure-v1.png", bg: "#FFFFFF" },\n  "브릴스":'],
    ['const containLogo = name === "브릴스"', 'const containLogo = name === "에이엔에이치스트럭쳐" || name === "브릴스"'],
  ],
  "client/src/pages/admin.tsx": [
    ['const KOREAN_STOCK_LIST = [', 'const KOREAN_STOCK_LIST = [\n  "에이엔에이치스트럭쳐",'],
    ['if (!stockName || stockSearch ||', 'if (!stockName || stockSearch || stockName === "에이엔에이치스트럭쳐" ||'],
  ],
  "client/src/pages/stock-detail.tsx": [
    ['                  ipoData!.startDate && ipoData!.endDate', '                  stockName === "에이엔에이치스트럭쳐"\n                    ? { label: "종목코드", value: "0111R0", icon: BarChart3 }\n                    : null,\n                  ipoData!.startDate && ipoData!.endDate'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['logoUrl: stock.stockName === "넥스아이"', 'logoUrl: stock.stockName === "에이엔에이치스트럭쳐" ? "/logos/anh-structure-v1.png" : stock.stockName === "넥스아이"'],
  ],
  "client/src/lib/stocks.ts": [
    ['export const STOCK_CODES: Record<string, string> = {', 'export const STOCK_CODES: Record<string, string> = {\n  "에이엔에이치스트럭쳐": "0111R0",'],
    ['const STOCK_SEARCH_ALIASES: Record<string, readonly string[]> = {', 'const STOCK_SEARCH_ALIASES: Record<string, readonly string[]> = {\n  "에이엔에이치스트럭쳐": ["ANH", "ANH Structure"],'],
  ],
};
function patchBundle(text) {
  if (crypto.createHash("sha256").update(text).digest("hex") !== EXPECTED_SHA256)
    throw Error("Unrecognized frontend release");
  return CHANGES.reduce((text, [a, b]) => replaceOnce(text, a, b), text);
}
function prepare(...args) {
  return prepareWithSpec({
    expectedSha: EXPECTED_SHA256, oldAsset: OLD_ASSET, label: "anh",
    logo: "anh-structure-v1.png", changes: CHANGES, sourceChanges: SOURCE_CHANGES,
  }, ...args);
}
module.exports = { CHANGES, SOURCE_CHANGES, OLD_ASSET, patchBundle, prepare };
if (require.main === module) console.log(JSON.stringify(prepare(...process.argv.slice(2))));
