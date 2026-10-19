"use strict";

// A bounded frontend-only overlay for the preserved release. Never rebuild an
// older recovered source tree over a running release with later dist patches.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const EXPECTED_SHA256 = "548efe7618eaaff117af0774310c8c9332c1875a609b6ffb85d2ad36f6310e29";

function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error("Expected frontend patch target must occur exactly once");
  return source.replace(before, after);
}

function patchBundle(source) {
  if (crypto.createHash("sha256").update(source).digest("hex") !== EXPECTED_SHA256) {
    throw new Error("Unrecognized frontend release; no files changed");
  }
  let result = once(source,
    '브릴스:{logo:"/logos/brils.png",bg:"#FFFFFF"}',
    '넥스아이:{logo:"/logos/nexi-v1.svg",bg:"#FFFFFF"},브릴스:{logo:"/logos/brils.png",bg:"#FFFFFF"}');
  result = once(result, 'j=t==="브릴스"||y', 'j=t==="브릴스"||t==="넥스아이"||y');
  result = once(result, 'L1=["삼성전자","SK하이닉스"', 'L1=["넥스아이","삼성전자","SK하이닉스"');
  result = once(result,
    'if(!g||j||g==="엘리스그룹"||g==="유캐스트"){D(null),ne(!1);return}',
    'if(!g||j||g==="엘리스그룹"||g==="유캐스트"||g==="넥스아이"){D(null),ne(!1);return}');
  // Do not rewrite quotes, settlement prices or member holdings. This newly
  // registered IPO's overview shows its registered subscription information.
  result = once(result,
    'y=m?.[d],j=g.find(P=>P.stockName===d)',
    'y=d==="넥스아이"?void 0:m?.[d],j=g.find(P=>P.stockName===d)');
  result = once(result,
    'label:"공모가 범위",value:`${j.priceMin.toLocaleString()}원 ~ ${j.priceMax.toLocaleString()}원`',
    'label:j.priceMin===j.priceMax?"공모가":"공모가 범위",value:j.priceMin===j.priceMax?`${j.priceMin.toLocaleString()}원`:`${j.priceMin.toLocaleString()}원 ~ ${j.priceMax.toLocaleString()}원`');
  result = once(result,
    'competition:i.competitionRate||"-",logoUrl:null,iconType:"square",isBar:!0',
    'competition:i.competitionRate||"-",logoUrl:i.stockName==="넥스아이"?"/logos/nexi-v1.svg":null,iconType:"square",isBar:!0');
  return result;
}

function paddedLogo(png) {
  if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("A PNG image is required");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (width !== 800 || height !== 450) throw new Error("Unexpected supplied logo dimensions");
  // Preserve every source pixel; blank padding, rather than object-cover
  // cropping, keeps the complete horizontal wordmark inside a circular icon.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800"><rect width="800" height="800" fill="white"/><image x="0" y="175" width="800" height="450" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${png.toString("base64")}"/></svg>\n`;
}

function prepare(distRoot, pngPath, outputRoot) {
  const htmlPath = path.join(distRoot, "public/index.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  const oldName = "/assets/index-548efe7618eaaff1.js";
  if (html.split(oldName).length !== 2) throw new Error("Unexpected active index; no output written");
  const bundle = patchBundle(fs.readFileSync(path.join(distRoot, "public", oldName), "utf8"));
  const logo = paddedLogo(fs.readFileSync(pngPath));
  const digest = crypto.createHash("sha256").update(bundle).digest("hex").slice(0, 16);
  const newName = `/assets/index-nexi-${digest}.js`;
  fs.mkdirSync(path.join(outputRoot, "public/assets"), { recursive: true });
  fs.mkdirSync(path.join(outputRoot, "public/logos"), { recursive: true });
  fs.writeFileSync(path.join(outputRoot, "public", newName), bundle);
  fs.writeFileSync(path.join(outputRoot, "public/logos/nexi-v1.svg"), logo);
  fs.writeFileSync(path.join(outputRoot, "public/index.html"), html.replace(oldName, newName));
  return { asset: newName, logo: "/logos/nexi-v1.svg" };
}

module.exports = { patchBundle, paddedLogo, prepare, EXPECTED_SHA256 };
if (require.main === module) {
  const [dist, png, output] = process.argv.slice(2);
  if (!dist || !png || !output) throw new Error("Usage: patch-nexi-registration.cjs <existing-dist> <supplied.png> <output>");
  console.log(JSON.stringify(prepare(dist, png, output)));
}
