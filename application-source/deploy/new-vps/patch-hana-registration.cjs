"use strict";
const crypto = require("node:crypto");
const { prepareWithSpec } = require("./patch-sfc-registration.cjs");
const { replaceOnce } = require("./patch-tne-registration.cjs");
const EXPECTED_SHA256 = "26c7e96ad5db7b9bc04653a477b2e79dd75002dbba786364075a1792d6fe1265";
const OLD_ASSET = "/assets/index-sfc-26c7e96ad5db7b9b.js";
const CHANGES = [
  ['에스에프씨:{logo:"/logos/sfc-v1.png",bg:"#FFFFFF"}',
    '하나에어로다이나믹스:{logo:"/logos/hana-aero-v1.png",bg:"#FFFFFF"},에스에프씨:{logo:"/logos/sfc-v1.png",bg:"#FFFFFF"}'],
  ['||t==="에스에프씨"||y', '||t==="에스에프씨"||t==="하나에어로다이나믹스"||y'],
  ['L1=["에스에프씨"', 'L1=["하나에어로다이나믹스","에스에프씨"'],
  ['||g==="에스에프씨"){D(null),ne(!1);return}', '||g==="에스에프씨"||g==="하나에어로다이나믹스"){D(null),ne(!1);return}'],
  ['||d==="에스에프씨"?void 0:m?.[d]', '||d==="에스에프씨"||d==="하나에어로다이나믹스"?void 0:m?.[d]'],
  ['i.stockName==="에스에프씨"?"/logos/sfc-v1.png":null',
    'i.stockName==="에스에프씨"?"/logos/sfc-v1.png":i.stockName==="하나에어로다이나믹스"?"/logos/hana-aero-v1.png":null'],
  ['j.brokers?{label:"주관사",value:j.brokers,icon:NC}:null',
    'd==="하나에어로다이나믹스"?{label:"상장예정일",value:"2026-11-20",icon:wC}:null,j.brokers?{label:"주관사",value:j.brokers,icon:NC}:null'],
];
const SOURCE_CHANGES = {
  "client/src/components/stock-icon.tsx": [
    ['  "에스에프씨": { logo: "/logos/sfc-v1.png", bg: "#FFFFFF" },',
      '  "하나에어로다이나믹스": { logo: "/logos/hana-aero-v1.png", bg: "#FFFFFF" },\n  "에스에프씨": { logo: "/logos/sfc-v1.png", bg: "#FFFFFF" },'],
    ['|| name === "에스에프씨";', '|| name === "에스에프씨" || name === "하나에어로다이나믹스";'],
  ],
  "client/src/pages/admin.tsx": [
    ['  "에스에프씨",', '  "하나에어로다이나믹스",\n  "에스에프씨",'],
    ['|| stockName === "에스에프씨")', '|| stockName === "에스에프씨" || stockName === "하나에어로다이나믹스")'],
  ],
  "client/src/pages/stock-detail.tsx": [
    ['|| stockName === "에스에프씨" ? undefined',
      '|| stockName === "에스에프씨" || stockName === "하나에어로다이나믹스" ? undefined'],
    ['                  ipoData!.brokers',
      '                  stockName === "하나에어로다이나믹스"\n                    ? { label: "상장예정일", value: "2026-11-20", icon: Calendar }\n                    : null,\n                  ipoData!.brokers'],
  ],
  "client/src/pages/ipo-calendar.tsx": [
    ['stock.stockName === "에스에프씨" ? "/logos/sfc-v1.png" : null',
      'stock.stockName === "에스에프씨" ? "/logos/sfc-v1.png" : stock.stockName === "하나에어로다이나믹스" ? "/logos/hana-aero-v1.png" : null'],
  ],
};
function patchBundle(text) {
  if (crypto.createHash("sha256").update(text).digest("hex") !== EXPECTED_SHA256)
    throw Error("Unrecognized frontend release");
  return CHANGES.reduce((s, [a, b]) => replaceOnce(s, a, b), text);
}
function prepare(...args) {
  return prepareWithSpec({
    expectedSha: EXPECTED_SHA256, oldAsset: OLD_ASSET, label: "hana",
    logo: "hana-aero-v1.png", changes: CHANGES, sourceChanges: SOURCE_CHANGES,
  }, ...args);
}
module.exports = { CHANGES, SOURCE_CHANGES, OLD_ASSET, patchBundle, prepare };
if (require.main === module) {
  if (process.argv.length !== 6) throw Error("Expected dist, source, logo and output paths");
  console.log(JSON.stringify(prepare(...process.argv.slice(2))));
}
