import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// Exercise the actual early middleware without importing application modules:
// importing those modules would create DB pools and is unnecessary here.
const root = path.resolve(import.meta.dirname, "..");
const routes = fs.readFileSync(path.join(root, "server/routes.ts"), "utf8");
const startup = fs.readFileSync(path.join(root, "server/index.ts"), "utf8");
const unit = fs.readFileSync(path.join(root, "deploy/new-vps/npay-app.service"), "utf8");
const source = ts.createSourceFile("routes.ts", routes, ts.ScriptTarget.Latest, true);
const sanitizerDeclaration = source.statements.find(
  (statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "sanitizeProductionJson",
);
assert.ok(sanitizerDeclaration?.body);
const registration = source.statements.find(
  (statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "registerRoutes",
);
assert.ok(registration?.body);
const statements = registration.body.statements;
const blockedPathsDeclaration = statements.find(
  (statement) =>
    ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.some(
      (declaration) =>
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === "productionBlockedPaths",
    ),
);
const guardCall = statements.find(
  (statement) =>
    ts.isExpressionStatement(statement) &&
    ts.isCallExpression(statement.expression) &&
    statement.expression.expression.getText(source) === "app.use" &&
    statement.getText(source).includes("const requestPath"),
);
assert.ok(blockedPathsDeclaration);
assert.ok(guardCall && ts.isExpressionStatement(guardCall) && ts.isCallExpression(guardCall.expression));
const callback = guardCall.expression.arguments[0];
assert.ok(callback);

function invokeGuard(requestPath: string, production = true, captureResponseBody = false) {
  const context: Record<string, unknown> = {};
  const javascript = ts.transpileModule(
    `const isProduction = ${production};
     ${blockedPathsDeclaration!.getText(source)}
     globalThis.guard = ${callback.getText(source)};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  vm.runInNewContext(javascript, context);
  let status: number | undefined;
  let nextCalled = false;
  let responseBody: unknown;
  const response = {
    status(value: number) {
      status = value;
      return this;
    },
    json(value: unknown) {
      responseBody = value;
      return this;
    },
  };
  const guard = context.guard as (
    request: { path: string },
    res: typeof response,
    next: () => void,
  ) => void;
  guard({ path: requestPath }, response, () => { nextCalled = true; });
  return {
    status,
    nextCalled,
    ...(captureResponseBody ? { responseBody } : {}),
  };
}

test("production blocks maintenance and demo routes before sessions/handlers", () => {
  for (const route of [
    "/api/admin/reset-database",
    "/api/admin/seed-freeksi",
    "/api/sys/nuke-db-xK9mQ2pL",
    "/api/admin/push-db-to-github",
    "/api/admin/append-sql-to-file",
    "/api/admin/save-db-locally",
    "/api/admin/upload-sql-to-github",
    "/api/demo-admin/seed",
    "/api/demo-admin/login",
    "/api/demo-admin/transactions/42",
    "/api/demo-admin",
  ]) {
    for (const variant of [route, `${route}/`, `${route.toUpperCase()}///`]) {
      assert.deepEqual(invokeGuard(variant), { status: 403, nextCalled: false }, variant);
    }
  }
  assert.ok(
    routes.indexOf("const requestPath") < routes.indexOf("createTableIfMissing"),
    "guard must run before session middleware",
  );
  assert.ok(
    routes.indexOf("sanitizeProductionJson(bodyJson)") < routes.indexOf("createTableIfMissing"),
    "production JSON sanitizer must be mounted before session middleware",
  );
});

test("production disables password recovery before it can reach a handler", () => {
  const result = invokeGuard("/api/auth/find-password", true, true);
  assert.equal(result.status, 403);
  assert.equal(result.nextCalled, false);
  assert.match(
    (result.responseBody as { message: string }).message,
    /관리자에게 비밀번호 재설정을 요청/,
  );
});

test("production JSON sanitizer removes credential fields recursively and preserves dates", () => {
  const context: Record<string, unknown> = {};
  const javascript = ts.transpileModule(
    `${sanitizerDeclaration!.getText(source)}
     globalThis.serialized = JSON.stringify(sanitizeProductionJson({
       password: "secret",
       nested: {
         plainPassword: "legacy",
         plain_password: "legacy",
         keep: 1,
         date: new Date("2024-01-02T03:04:05.000Z")
       },
       list: [{ PASSWORD: "secret" }, { plain_password: "legacy" }]
     }));`,
    { compilerOptions: { target: ts.ScriptTarget.ES2020 } },
  ).outputText;
  vm.runInNewContext(javascript, context);
  assert.deepEqual(JSON.parse(context.serialized as string), {
    nested: { keep: 1, date: "2024-01-02T03:04:05.000Z" },
    list: [{}, {}],
  });
});

test("normal operating endpoints still reach their own handlers", () => {
  for (const route of [
    "/api/login",
    "/api/register",
    "/api/admin/transactions",
    "/api/admin/member-transfers",
    "/api/withdraw-requests",
  ]) {
    assert.deepEqual(invokeGuard(route), { status: undefined, nextCalled: true });
  }
  assert.deepEqual(invokeGuard("/api/demo-admin/seed", false), {
    status: undefined,
    nextCalled: true,
  });
});

test("production has no startup restore and no automatic session-table creation", () => {
  assert.equal(startup.includes("restoreFromGitHub"), false);
  assert.match(startup, /if \(!isProduction && process\.env\.RUN_STARTUP_DATA_MAINTENANCE === "true"\)\s*\{\s*const \{ seedDatabase \}/);
  assert.equal((routes.match(/createTableIfMissing: !isProduction/g) || []).length, 2);
  assert.match(routes, /if \(!isProduction\)\s*\{\s*registerDemoRoutes\(app\)/);
  assert.match(startup, /const host = isProduction \? "127\.0\.0\.1"/);
  assert.match(startup, /SESSION_SECRET is required in production/);
  assert.equal(/app\.post\("\/api\/sys\/nuke-db/.test(routes), false);
});

test("signup and password changes never persist plaintext in production paths", () => {
  // The existing column is NOT NULL, so clearing it must use its empty-string
  // representation rather than NULL (which would break registration).
  const schema = fs.readFileSync(path.join(root, "shared/schema.ts"), "utf8");
  assert.match(schema, /plainPassword: text\("plain_password"\)\.notNull\(\)\.default\(""\)/);
  assert.match(routes, /plainPassword: isProduction \? "" : data\.password/);
  assert.equal((routes.match(/updateData\.plainPassword = ""/g) || []).length, 2);
  assert.doesNotMatch(routes, /plainPassword: isProduction \? null|updateData\.plainPassword = null/);
  assert.match(startup, /if \(!isProduction && capturedJsonResponse\)/);
});

test("service requires an approved data context and contains no DB commands", () => {
  assert.match(unit, /ConditionPathExists=\/etc\/npay\/npay\.env/);
  assert.match(unit, /ConditionPathExists=\/etc\/npay\/production-data-ready/);
  assert.match(unit, /User=npay/);
  assert.doesNotMatch(unit, /db:push|seed|restore|pg_restore|pg_dump|migrate:data/);
});