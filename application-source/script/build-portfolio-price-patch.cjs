"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const ts = require("typescript");
const esbuild = require("esbuild");
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

async function build() {
  const [backendPath, output] = process.argv.slice(2);
  if (!backendPath || !output) throw Error("Expected operating backend and output directory");
  const original = fs.readFileSync(backendPath, "utf8");
  const tree = ts.createSourceFile("current.cjs", original, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let route;
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "post" && node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "/api/stocks/prices") {
      if (route) throw Error("Multiple stock price registrations");
      route = node;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (!route || !ts.isIdentifier(route.expression.expression))
    throw Error("Cannot identify operating stock price route");
  const existing = [...original.matchAll(/require\("\.\/(portfolio-valuation-[a-f0-9]{16}\.cjs)"\)\.portfolioValuationMiddleware/g)];
  if (existing.length > 1) throw Error("Multiple valuation middleware bindings");
  if (original.includes("portfolio-valuation-") && existing.length !== 1)
    throw Error("Unrecognized valuation middleware binding");
  const result = await esbuild.build({
    entryPoints: ["server/portfolio-valuation-middleware.ts"],
    bundle: true, platform: "node", format: "cjs", packages: "external",
    minify: true, write: false,
  });
  const bytes = result.outputFiles[0].contents;
  const moduleName = `portfolio-valuation-${sha(bytes).slice(0, 16)}.cjs`;
  const app = route.expression.expression.text;
  const replacement = `(()=>{${app}.use("/api/stocks/prices",require("./${moduleName}").portfolioValuationMiddleware);return ${route.getText(tree)}})()`;
  // Upgrade only the existing binding, preserving all subsequent live patches.
  const backend = existing.length
    ? original.replace(existing[0][0], `require("./${moduleName}").portfolioValuationMiddleware`)
    : original.slice(0, route.getStart(tree)) + replacement + original.slice(route.end);
  if (ts.createSourceFile("patched.cjs", backend, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS).parseDiagnostics.length)
    throw Error("Patched operating backend does not parse");
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(output, moduleName), bytes);
  fs.writeFileSync(path.join(output, "index.cjs"), backend);
  const metadata = {
    originalBackendSha256: sha(original), backendSha256: sha(backend),
    moduleName, moduleSha256: sha(bytes),
  };
  fs.writeFileSync(path.join(output, "metadata.json"), JSON.stringify(metadata));
  console.log(JSON.stringify(metadata));
}
build().catch(error => { console.error(error.message); process.exitCode = 1; });
