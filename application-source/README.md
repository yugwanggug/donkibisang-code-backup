# Npay Lightsail 자체 운영 가이드

이 프로젝트는 AWS Lightsail Ubuntu 한 대에서 Node.js 앱과 PostgreSQL을 함께 운영할 수 있습니다. PostgreSQL은 서버 내부 `localhost`에서만 사용하고, 외부에는 Nginx가 HTTP/HTTPS만 공개하는 구성을 권장합니다.

> 기존 Replit 배포와 프로덕션 DB는 이 문서의 명령만으로 바뀌지 않습니다. 데이터 복원 명령은 **대상 VPS DB를 삭제한 뒤** 백업 내용으로 덮어쓰므로, 반드시 점검 시간에 실행하세요.

## 1. 서버 준비

Lightsail에서 Ubuntu 인스턴스를 만들고, 네트워킹 화면에서 다음 포트만 엽니다.

- `22` — SSH
- `80` — HTTP
- `443` — HTTPS 인증서 적용 후

SSH로 접속한 뒤 소스를 `/opt/npay`에 복제합니다.

```bash
sudo apt-get update
sudo apt-get install -y git
sudo mkdir -p /opt/npay
sudo chown "$USER":"$USER" /opt/npay
git clone <현재-프로젝트-Git-저장소-주소> /opt/npay
cd /opt/npay
sudo bash deploy/lightsail/install.sh
sudo bash deploy/lightsail/setup-postgres.sh
```

`setup-postgres.sh`는 기본값으로 권한을 분리한 `npay_app` 사용자와 `myapp` 데이터베이스를 준비합니다. 다른 이름이 필요하면 다음처럼 실행합니다.

```bash
sudo DB_USER=npay DB_NAME=npay_app bash deploy/lightsail/setup-postgres.sh
```

PostgreSQL은 기본적으로 로컬 연결만 사용합니다. `postgresql.conf`의 `listen_addresses`를 외부 IP로 변경하거나 Lightsail 방화벽에서 5432 포트를 열지 마세요.

## 2. 앱 환경변수 만들기

실제 환경변수 파일은 Git에 올리지 않습니다.

```bash
sudo cp .env.example /etc/npay/app.env
sudo chown "$USER":"$USER" /etc/npay/app.env
sudo chmod 640 /etc/npay/app.env
nano /etc/npay/app.env
```

아래 값을 실제 값으로 변경합니다.

```dotenv
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://npay_app:여기에_설정한_URL인코딩_DB_비밀번호@localhost:5432/myapp
SESSION_SECRET=여기에_긴_무작위_문자열
ADMIN_INITIAL_PASSWORD=처음_생성할_관리자_강력한_비밀번호
```

`SESSION_SECRET`은 다음 명령으로 생성할 수 있습니다.

```bash
openssl rand -base64 48
```

DB 비밀번호에 `@`, `:`, `/`, `#`, `%` 같은 문자가 있으면 URL 인코딩한 값을 `DATABASE_URL`에 넣어야 합니다. 예를 들어 `@`는 `%40`입니다.

`ADMIN_INITIAL_PASSWORD`는 빈 DB에서 최초 `admin` 계정을 만들 때만 사용됩니다. 계정이 생성된 뒤에는 `/etc/npay/app.env`에서 이 값을 삭제할 수 있습니다. 프로덕션에서는 이 값과 `SESSION_SECRET`, `DATABASE_URL`이 없으면 앱이 시작되지 않습니다.

`DATABASE_URL`이 설정되지 않은 로컬 개발 환경에서는 앱이 `[REDACTED:DATABASE_URL]`을 기본값으로 참조합니다. 운영 환경에서는 반드시 `/etc/npay/app.env`의 실제 값으로 설정하세요.

## 3. 신규 VPS DB 초기화

빈 PostgreSQL DB라면 앱 스키마를 먼저 적용합니다.

```bash
cd /opt/npay
set -a
. /etc/npay/app.env
set +a
npm ci
npm run db:migrate
```

앱을 처음 실행하면 PostgreSQL 세션 테이블도 자동 생성됩니다. 이미 운영 데이터를 복원할 계획이면 이 단계 대신 아래의 데이터 복원부터 수행해도 됩니다.

## 4. 기존 전체 데이터 이전

`scripts/migrate-data.js`는 PostgreSQL custom dump를 사용하므로 모든 테이블, 인덱스와 세션 데이터를 포함합니다. 이전의 일부 테이블만 SQL로 내보내던 도구는 전체 이전에 사용하지 마세요.

### 일반 PostgreSQL 원본에서 백업 만들기

원본 DB에 접근 가능한 환경에서 실행합니다. 접속 문자열은 화면·채팅·Git에 남기지 마세요.

```bash
cd /opt/npay
export SOURCE_DATABASE_URL='[REDACTED:DATABASE_URL]'
npm run migrate:data -- export --out /tmp/npay-source.dump
unset SOURCE_DATABASE_URL
```

생성된 `/tmp/npay-source.dump`를 SSH로 VPS에 복사합니다.

```bash
scp /tmp/npay-source.dump ubuntu@<LIGHTSAIL_IP>:/tmp/
```

VPS에서 앱을 중지한 후 복원합니다. 이 명령은 `myapp` DB의 기존 테이블을 교체합니다.

```bash
cd /opt/npay
pm2 stop npay-app || true
export TARGET_DATABASE_URL='[REDACTED:DATABASE_URL]'
npm run migrate:data -- import \
  --file /tmp/npay-source.dump \
  --confirm-import \
  --target-database=myapp
unset TARGET_DATABASE_URL
rm -f /tmp/npay-source.dump
```

### 기존 GitHub 암호화 백업을 VPS로 복원하기

기존 `production-backups` 브랜치에서 `.dump.enc` 파일을 안전하게 내려받은 경우에는 다음을 사용합니다. 이 방식은 GitHub에 저장된 암호화 덤프를 그대로 VPS DB에 복원합니다.

```bash
cd /opt/npay
pm2 stop npay-app || true
export TARGET_DATABASE_URL='[REDACTED:DATABASE_URL]'
export BACKUP_ENCRYPTION_KEY='Replit에_저장한_동일한_암호화_키'
npm run migrate:data -- import-encrypted \
  --file /tmp/production-backup.dump.enc \
  --confirm-import \
  --target-database=myapp
unset TARGET_DATABASE_URL BACKUP_ENCRYPTION_KEY
rm -f /tmp/production-backup.dump.enc
```

복원 직후 앱을 시작하고 로그인·거래·관리자 화면을 확인하세요. 백업·암호화 키·DB 접속 문자열은 Git에 저장하지 않습니다.

## 5. 앱 빌드 및 24시간 실행

```bash
cd /opt/npay
bash deploy/lightsail/deploy-app.sh
pm2 status
pm2 logs npay-app
```

PM2를 서버 재부팅 후에도 자동 시작하도록 설정합니다. 출력되는 `sudo ...` 명령을 한 번 복사해 실행한 뒤 저장합니다.

```bash
pm2 startup systemd -u "$USER" --hp "$HOME"
pm2 save
```

앱은 `0.0.0.0:3000`에서 실행되고, Nginx가 외부 요청을 `127.0.0.1:3000`으로 전달합니다. WebSocket 채팅 연결도 Nginx 설정에 포함되어 있습니다. `NODE_ENV=production`에서는 HTTP 요청을 HTTPS로 강제 이동하고 보안 세션 쿠키만 발급하므로, 아래 HTTPS 설정을 완료하기 전에는 외부 공개하지 마세요.

## 6. Nginx 연결

도메인을 Lightsail IP에 연결한 뒤, `deploy/lightsail/nginx-npay.conf`의 `server_name _;`를 실제 도메인으로 바꾸고 기본 설정을 적용합니다.

```bash
sudo cp /opt/npay/deploy/lightsail/nginx-npay.conf /etc/nginx/sites-available/npay
sudo ln -sf /etc/nginx/sites-available/npay /etc/nginx/sites-enabled/npay
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

그 다음 Certbot으로 HTTPS를 적용합니다.

```bash
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d example.com
```

## 7. 운영·업데이트 명령

```bash
# 상태 및 로그
pm2 status
pm2 logs npay-app
sudo systemctl status postgresql nginx

# 새 코드 배포
cd /opt/npay
git pull
bash deploy/lightsail/deploy-app.sh

# DB 접속
psql "$(grep '^DATABASE_URL=' /etc/npay/app.env | cut -d= -f2-)"
```

문제가 생기면 먼저 `pm2 logs npay-app`, `sudo journalctl -u nginx -n 100`, `sudo journalctl -u postgresql -n 100`을 확인하세요.

## 8. GitHub `main` 자동 배포

GitHub `main` 브랜치에 반영되면 GitHub Actions가 Lightsail에 SSH로 접속해 최신 코드를 받고, 빌드와 PM2 재시작을 자동으로 수행할 수 있습니다. 최초 1회만 두 종류의 SSH 키를 설정하면 이후 GitHub PAT 입력은 필요하지 않습니다.

### 1. Lightsail이 GitHub에서 코드를 받을 읽기 전용 키

Lightsail SSH 터미널에서 아래를 실행해 배포 키를 만듭니다.

```bash
mkdir -p ~/.ssh
chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/npay-github-deploy -N '' -C 'npay-lightsail-github-pull'
cat ~/.ssh/npay-github-deploy.pub
```

출력된 **공개 키** 한 줄을 GitHub 저장소 `salzajebal/npay-bisangjang`의 **Settings → Deploy keys → Add deploy key**에 등록합니다. 쓰기 권한은 선택하지 않습니다.

등록 후 Lightsail에서 GitHub 원격 주소를 SSH 키 방식으로 바꿉니다.

```bash
cat >> ~/.ssh/config <<'EOF'
Host github.com-npay
  HostName github.com
  User git
  IdentityFile ~/.ssh/npay-github-deploy
  IdentitiesOnly yes
EOF
chmod 600 ~/.ssh/config

cd /opt/npay
git remote set-url origin git@github.com-npay:salzajebal/npay-bisangjang.git
git pull --ff-only origin main
```

### 2. GitHub Actions가 Lightsail에 접속할 전용 키

Lightsail에서 아래 명령으로 전용 키를 만들고 공개 키를 현재 사용자에게 등록합니다.

```bash
ssh-keygen -t ed25519 -f /tmp/npay-github-actions -N '' -C 'npay-github-actions'
cat /tmp/npay-github-actions.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
```

아래 명령의 출력은 GitHub Actions 비밀값에만 붙여넣고, 채팅이나 소스 코드에는 넣지 마세요.

```bash
cat /tmp/npay-github-actions
rm -f /tmp/npay-github-actions /tmp/npay-github-actions.pub
```

### 3. GitHub Actions 비밀값 등록

GitHub 저장소의 **Settings → Secrets and variables → Actions → New repository secret**에서 아래 값을 등록합니다.

- `LIGHTSAIL_HOST` — Lightsail의 공인 IP 또는 도메인
- `LIGHTSAIL_USER` — 일반적으로 `ubuntu`
- `LIGHTSAIL_SSH_PORT` — 일반적으로 `22`
- `LIGHTSAIL_SSH_KEY` — 위에서 복사한 GitHub Actions 전용 개인 키 전체
- `LIGHTSAIL_HOST_FINGERPRINT` — Lightsail에서 아래 명령으로 확인한 `SHA256:`로 시작하는 값

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
```

설정을 마친 뒤 `main`에 새 커밋을 올리면 **Actions** 탭의 `Deploy to Lightsail` 작업이 실행됩니다. 이 작업은 `/opt/npay`에서 `git pull --ff-only origin main`을 수행한 뒤 `deploy/lightsail/deploy-app.sh`로 빌드와 PM2 재시작을 진행합니다.