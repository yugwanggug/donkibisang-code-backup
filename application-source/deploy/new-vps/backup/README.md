# NPAY off-VPS backups

This root-owned oneshot service makes a read-only PostgreSQL snapshot, packages the
operating app/runtime/uploads and approved recovery configuration, encrypts the
complete archive locally, and uploads an immutable object to Cloudflare R2. It
does not restart the app, change the database, restore data, delete remote objects,
or read a Git remote.

## Required setup

The deployed app and Node runtime are `/opt/npay` and
`/opt/npay-runtime/current`. The service runs as root; only the database snapshot
child is run as OS user `npay` for PostgreSQL peer authentication.

Create `/etc/npay/backup.env` outside the repository, owned by root and mode
`0600`. Set these variable names in that file without putting their values in
commands, logs, tickets, or this repository:

- `BACKUP_ENCRYPTION_PASSPHRASE` — a strong, independently escrowed passphrase
  of at least 16 characters (32 or more random characters are recommended).
  Losing it makes every archive unrecoverable.
- `R2_BACKUP_ACCESS_KEY_ID`
- `R2_BACKUP_SECRET_ACCESS_KEY`
- Optional `R2_BACKUP_ENDPOINT` and `R2_BACKUP_BUCKET`. Defaults are the
  Cloudflare endpoint `https://037e558eb29f5987801245db9888ec59.r2.cloudflarestorage.com`
  and bucket `unlistedpro-vps-backups`.

`/etc/npay/npay.env` remains the source of `DATABASE_URL`; it is not edited by
this backup setup. The snapshot helper rejects a password-bearing or non-local
database URL and only receives `DATABASE_URL` and a minimal `PATH`. The root
parent does not pass backup credentials or the encryption passphrase to the
`npay` child. The backup credentials file is never included in the archive.
The required `/etc/npay/npay.env` must contain a non-empty `SESSION_SECRET`;
the engine checks its presence without logging or copying its value into
metadata. It also fails closed if any required production marker, app service,
active NPAY nginx site, Cloudflare real-IP config, TLS material, Certbot renewal
config, or deploy hook is missing.
The allowlisted `/etc/npay/npay.env` is included inside the encrypted archive
because it is required for recovery; protect downloaded/decrypted archives as
production secrets.

## Pinned encryption-key policy

Before enabling or running the service, provision
`/var/lib/npay-backup/key-policy.json` as a root-owned mode-`0600` regular file.
The recovery coordinator creates it from the independently escrowed passphrase
and a UUID key version, then transports it securely; the backup service never
creates, repairs, or rotates this policy. Its exact JSON fields are
`format: "npay-backup-key-policy-v1"`, `keyVersion` (UUID), `salt` (16 bytes as
32 hex characters), and `verifier` (64 hex characters). Compute the verifier
as SHA-256 of the 32-byte `scrypt(passphrase, salt, 32, {N:32768,r:8,p:1,
maxmem:128MiB})` result concatenated with UTF-8
`npay-backup-key-verifier-v1`. The service verifies it with a timing-safe
comparison before opening the database snapshot; a missing, insecure, changed,
or mismatched policy stops the run. Never log or archive the passphrase, salt,
or verifier. Keep the passphrase independently in Replit Secrets and in the
owner's password manager. Preserve all old passphrases and key versions for
approved rotations and archives; there is no automatic key rotation.

Create the persistent root-only state directory and install the units:

```sh
install -d -o root -g root -m 0700 /var/lib/npay-backup
install -d -o root -g root -m 0700 /var/lib/npay-backup/work
chown root:root /etc/npay/backup.env
chmod 0600 /etc/npay/backup.env
chown root:root /var/lib/npay-backup/key-policy.json
chmod 0600 /var/lib/npay-backup/key-policy.json
install -o root -g root -m 0644 /opt/npay/deploy/new-vps/backup/npay-backup.service /etc/systemd/system/npay-backup.service
install -o root -g root -m 0644 /opt/npay/deploy/new-vps/backup/npay-backup.timer /etc/systemd/system/npay-backup.timer
systemctl daemon-reload
```

The backup service is separate from `npay-app.service` and never invokes an app
restart. Its kernel `flock` engine lock prevents overlap; each run
uses a random mode-`0700` work directory. The only success pointer is
`/var/lib/npay-backup/last-success.json` (root-only metadata, mode `0600`), written
atomically only after upload, encrypted-byte re-download, SHA-256/size comparison,
authenticated decryption, and safe tar-list verification all succeed. Plaintext
work material is removed on success or failure. SIGTERM/SIGINT trigger a
controlled abort: subprocess process groups (including `runuser`, the snapshot
Node process and `pg_dump`) are terminated and reaped before cleanup. Stale
`run-*` directories are removed only after the kernel lock is acquired and only
when they are root-owned directories under the private work parent. The unit
uses `KillMode=control-group` as a final child-process boundary. Remote objects are never
overwritten, deleted, or expired by this service; configure no lifecycle expiry
without separate approval.

## Snapshot and archive contract

The root parent opens `database/database.dump` with exclusive creation and mode
`0600`, then passes its file descriptor as child FD 3 to the `npay` snapshot
helper via `runuser`. The helper connects using the deployed `pg` module and:

1. Begins `REPEATABLE READ READ ONLY`, sets the session timezone to UTC, and
   exports one PostgreSQL snapshot.
2. Enumerates every table in `public`. For each table it records only the table
   name, row count, and MD5 of the concatenation of per-row
   `md5(to_jsonb(row)::text)` hashes sorted by hash. It never prints rows or
   plaintext values.
3. Runs `pg_dump -Fc --no-owner --no-acl --snapshot=...` while the exporting
   transaction remains open. `pg_dump` writes the custom-format dump to FD 3.
4. Prints one JSON proof document to stdout only after the dump succeeds. The
   JSON contract is `format: npay-db-proof-v1`, `capturedAt`, Node/pg/PostgreSQL
   versions, read-only isolation/timezone markers, and the table proof array.
   Child stderr is not forwarded; errors are reported without connection data.

`npay-backup/` inside the encrypted archive has this structure:

- `manifest.json`: UTC creation time; pinned `keyVersion`; actual resolved Node runtime target;
  runtime, Node, pg and PostgreSQL versions; snapshot isolation/timezone and
  per-public-table proof; SHA-256, byte size and mode for files under the
  database dump, source, runtime, `dist`, `node_modules`, uploads and
  recovery-config paths.
- `database/database.dump`: custom-format `pg_dump` output from the exported
  read-only snapshot.
- `application/source/`: deployed source, excluding `.git`, backups, logs,
  `.env*`, database dump/SQL files, dist, node_modules, and uploads.
- `application/dist/`, `application/node_modules/`, and `application/uploads/`:
  the actual deployed build, dependencies and uploaded files.
- `runtime/current/`: the contents reached by resolving
  `/opt/npay-runtime/current`, not the runtime symlink itself.
- `recovery-config/`: only present allowlisted files: `/etc/npay/npay.env`,
  `/etc/npay/production-data-ready`, `/etc/systemd/system/npay-app.service`,
  `/etc/nginx/sites-available/npay-domain`, `npay-default`, their actual
  `/etc/nginx/sites-enabled/` symlinks, and
  `/etc/nginx/conf.d/npay-cloudflare-realip.conf`. The required
  `/etc/letsencrypt/live/unlistedpro.net/{cert,chain,fullchain,privkey}.pem`
  symlinks are resolved only within `/etc/letsencrypt`; their PEM bytes are
  materialized as regular mode-`0600` copies at the same absolute-layout paths
  under recovery-config. The Certbot renewal config and
  `/etc/letsencrypt/renewal-hooks/deploy/npay-reload-nginx` are also included.
  Internal application/runtime/dependency links and enabled nginx symlinks are
  rewritten as relative links within the staged recovery tree. Missing required
  recovery files, dangling links, external links, or invalid TLS PEM material
  fail the run. `/etc/os-release` and the nginx main config are optional. The R2 backup credentials, pinned key-policy
  file, original ACME account, unrelated environment files, logs and unrelated
  `/etc` files are not collected. The engine refuses to archive `npay.env` if
  it contains R2 backup credential variables or the backup encryption
  passphrase.

The full tar.gz bundle is encrypted by the shared `crypto.cjs` `encryptFile`
helper using its authenticated `NPAYBK01` envelope before any upload. Recovery
must use that same helper's `decryptFile` interface; `run.cjs` does not implement
a second encryption format. All signed R2 operations use the shared `s3.cjs`
helper; only its HTTP 404 result means a preflight key is absent. R2 keys are unique
`npay/archives/<UTC timestamp>_<UUID>.npaybk` objects. A successful run
downloads its uploaded ciphertext again and verifies exact byte size, SHA-256,
GCM authentication and safe tar paths before updating the local success pointer.
The manifest and all recovery configuration are encrypted at rest in R2.
Tar verification checks both entry names and every archived symlink target for
absolute paths or escapes before any recovery extraction is considered.

## Schedule and status

The timer is configured for `19:00 UTC` daily (`04:00 KST`) with a five-minute
random delay and `Persistent=true`. This provides a daily cadence with an
approximately 24-hour RPO (up to the scheduled jitter) until a different cadence
is approved. The timer unit is intentionally **not enabled here**: the recovery
coordinator must first complete and approve a full isolated restore verification.
Only after that approval, enable it with:

```sh
systemctl enable --now npay-backup.timer
systemctl status npay-backup.timer
```

After approval, a root operator can run or inspect the oneshot without printing
credential values:

```sh
systemctl start npay-backup.service
systemctl status npay-backup.service
cat /var/lib/npay-backup/last-success.json
```

The status JSON contains only the immutable object key, encrypted byte count and
checksum, verification entry count, completion time, table count, and pinned
key version. Never dump
the service environment, backup environment file, decrypted bundle or
`npay.env` to a terminal or log.

## Isolated recovery verification only

There is no operational restore command in this service. Do not restore this
archive over the currently operating database or use it to reset, seed, migrate,
or replace production data. Before enabling the timer, the recovery coordinator
must test a retrieved archive on an isolated recovery host/cluster with no
production database route or credentials:

1. Use separately secured R2 credentials to retrieve one immutable object;
   decrypt it only into a root-only temporary directory. Confirm GCM
   authentication, the archive path listing, manifest checksums and modes.
2. Restore the dump only into a newly created disposable database on that
   isolated PostgreSQL cluster. Compare public-table counts and the sorted-row
   hash proof against `manifest.json`; verify `dist`, runtime, uploads and
   recovery-config checksums as well.
3. Test application recovery only with isolated synthetic credentials and a
   private network. The archived production app environment must not be used to
   start an isolated app that could reach the operating database.
4. Record the verification and coordinator approval separately. Do not enable
   `npay-backup.timer` until approval is explicit.

Keep the encryption passphrase escrowed independently of this VPS and retain it
for as long as any R2 archive is retained. No retention or lifecycle policy is
currently implemented or approved.

TLS certificates and private keys are included only inside the encrypted
recovery archive. The original Certbot ACME account is deliberately not
captured. On a new server, reissue/re-register the domain with Certbot and
validate the new deployment before enabling automatic certificate renewal;
do not assume the restored renewal config alone reconstitutes ACME account
state.