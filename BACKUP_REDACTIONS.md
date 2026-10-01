# GitHub Export Redactions

This report lists source locations and scanner rules only. It contains no credential values or hashes.

Sensitive values detected in the application-source copy are masked before Git staging. The exact operating source/build and credentials remain in encrypted R2. Do not use this GitHub copy as a standalone production rebuild; preserving the operating R2 state takes priority.

## Redacted source locations

- `client/src/pages/test-admin.tsx:22` — `sensitive-literal-assignment`
- `client/src/pages/test-admin.tsx:23` — `sensitive-literal-assignment`
- `client/src/pages/test-admin.tsx:24` — `sensitive-literal-assignment`
- `client/src/pages/test-admin.tsx:25` — `sensitive-literal-assignment`
- `client/src/pages/test-admin.tsx:26` — `sensitive-literal-assignment`
- `README.md:67` — `database-url-password`
- `README.md:94` — `database-url-password`
- `README.md:110` — `database-url-password`
- `README.md:126` — `database-url-password`
- `server/demo-routes.ts:9` — `sensitive-literal-assignment`
- `server/demo-routes.ts:10` — `sensitive-literal-assignment`
- `server/routes.ts:1274` — `sensitive-literal-assignment`
