# 증권플러스 비상장 주식관리 시스템

## Overview
A securities platform for Korean unlisted stocks (비상장주식), branded as 증권플러스 비상장, matching the design and structure of ustockplus.com. Features stock rankings, IPO calendar, news, expert reports, theme-based stocks, discussion forums, and tips sections. Members can register, login, and view their stock transaction history. Administrators can manage members and process stock in/out (입고/출고) transactions.

## Architecture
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

대체출고 신청 기능과 관련 API는 종료했다. 과거 신청 및 거래 기록은 삭제하지 않고 보관하며, 일반 입출고·회원 간 주식 이전·출금신청은 별도 기능으로 유지한다.

## Running
`npm run dev` starts both frontend (Vite) and backend (Express) on port 5000.

## Hostinger VPS 운영 반영 원칙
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
- 운영 모드 자동 seed/복원/세션 테이블 생성과 DB 초기화·백업·데모 API를 차단한다. 실행에 필요한 운영 DB와 세션 설정이 없으면 명시적으로 실패한다.
- 새 서버 앱은 신규 빈 DB로 실행하며 자동 시작을 설정한다. 원본 회원·거래·업로드가 복구된 상태라고 보고하지 않는다. 기본 관리자·샘플 데이터는 입력하지 않는다.
- 승인된 새 도메인은 `unlistedpro.net`이다. Cloudflare를 통해 새 VPS로 도달함을 확인했고, HTTPS를 실제 앱에 연결한다. 기존 도메인과 IP 직접 요청은 새 서버에서 차단한다.
- 최초 관리자 자격정보는 별도 보안 입력으로 설정한다. 운영 평문 비밀번호 조회·저장과 응답/로그의 비밀번호 노출은 금지한다.
- 이후 원본 복원 시 새 서버의 신규 회원·거래를 보존하는 병합 기준부터 정하며, 임의 덮어쓰기·초기화를 하지 않는다.
- 자세한 실행 조건과 준비 파일은 `deploy/new-vps/README.md`에 있다. DB SQL, Git 이력, uploads, 환경파일, 자격정보는 코드 전송 대상이 아니다.
