# 증권플러스 비상장 주식관리 시스템

## Overview
A securities platform for Korean unlisted stocks (비상장주식), branded as 증권플러스 비상장, matching the design and structure of ustockplus.com. Features stock rankings, IPO calendar, news, expert reports, theme-based stocks, discussion forums, and tips sections. Members can register, login, and view their stock transaction history. Administrators can manage members and process stock in/out (입고/출고) transactions.

## Architecture
- 최신 사용자 지정 복구 대상은 `85.11.182.92`이다. `160.119.64.19` 대신 이 신규 서버에 기존 서버의 최신 암호화 R2 백업을 토대로 운영 실행본·DB·업로드·자동 백업을 복구한다. 복원 완료 전 이를 현재 가동 서버라고 단정하지 않는다.
- 최신 승인 도메인은 `stunlistedpro.net`만이다. 사용자가 최종 선택으로 이 주소를 명시했으며 `best-wallets.net`은 사용하지 않는다. 사용자 Cloudflare 화면의 기존 A 레코드 대상은 `160.119.64.19`였으며, 새 복구 대상 `85.11.182.92`에 앱 복원과 검증을 마친 뒤 전환해야 한다. 사용자가 기존 도메인 연결을 모두 끊도록 요청했으므로 이전 도메인을 다시 앱에 연결하지 않는다. 회원의 도메인 분류와 과거 거래·접속 기록은 이 요청으로 변경하지 않는다.
- 이전 운영 서버는 `85.11.190.34`였으며 `unlistedpro-st.net`, `stunlisted-pro.com`, `stunlistedpro.com`이 같은 앱을 제공했다. 아래 과거 VPS 구성보다 위 최신 복구 대상과 도메인 정책을 우선한다.
- **Frontend**: React + Vite + TailwindCSS + shadcn/ui + wouter routing
- **Backend**: Express.js with session-based auth (bcrypt password hashing)
- **Database**: PostgreSQL with Drizzle ORM
- **Sessions**: connect-pg-simple for PostgreSQL session storage

## Brand Colors
- Primary: #E8344E (red/coral)
- Text: #222 (headings), #666 (secondary)
- Borders: #eee, #f5f5f5
- Price up: red (#f04452), Price down: blue (#3182f6)

## Key Pages
- `/` - Main landing page with 증권플러스 비상장 design: stock rankings table (10 unlisted companies with real-time price fluctuation), IPO calendar sidebar, news section (Google RSS), expert reports, theme stocks, discussions, tips
- `/home` - Promotional page (증권플러스 branding, hero sections, CTAs)
- `/login` - User login with transfer request panel
- `/register` - User registration
- `/dashboard` - User dashboard showing stock holdings and transaction history
- `/chat` - 1:1 customer service chat (WebSocket)
- `/admin` - Admin panel (login: admin / admin123)

## Admin Features
- 회원정보열람, 회원정보변경, 회원동결/해제, 회원삭제
- 입고/출고 처리 (configurable stock name for unlisted stocks)
- 입고량 수정, 1:1 상담
- 종목 관리: IPO 청약 종목 추가/수정/삭제, 활성/비활성 관리, 청약진행중/청약예정 상태 관리
- 국내 주식 종목 검색 (140+ Korean stocks searchable for activation)

## Stock Categories (비상장)
- 일반, 공모주, 스팩, 장외, 기타

## Database Schema
- `users` - Members with bank info, admin flag, isFrozen flag
- `stock_transactions` - Stock in/out records per user with category, quantity, price
- `transfer_requests` - Transfer-out requests with status, default stockName "비상장주식"
- `chat_rooms` - 1:1 chat rooms per user
- `chat_messages` - Chat messages with roomId, senderId, senderRole
- `ipo_stocks` - IPO stocks with stockName, startDate, endDate, brokers, priceMin, priceMax, competitionRate, status (active/inactive), subscriptionStatus (청약진행중/청약예정)
- `session` - Express sessions

## API Routes
- Auth: POST /api/auth/register, /api/auth/login, /api/auth/logout, GET /api/auth/me
- User: GET /api/transactions/my, POST /api/stock-member-transfers, POST /api/withdraw-requests
- Admin: CRUD on /api/admin/users, /api/admin/transactions, /api/admin/ipo-stocks
- Public: GET /api/ipo-stocks (active IPO stocks for landing page)
- Chat: /api/chat/rooms, WebSocket /ws/chat
- Stock: GET /api/stocks/news (Korean unlisted stock news from Google RSS with caching)

대체출고 신청과 관리자 확인 기능을 복구했다. 내 계좌로 옮기기는 해당 종목의 확인된 상장일 오전 8시(한국시간)부터 회원이 직접 신청한다. 그 전에는 “상장 당일 오전 8시에 활성화됩니다.”를 안내한다. 상장·시간 경과만으로 신청이나 출고를 자동 실행하지 않으며, 회원 신청 후 관리자의 명시적인 승인으로 처리한다. 상장일을 확인할 수 없는 종목은 임의 날짜를 만들지 않고 신청을 막는다. 과거 신청·거래는 배포 시 변경하지 않는다. 일반 입출고·회원 간 주식 이전·출금신청은 별도 기능으로 유지한다.

## Running
`npm run dev` starts both frontend (Vite) and backend (Express) on port 5000.

## 현재 VPS 운영 현황
- 2026-10-17 사용자 요청으로 `72.60.194.39`에서 `85.11.190.34`로 이전했다. 도메인 DNS 변경은 사용자가 수행했고, 짧은 접수 중단을 승인했다.
- 로컬 소스를 재빌드하지 않고 원본 서버의 앱·Node 런타임·운영 설정·인증서·업로드와 최종 PostgreSQL 데이터를 이전했다. 앱과 DB의 시간대는 원본과 같은 `Etc/UTC`를 유지한다. 세션 비밀값과 기존 로그인 세션을 보존한다.
- 현재 실행 서비스는 `npay.service`이며 `/opt/npay/current/application`과 해당 릴리스의 Node 런타임을 사용한다. 앱은 `127.0.0.1:3000`, PostgreSQL은 로컬 연결로 제한하며 Nginx가 HTTPS 요청을 전달한다. 앱·Nginx·PostgreSQL 자동 시작과 인증서 갱신 타이머를 활성화했다.
- 최종 동기화 중 양쪽 앱을 멈추고 모든 공개 테이블의 행 지문·개수 및 업로드·운영 설정 일치를 확인했다. 공개 DNS는 신규 IP를 직접 반환하며 Cloudflare 프록시를 경유하지 않는다. 신규 서버에서 실제 공개 요청 수신과 HTTPS 200을 확인했다.
- 원본 서버의 앱은 중지하고 자동 시작을 해제했다. 원본 DB와 파일은 삭제하지 않았다. 신규 서버에서 접수가 재개됐으므로 원본을 임의 재가동하거나 이전 사본으로 되돌리지 않는다. 장애 시 신규 서버의 전환 후 기록부터 보존한다.
- 외부 백업은 앱과 별개인 `/opt/npay-backup`의 root 소유 도구와 `npay-backup.timer`로 관리한다. 현재 레이아웃 선택 파일은 `/etc/npay/backup-layout.json`이며, 비밀 설정은 `/etc/npay/backup.env`와 root 전용 `/etc/npay-backup`에 둔다. 수동 실행은 `npay-backup-manual.service`, 격리 DB 복원 검증은 `npay-backup-verify.service`를 사용한다. 복원 검증을 운영 DB에 수행하지 않는다.
- 운영 실행 폴더에는 편집 가능한 앱 소스가 없었다. 실행 빌드 전체의 지문이 일치한 암호화 R2 자료에서 해당 소스만 `/opt/npay-backup-source/current`로 복구했다. GitHub에는 이 소스 기준본과 백업 도구를 내보낸다. 운영 코드 변경 시 빌드에 대응하는 소스 기준본도 함께 보존하며, 임의의 로컬 소스나 가림 처리된 GitHub 사본으로 운영 앱을 재빌드하지 않는다.
- 아카이브 빌드의 지문 일치만으로 소스와 실행본의 완전한 정합성을 가정하지 않는다. 실행본에는 보관된 원본 소스 이후의 `dist` 전용 패치가 있다. 넥스아이 표시 수정은 기존 실행본을 지문 검증한 제한적 프런트엔드 패치로 반영했으며, 대응 소스와 `deploy/new-vps/NEXI_REGISTRATION_KO.md`를 함께 보존했다. 전체 재빌드 전에 모든 후속 패치의 소스 반영 여부를 확인한다.
- GitHub 백업 대상은 사용자가 재확인한 `yugwanggug/donkibisang-code-backup`의 `vps-backup` 브랜치를 유지한다. 다른 저장소에 새로 백업하거나 기존 이력을 덮어쓰지 않는다. 신규 VPS 전용 Deploy key로만 접속한다.
- 백업 봇 삭제 후 VPS 직접 알림 경로를 추가했다. `/opt/npay-backup/telegram-notifier.cjs`가 검증된 백업 완료 보고를 새 봇으로 전송하며, 독립적인 `npay-backup-telegram.timer`가 미전송 큐를 매분 재시도한다. 비밀 설정은 `/etc/npay-backup/telegram.json`(root 0600), 큐와 전송 기록은 `/var/lib/npay-backup/telegram`(0700)에 둔다. 설정과 서비스 파일은 암호화 R2 복구 자료에 포함하고 GitHub에는 비밀값을 내보내지 않는다.
- VPS 직접 알림은 서버 자체가 멈췄을 때의 외부 누락 감시를 대체하지 않는다. Cloudflare 인증은 정상이어도 이 대화에 관리 도구가 다시 붙지 않아, 기존 Worker의 삭제된 봇 토큰 교체는 미완료다. 기존 외부 감시 설정·이력·미전송 큐는 보존했다. 자세한 범위와 복구 절차는 `deploy/new-vps/backup/TELEGRAM_RECOVERY_KO.md`에 있다.
- 아래 `Hostinger VPS 운영 반영 원칙` 및 `새 VPS 이전 준비`의 주소·인증서 이름은 과거 구성이다. 현재 운영 기준은 이 절이며 이전 서버나 과거 도메인을 임의 재사용하지 않는다.

## Hostinger VPS 운영 반영 원칙
- 현재 승인된 앱 도메인은 `unlistedpro-st.com`만이다. 이전 `unlisted-pro.net`, `unlisted-stpro.com`, `unlisted-stpro.net` 연결은 해제한다. 인증서 묶음 이름 `unlisted-pro.net`은 기존 갱신·암호화 백업 경로 보존을 위해 유지하되 SAN은 새 도메인만 포함한다. `www` 및 다른 호스트는 별도 승인이 없으면 허용하지 않는다.
- 운영 배포 시 백업·초기화·데이터 보정 작업을 실행하지 않는다. 운영 DB·업로드·환경설정·기존 운영 데이터는 보존한다.
- 기존 VPS의 마지막 확인 웹 주소는 `https://ustockpro.net`이다(Cloudflare 경유). 당시 Nginx는 이 도메인만 허용했으나, 이후 서버 접근이 불가능해졌다. 기존 도메인 연결 해제 요청은 서버 접근 장애로 미적용이며 완료됐다고 보고하지 않는다.
- 사용자가 배포를 금지한 작업에서는 로컬 코드만 수정·검증하며, 별도로 배포를 요청하기 전까지 VPS에 반영하지 않는다.
- 운영 서버의 현재 소스를 기준으로 임시 작업본에서 변경 사항을 빌드한다. 운영 소스 자체는 수정하지 않는다.
- 운영 반영 범위는 `dist`로 제한한다. 데이터베이스, `uploads`, 환경설정 및 기존 운영 데이터는 변경하지 않는다.
- 배포 과정에서 백업, 복원, 초기화, 데이터 마이그레이션을 실행하지 않는다.
- `dist`만 반영하면 운영 소스에는 변경 사항이 남지 않으므로, 향후 전체 재빌드 시 변경 내용이 사라질 수 있음을 확인한다.

## 새 VPS 이전 준비
- 대상은 `187.127.217.152`이며 최신 수정 소스와 빌드 결과를 함께 준비한다. 기존 VPS와 운영 데이터에는 변경을 가하지 않는다.
- 사용자는 처음에는 DB 생성·복원을 보류했지만, 이후 원본 데이터를 확보하지 못해도 실제 앱을 공개하도록 요청했다. 새 서버에 빈 DB와 테이블 구조만 생성하며 오래된 GitHub SQL 백업은 복원하지 않는다.
- 이전 운영 서버에만 있던 확인된 동작도 유지한다: 거래정보 복사, 유캐스트 26,000원 설정, 브릴스 시세 기본값 19,500원, 운영 회원가입 자동 승인.
- 신규 회원가입은 모든 실행 환경에서 관리자 승인 없이 완료하고 즉시 로그인 가능하도록 처리한다. 기존 승인 대기·동결 회원의 상태는 일괄 변경하지 않는다.
- 운영 모드 자동 seed/복원/세션 테이블 생성과 DB 초기화·백업·데모 API를 차단한다. 실행에 필요한 운영 DB와 세션 설정이 없으면 명시적으로 실패한다.
- 새 서버 앱은 신규 빈 DB로 실행하며 자동 시작을 설정한다. 원본 회원·거래·업로드가 복구된 상태라고 보고하지 않는다. 기본 관리자·샘플 데이터는 입력하지 않는다.
- 승인된 새 도메인은 `unlistedpro.net`이다. Cloudflare를 통해 새 VPS로 도달함을 확인했고, HTTPS를 실제 앱에 연결한다. 기존 도메인과 IP 직접 요청은 새 서버에서 차단한다.
- 최초 관리자 자격정보는 별도 보안 입력으로 설정한다. 운영 평문 비밀번호 조회·저장과 응답/로그의 비밀번호 노출은 금지한다.
- 이후 원본 복원 시 새 서버의 신규 회원·거래를 보존하는 병합 기준부터 정하며, 임의 덮어쓰기·초기화를 하지 않는다.
- 자세한 실행 조건과 준비 파일은 `deploy/new-vps/README.md`에 있다. DB SQL, Git 이력, uploads, 환경파일, 자격정보는 코드 전송 대상이 아니다.

## VPS 외부 복구용 백업 구성
- 2026-10-01 사용자는 기존 Backblaze B2 계획 대신 Cloudflare R2를 운영 백업 저장소로 선택했다. VPS 장애 시 외부 자료만으로 새 서버에 복구하는 것이 목적이다.
- 최신 운영 소스의 코드 사본과 이후 변경 이력은 사용자가 지정한 새 비공개 저장소 `yugwanggug/donkibisang-code-backup`의 `vps-backup` 브랜치로 백업한다. 예전 Replit 개발 이력은 아직 포함하지 않는다. 기존 계정·연결·저장소를 임의로 재사용하지 않는다.
- 운영 DB, 업로드 파일, 실제 운영 실행 버전 및 복구에 필요한 환경설정·키는 암호화한 복구 자료로 R2에 보관한다. DB·업로드·환경파일·비밀값을 GitHub에 올리지 않는다.
- R2 대상 버킷은 `unlistedpro-vps-backups`다. `r2.dev` 공개 접근과 공개 사용자 도메인을 활성화하지 않으며, 자동 백업의 접근 권한도 이 버킷으로 한정한다.
- 백업 복호화에 필요한 자료는 VPS 한 곳에만 두지 않는다. 비밀번호·토큰·개인키는 채팅으로 받거나 출력하지 않고 안전한 비밀 입력 방식을 사용한다.
- 자동 백업은 한국시간 매일 00:00·12:00(UTC 15:00·03:00)에 GitHub와 R2 작업을 동시에 시작한다. 각 작업은 다른 작업을 기다리지 않고 완료 즉시 텔레그램으로 성공·실패를 보고한다. R2 자동 삭제·만료는 설정하지 않는다. 마지막 성공 백업 이후 데이터는 유실될 수 있으므로 운영 DB를 건드리지 않는 격리된 복원 검증을 유지한다.
- 별도 Cloudflare Worker `donkibisang-backup-monitor`의 Durable Object alarm이 서버 밖에서 5분마다 누락을 감시한다. 완료 보고가 30분 동안 없으면 작업별로 알리며, 늦은 성공은 복구로 알린다. 활성화 이전 일정과 수동 검증은 정기 슬롯으로 취급하지 않는다. 기존 다른 Worker의 Cron 및 요금제는 변경하지 않는다.
- GitHub용 코드 사본의 비밀번호·자격증명 DB URL만 가리고 위치·규칙을 `BACKUP_REDACTIONS.md`에 남긴다. 원본 운영 파일은 수정하지 않고 암호화 R2에 정확히 보존한다. 모호한 자격증명과 개인키 PEM은 업로드를 차단한다. GitHub 사본만 재빌드해 운영 앱을 덮어쓰지 않는다.
- 이번에 요청한 독립적인 백업 구성은 허용하되, 일반 앱 배포나 앱 시작 시 임의 백업·복원·초기화를 실행하지 않는 기존 원칙은 유지한다. 기존 회원 비밀번호와 운영 데이터를 초기화하거나 덮어쓰지 않는다.
