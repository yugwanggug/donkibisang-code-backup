# NPAY off-VPS backups

## Current preserved-release deployment

The current server uses `/etc/npay/backup-layout.json` containing exactly
`{"profile":"preserved-release-v1"}`. This is non-secret, root-owned and not
group/world-writable; it is readable by `npay` for the snapshot helper.
Private identity files remain under root-only `/etc/npay-backup` (0700).
Without this explicit profile the tools retain the legacy layout below.

The active application and runtime are `/opt/npay/current/application` and
`/opt/npay/current/runtime/current`. The production unit is `npay.service`;
Nginx uses `sites-available/npay`, `sites-enabled/npay`, and the existing
`npay-nginx-reload` certificate hook for `unlistedpro-st.net`. Do not create
dummy readiness markers, change the production service, or rename its
configuration just to satisfy legacy backup paths. Install the existing units
with the corresponding `preserved-release/*.conf` drop-ins.

The recovered running application contains build/dependencies/uploads but no
editable source. Its source baseline is separately preserved at
`/opt/npay-backup-source/current` (root-private), recovered from the authenticated
R2 archive **only after every archived build digest matches the operating
build**. GitHub exports that baseline and the independently installed backup
tools, never a zero-file source snapshot. Future operating code changes must
update this baseline with their matching source; do not substitute local
workspace code or rebuild the operating app from a masked GitHub snapshot.

New encrypted archives contain the exact active build, dependencies, runtime,
uploads, this source baseline, recovery configuration and `backup-tools/`.
The verifier supports both legacy archives and the preserved-release recovery
configuration and checks the additional backup-tool hashes.

The PostgreSQL proof subprocess cannot traverse the private operating release.
Install only the byte-identical Node binary at
`/opt/npay-backup-runtime/bin/node` with root ownership and mode 0755; compare it
against the active binary when provisioning or changing the runtime. The
verifier uses this binary only for its restricted PostgreSQL-account helper.
Do not make the operating release or extracted recovery secrets accessible to
`postgres` to solve a runtime access error.

Use `npay-backup-manual.service` for manual paired checks. It explicitly passes
`--manual`; do not rely on changing the system manager's environment or count a
manual check as a scheduled slot. The normal timer remains 03:00/15:00 UTC
(12:00/00:00 KST), and report retries run separately every five minutes.

The one-time `restore-backup-identity.cjs` accepts the three backup secrets only
on stdin. It authenticates the previous encrypted archive, reads only bounded
regular identity metadata, restores the existing monitor identity, and pins
the same proven passphrase/key version. The missing policy verifier is
re-established with a fresh salt; no passphrase is rotated. It never restores
the archived database or runs archived code. Treat any extracted historical
source as private, and keep secret inputs and policy material out of logs.

This root-owned coordinator starts the existing encrypted Cloudflare R2 backup
engine and the separate GitHub backup worker in parallel on each trigger. The R2
engine makes a read-only PostgreSQL snapshot, packages the operating
app/runtime/uploads and approved recovery configuration, encrypts the complete
archive locally, and uploads an immutable object to Cloudflare R2. The paired
jobs never restart `npay-app.service`; they do not change or restore the live
database or delete remote objects.

## Required setup

The deployed app and Node runtime are `/opt/npay` and
`/opt/npay-runtime/current`. The service runs as root; only the database snapshot
child is run as OS user `npay` for PostgreSQL peer authentication.
Install executable backup tools into `/opt/npay-backup`, owned by root with
directory mode `0755` and file mode `0644`. Every parent directory must be
root-owned and not writable by the app user. A root-owned subdirectory below
the app-owned `/opt/npay` is insufficient: the app owner can rename that
directory and replace scheduled root code. Do not execute root backup tools
directly from the app source tree.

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

Create `/etc/npay-backup/monitor.env` as a root-owned mode-`0600` file with
`BACKUP_MONITOR_URL` set to the HTTPS base URL for the report receiver and
`BACKUP_MONITOR_REPORT_SECRET` set to its 64-hex-character HMAC secret. The
coordinator posts only allowlisted per-job proofs and sanitized error codes to
`/report` using the receiver's timestamped HMAC-SHA256 request signature. The
secret, Telegram tokens, raw child stderr, and backup credentials are never
included in reports. Each report is first atomically saved in the
root-private `/var/lib/npay-backup/reports` outbox and is removed only after a
successful HTTP 2xx acknowledgement. Monitor outages therefore leave results
queued for the five-minute report retry timer; they do not turn a completed
backup into an unrecorded result.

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

## External monitor deployment

Use the dedicated `donkibisang-backup-monitor` Worker only; never modify another
project's Worker or upgrade the account plan for this setup. The non-secret API
metadata is defined by `monitor-deployment.cjs`. Upload `monitor-worker.mjs` as
an ES module using that metadata: `MONITOR` must bind to SQLite Durable Object
class `BackupMonitor`, with migration tag `v1` and
`new_sqlite_classes: ["BackupMonitor"]`. Observability and Logpush are disabled.

1. Run `provision-monitor.cjs init` as root, providing `{telegramToken,chatId}`
   only through standard input from a secured runtime. This creates a mode-0600
   temporary enrollment file and prints only `enrollmentSha256`.
2. Pass that public digest to `metadata(enrollmentSha256)` for the upload.
   Never put the bot token, enrollment secret or report secret in Worker source,
   environment bindings, API metadata, GitHub or a terminal command.
3. Enable the new Worker's workers.dev subdomain, then run
   `provision-monitor.cjs enroll <verified-https-worker-url>` on the VPS.
   Runtime credentials travel directly over TLS into private Durable Object
   storage; the root CLI creates `monitor.env` and removes the temporary file.
4. If an account Cron slot is available, configure `*/5 * * * *` on this Worker.
   Cron propagation can take 15 minutes. No paid upgrade is needed if the account
   has no free Cron slot: the Durable Object's persisted five-minute alarm is
   independently armed by activation and does not depend on the VPS.
5. Complete a manually labelled pair and check private `status` plus explicitly
   labelled `self-test` notifications. Only then call `activate`; it monitors
   future 00:00/12:00 KST slots, not past slots before activation.

On the first schedule transition, stop the old backup timer and initialize
its systemd persistent timestamp to the activation time before enabling the new
timer. This prevents an old pre-activation slot from being submitted as a new
scheduled run. Subsequent missed triggers still use `Persistent=true`.

The optional root-only `monitor.env` is included **inside the encrypted R2
recovery archive**, never in GitHub or the plaintext recovery-tool prefix.
Preserve it when recovering to a new host so the existing external monitor can
authenticate the replacement VPS without resetting its private state.

## Dedicated GitHub access

Only `yugwanggug/donkibisang-code-backup` is used, with append-only snapshots on
`vps-backup`. The VPS has no original Git history: this branch records its
operating-source baseline and subsequent snapshot changes, not past Replit
checkpoint history. It excludes the live database, uploads, environment files,
private keys, logs and data documents. The encrypted R2 archive remains the
source of truth for the actual operating build and data.

Credential literals and password-bearing database URLs found in approved app
source are masked **only in the GitHub export**, never in the operating source.
`BACKUP_REDACTIONS.md` lists only their paths, lines and static rule names.
Ambiguous matches remain a hard failure, and backup tools are never exempted or
rewritten by this masking. Exports and the Git index are checked again before
pushing. A secret-only value change can leave the masked Git snapshot unchanged;
the corresponding exact operating version is retained in the encrypted R2
archive. Do not rebuild and deploy a masked snapshot over the operating app.

The root service requires `/usr/bin/git`, `/usr/bin/ssh`, a repository-only
write-enabled deploy key at
`/etc/npay-backup/github-donkibisang-backup-ed25519` (root, mode 0600), and
GitHub's verified public SSH host keys at
`/etc/npay-backup/github_known_hosts`. Pin the host keys from GitHub's official
HTTPS `/meta` API and keep strict host-key checking enabled. Never use a broad
account token or an old account/repository connection. When replacing the VPS,
create and approve a new repository-only key; existing remote snapshot history
must be fetched and appended, never force-pushed or deleted.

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
install -d -o root -g root -m 0700 /var/lib/npay-backup/reports
chown root:root /etc/npay/backup.env
chmod 0600 /etc/npay/backup.env
chown root:root /var/lib/npay-backup/key-policy.json
chmod 0600 /var/lib/npay-backup/key-policy.json
install -o root -g root -m 0644 /opt/npay-backup/npay-backup.service /etc/systemd/system/npay-backup.service
install -o root -g root -m 0644 /opt/npay-backup/npay-backup.timer /etc/systemd/system/npay-backup.timer
install -o root -g root -m 0644 /opt/npay-backup/npay-backup-report.service /etc/systemd/system/npay-backup-report.service
install -o root -g root -m 0644 /opt/npay-backup/npay-backup-report.timer /etc/systemd/system/npay-backup-report.timer
systemctl daemon-reload
```

The backup service is separate from `npay-app.service` and never invokes an app
restart. A root-owned kernel `flock` coordinator lock prevents overlapping
scheduled or manual pairs; each R2 run uses a random mode-`0700` work directory.
Both children start together. Their success/failure reports are independent: a
failed job does not suppress its partner's result. The R2 coordinator accepts the
engine's success pointer only when its private-file modification time changed
and its completion timestamp belongs to the current invocation. The only R2
success pointer is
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
  `/etc/letsencrypt/live/unlisted-pro.net/{cert,chain,fullchain,privkey}.pem`
  symlinks are resolved only within `/etc/letsencrypt`; their PEM bytes are
  materialized as regular mode-`0600` copies at the same absolute-layout paths
  under recovery-config. The Certbot renewal config and
  `/etc/letsencrypt/renewal-hooks/deploy/npay-reload-nginx` are also included.
  Older encrypted archives retain their historical TLS domain and remain
  verifiable. Restoring an old archive must not reactivate a retired domain:
  issue the active domain's certificate and update nginx before serving traffic.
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

## Schedule, reporting, and status

The pair timer runs at `03:00 UTC` and `15:00 UTC` (`12:00` and `00:00 KST`),
with zero randomized delay and `Persistent=true`. This is a nominal 12-hour
backup interval; missed or failed runs extend the actual recovery point.
`npay-backup-report.timer` retries pending monitor reports every five minutes
independently of the pair timer. Both timer units are intentionally **not enabled
here**: the recovery coordinator must first complete and approve a restore
verification into a separately created disposable database.
Only after that approval, enable them with:

```sh
systemctl enable --now npay-backup.timer
systemctl enable --now npay-backup-report.timer
systemctl status npay-backup.timer
```

After approval, a root operator can run the scheduled pair, manually label a
verification pair, or flush the report outbox without printing credential values:

```sh
systemctl start npay-backup.service
systemd-run --wait --pipe --unit=npay-backup-manual.service \
  --property=WorkingDirectory=/opt/npay-backup \
  --property=EnvironmentFile=/etc/npay/npay.env \
  --property=EnvironmentFile=/etc/npay/backup.env \
  --property=EnvironmentFile=/etc/npay-backup/monitor.env \
  --property=Environment=NPAY_BACKUP_MODE=manual \
  /opt/npay-runtime/current/bin/node /opt/npay-backup/coordinate.cjs --manual
systemctl start npay-backup-report.service
systemctl status npay-backup.service
cat /var/lib/npay-backup/last-success.json
```

The coordinator also accepts `--manual` or `NPAY_BACKUP_MODE=manual` from an
appropriately configured root transient unit. It rejects overlapping scheduled
or manual starts. The report service needs only
`/etc/npay-backup/monitor.env`, not the app or R2 environment files. Each report
identifies the scheduled slot or manual start and carries one independent
`success` or `failure` outcome for `r2` or `github`.

The status JSON contains only the immutable object key, encrypted byte count and
checksum, verification entry count, completion time, table count, and pinned
key version. Never dump
the service environment, backup environment file, decrypted bundle or
`npay.env` to a terminal or log.

## Isolated recovery verification only

There is no operational restore command in this service. Do not restore this
archive over the currently operating database or use it to reset, seed, migrate,
or replace production data. The manual `npay-backup-verify.service` retrieves
the latest archive, checks encryption and file integrity, restores only into a
newly generated disposable database on the **same VPS and PostgreSQL cluster**,
compares every public-table proof, and deletes that database and its private
working files. A passing check establishes archive and database restore
integrity but **does not prove that a fresh VPS can start the app**. This check
is a same-host disposable-database restoration, not a new-host restoration.
Inspect the cleanup result before enabling the timers.

For a full host-loss rehearsal, additionally test a retrieved archive on a
separate recovery host/cluster with no production database route or credentials:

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
4. Record the host-loss rehearsal result separately. The timer can be enabled
   after the manual disposable-database verification succeeds under the
   approved twice-daily backup plan; do not claim fresh-host recovery was tested
   unless this separate rehearsal is performed.

Keep the encryption passphrase escrowed independently of this VPS and retain it
for as long as any R2 archive is retained. No retention or lifecycle policy is
currently implemented or approved.

TLS certificates and private keys are included only inside the encrypted
recovery archive. The original Certbot ACME account is deliberately not
captured. On a new server, reissue/re-register the domain with Certbot and
validate the new deployment before enabling automatic certificate renewal;
do not assume the restored renewal config alone reconstitutes ACME account
state.