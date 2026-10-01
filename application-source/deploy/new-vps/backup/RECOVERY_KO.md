# VPS가 없어졌을 때 복구하기

이 문서와 `crypto.cjs`는 암호화된 백업과 별도로 비공개 R2의 `npay/recovery-tools/`에 보관한다. 복호화 도구가 암호화 파일 안에만 있어서 사용할 수 없는 상황을 피하기 위한 구성이다. 이 문서에는 실제 비밀번호나 접근 키를 기록하지 않는다.

## 준비물

- 본인 Cloudflare 계정으로 접근할 수 있는 `unlistedpro-vps-backups` 버킷.
- `npay/archives/`의 복구할 `.npaybk` 파일.
- 해당 백업을 만들 때 사용한 암호화 비밀번호. 본인 비밀번호 관리자 등에 VPS와 별도로 보관해야 한다. 비밀번호를 잃으면 백업을 복호화할 수 없다.
- `npay/recovery-tools/`의 `crypto.cjs`, 상세 `README.md`, 이 문서.
- 새 서버 또는 격리된 복구 작업 환경. 현재 운영 서버에 복원하지 않는다.

Cloudflare 콘솔에서 파일을 내려받으면 기존 VPS의 R2 접근 키가 없어도 된다. 서버에서 직접 내려받으려면 본인 계정에서 해당 버킷 전용 읽기 키를 새로 만들 수 있다. R2 접근 키와 백업 암호화 비밀번호는 서로 다르며, 새 접근 키로 기존 암호화 비밀번호를 대신할 수 없다.

## 복호화

가능하면 원래 서버와 같은 Ubuntu 24.04, Linux x64, PostgreSQL 16 환경을 사용한다. 복호화 실행에는 Node.js가 필요하며 별도의 npm 패키지를 설치할 필요는 없다.

새 서버의 관리자 전용 폴더에서 다음을 실행한다. 파일 이름을 `backup.npaybk`로 맞추고 `crypto.cjs`도 같은 폴더에 둔다. 비밀번호를 명령행 인자, 채팅, 셸 이력에 직접 입력하지 않는다.

```bash
umask 077
mkdir -p /root/npay-recovery
chmod 700 /root/npay-recovery
cd /root/npay-recovery
read -r -s -p '백업 암호화 비밀번호: ' BACKUP_ENCRYPTION_PASSPHRASE
printf '\n'
export BACKUP_ENCRYPTION_PASSPHRASE
node -e 'require("./crypto.cjs").decryptFile({inputPath:"backup.npaybk",outputPath:"bundle.tar.gz",passphrase:process.env.BACKUP_ENCRYPTION_PASSPHRASE}).catch(()=>{console.error("복호화 실패");process.exitCode=1;})'
unset BACKUP_ENCRYPTION_PASSPHRASE
```

출력 파일이 이미 있으면 덮어쓰지 않는다. 비밀번호가 다르거나 파일이 훼손되면 복호화가 실패한다. 인증을 통과하지 못한 파일을 복원 대상으로 사용하지 않는다.

## 새 서버 복원 순서

1. 상세 `README.md`에 따라 압축 파일의 경로·심볼릭 링크를 먼저 검사한다. 절대 경로나 상위 폴더로 벗어나는 항목을 추출하지 않는다. 관리자 전용 작업 폴더에만 추출한다.
2. `npay-backup/manifest.json`으로 DB 덤프, 파일 체크섬, 운영 Node/PostgreSQL 버전, 암호화 키 버전을 확인한다.
3. 새 서버의 **별도 임시 DB**에 `database/database.dump`를 먼저 복원해 모든 테이블의 행 수와 내용 지문을 비교한다. 기존 DB를 지우거나 덮어쓰지 않는다.
4. `application/dist`와 `application/node_modules`, `runtime/current`를 함께 사용해 당시 실행 버전을 복구한다. `application/source`는 참고용 운영 소스다. 과거에 `dist`만 반영한 변경이 있으므로 소스를 바로 재빌드하면 실제 운영 기능이 사라질 수 있다.
5. 업로드 파일과 `recovery-config`의 앱 환경설정을 관리자 권한으로 복구한다. 특히 기존 `SESSION_SECRET`을 임의로 바꾸지 않는다. 이 값이 달라지면 보관 중인 회원 지원용 비밀번호를 읽을 수 없다.
6. 실행 계정, PostgreSQL 역할·권한, 폴더 소유권·실행 권한을 새 서버에서 구성한다. 백업 작업 폴더의 관리자 전용 권한을 앱 실행 폴더에 그대로 적용해 앱 계정의 접근을 막지 않도록 한다.
7. 포함된 Nginx·TLS 설정을 확인한다. 인증서의 현재 유효 기간과 새 서버의 자동 갱신을 별도로 확인한다. 이전 ACME 계정에 의존하지 않도록 필요한 경우 인증서를 새로 발급하고 Certbot 등록·갱신을 재구성한다.
8. 새 서버에서 로그인·회원·거래·업로드·관리자 기능을 검증한 뒤에만 공개 도메인을 연결한다. 새 서버에서 이미 발생한 회원·거래가 있다면 먼저 병합 기준을 정한다.
9. 자동 백업을 새로 설정할 때는 기존 백업의 암호화 비밀번호를 별도 보관한 상태로 키 연속성 정책을 명시적으로 구성한다. 접근 키는 새 버킷 전용 키를 사용할 수 있다.

현재 서버에 남아 있는 `backup.env`, SSH 비밀번호, 이전 서버 접속 자체는 복구의 전제 조건이 아니다. 단, Cloudflare 접근과 독립적으로 보관한 **해당 백업의 암호화 비밀번호**는 필요하다.

## 주기와 보관

매일 백업은 마지막 성공 백업 이후 발생한 변경을 모두 보장하지 못한다. 정상적으로 매일 성공하더라도 최대 약 24시간의 변경분이 유실될 수 있으며, 실패가 지속되면 그보다 길어질 수 있다.

현재 구성은 R2 백업을 자동 삭제하지 않는다. 보존 기간·삭제 정책과 더 짧은 백업 주기는 별도로 정한다.