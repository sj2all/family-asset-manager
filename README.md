# Family Asset Manager — Supabase + GitHub Pages

## 구성
- GitHub Pages: 정적 웹 호스팅
- Supabase Auth: 관리자 이메일/비밀번호 로그인
- Supabase Postgres: `app_state` 테이블에 사용자별 앱 데이터(JSONB) 저장
- 기존 v1.7 화면과 데이터 모델을 최대한 유지

## 1) Supabase 설정
1. https://supabase.com 에서 프로젝트를 생성합니다.
2. SQL Editor에서 `supabase/schema.sql` 전체를 실행합니다.
3. Authentication → Users에서 관리자 사용자를 직접 추가합니다. 공개 회원가입은 활성화하지 않는 것을 권장합니다.
4. Project Settings → API에서 Project URL과 anon/publishable key를 복사합니다. `service_role` 키는 절대 사용하지 마세요.
5. `config.js`의 `SUPABASE_URL`, `SUPABASE_ANON_KEY` 값을 교체합니다.

## 2) 시세 함수 배포 (무료 · 한 번만)
GitHub Pages는 서버가 없고 브라우저에서 Yahoo Finance를 직접 부를 수 없어서(CORS), Supabase **Edge Function**이 대신 시세를 조회합니다. Supabase 무료 플랜 범위 안에서 동작합니다.

**방법 A — 대시보드에서 붙여넣기 (CLI 불필요)**
1. Supabase Dashboard → **Edge Functions** → **Deploy a new function** → **Via Editor**
2. 함수 이름을 `quotes` 로 입력 (이름이 다르면 앱이 찾지 못합니다)
3. 에디터 내용을 지우고 `supabase/functions/quotes/index.ts` 전체를 붙여넣은 뒤 **Deploy**
4. 함수 설정에서 **Verify JWT** 를 끄세요. 함수 코드가 로그인 여부를 직접 확인하므로 로그인한 본인만 호출할 수 있습니다. (새 JWT 서명 키를 쓰는 프로젝트에서 이 옵션이 켜져 있으면 401이 날 수 있습니다.)

**방법 B — CLI**
```
supabase functions deploy quotes --no-verify-jwt --project-ref YOUR_PROJECT_REF
```

배포 후 앱에 로그인하면 자동으로 시세를 조회합니다. 상단의 `시세 2/2 · USD/KRW …` 표시가 보이면 정상입니다. 함수가 없으면 보유자산 탭에 "시세 함수가 아직 배포되지 않았습니다"라는 안내가 나옵니다.

## 3) GitHub Pages 배포
1. GitHub에서 새 repository를 생성합니다 (예: `family-asset-manager`).
2. 이 폴더 안의 파일과 `supabase` 폴더를 저장소 루트에 업로드합니다. `index.html`은 루트에 있어야 합니다.
3. Repository → Settings → Pages → Build and deployment에서 Deploy from a branch를 선택합니다.
4. Branch `main`, folder `/ (root)`를 선택하고 Save합니다.
5. 배포 완료 후 `https://YOUR_GITHUB_ID.github.io/family-asset-manager/`로 접속합니다. 사용자명에 따라 주소가 달라집니다.

## 4) 기존 v1.7 데이터 이전
1. 기존 v1.7 앱에서 `백업 내보내기`로 JSON 파일을 다운로드합니다.
2. 새 GitHub Pages 사이트에 관리자 로그인합니다.
3. `백업 복원`에서 JSON 파일을 선택합니다.
4. 클라우드 저장 완료 표시를 확인한 뒤 로그아웃하고 다른 기기에서 로그인해 데이터가 보이는지 확인합니다.

## 데이터 저장 방식
현재 버전은 한 명의 로그인 사용자에 대해 앱 전체 데이터를 JSONB 한 행으로 저장합니다. 개인용 단독 관리자 앱에 맞춘 단순한 구조이며, 기존 화면을 바꾸지 않고 데이터 이전을 쉽게 하기 위한 선택입니다. 향후 여러 사용자가 필요해지면 정규화된 테이블 구조로 분리할 수 있습니다. 저장은 입력 후 약 0.45초 debounce 방식이며, 상단 상태 표시에서 저장 결과를 확인합니다.

## 시세 연동 동작 방식
- 로그인할 때와 10분마다(화면이 열려 있을 때) 보유 종목의 현재가·전일 종가·USD/KRW 환율을 조회합니다. `시세 새로고침` 버튼으로 즉시 조회할 수도 있습니다.
- 미국 종목은 티커(`QQQM`, `BRK.B`), 한국 종목은 6자리 코드(`005930`)로 입력하고 시장을 '한국'으로 지정하면 코스피(.KS)·코스닥(.KQ)을 자동으로 찾습니다. `005930.KS` 처럼 직접 써도 됩니다.
- 현재가 우선순위: 조회된 시세 → 종목 '수정'에서 입력한 수동 현재가 → 매입단가. 조회에 실패해도 직전에 받은 시세가 유지됩니다.
- 환율은 설정에서 `자동` 또는 `수동 고정`을 고를 수 있습니다.
- Yahoo 공개 시세라서 지연(특히 한국 종목)·일시 차단·종목 누락이 있을 수 있습니다.

## 주요 기능
- **보유자산**: 현재가, 전일대비, 매입금액, 평가금액, 평가손익, 수익률(환차손익 포함 / 현지 주가 기준 병기), 오늘 손익, 배당률, 비중, 합계행, 정렬·소유자 필터
- **수정**: 거래·기초잔고·배당·현금·계좌·스냅샷·기타자산·보유종목(수량·평단·배당설정·수동가)·투자분류/계좌종류 이름 변경
- **실현손익**: 매도 거래별 실현손익(평균단가법, 수수료 반영)과 누적·올해 합계
- **기타자산·부채**: 부동산·예적금·대출 등을 등록하면 대시보드 **순자산**에 반영, 목표 순자산 진행률 표시
- **목표 비중 리밸런싱**: 투자 분류별 목표 비중 대비 현재 비중, 맞추기 위한 매수/매도 금액
- **보유현황 CSV**, 한국식(상승 빨강/하락 파랑) 색상 옵션

## 중요 제한사항
- 수익률·평가손익의 원화 금액은 **현재 환율**로 매입금액과 평가금액을 모두 환산합니다. 매수 당시 환율은 저장하지 않으므로 실제 환차손익과는 다를 수 있습니다.
- 실현손익도 현재 환율로 환산한 참고치이며, 세금(양도소득세·배당세) 계산은 하지 않습니다.
- 로그인 기능은 Supabase Auth를 사용합니다. Supabase Dashboard에서 생성한 관리자 계정만 사용하세요.
- 공개용 anon/publishable key만 `config.js`에 넣습니다. `service_role` 키, DB 비밀번호는 절대 브라우저 코드나 GitHub에 올리지 마세요.
- JSON 백업을 정기적으로 내려받아 별도 보관하세요.

## 파일
- `index.html`: 앱 UI 및 클라이언트 코드
- `config.js`: Supabase 공개 연결 설정
- `supabase/schema.sql`: 테이블, RLS 정책 및 권한 (기존과 동일, 다시 실행할 필요 없음)
- `supabase/functions/quotes/index.ts`: 시세·환율 조회 Edge Function (2단계에서 배포)
