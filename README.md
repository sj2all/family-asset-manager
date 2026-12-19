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

## 2) GitHub Pages 배포
1. GitHub에서 새 repository를 생성합니다 (예: `family-asset-manager`).
2. 이 폴더 안의 파일과 `supabase` 폴더를 저장소 루트에 업로드합니다. `index.html`은 루트에 있어야 합니다.
3. Repository → Settings → Pages → Build and deployment에서 Deploy from a branch를 선택합니다.
4. Branch `main`, folder `/ (root)`를 선택하고 Save합니다.
5. 배포 완료 후 `https://YOUR_GITHUB_ID.github.io/family-asset-manager/`로 접속합니다. 사용자명에 따라 주소가 달라집니다.

## 3) 기존 v1.7 데이터 이전
1. 기존 v1.7 앱에서 `백업 내보내기`로 JSON 파일을 다운로드합니다.
2. 새 GitHub Pages 사이트에 관리자 로그인합니다.
3. `백업 복원`에서 JSON 파일을 선택합니다.
4. 클라우드 저장 완료 표시를 확인한 뒤 로그아웃하고 다른 기기에서 로그인해 데이터가 보이는지 확인합니다.

## 데이터 저장 방식
현재 버전은 한 명의 로그인 사용자에 대해 앱 전체 데이터를 JSONB 한 행으로 저장합니다. 개인용 단독 관리자 앱에 맞춘 단순한 구조이며, 기존 화면을 바꾸지 않고 데이터 이전을 쉽게 하기 위한 선택입니다. 향후 여러 사용자가 필요해지면 정규화된 테이블 구조로 분리할 수 있습니다. 저장은 입력 후 약 0.45초 debounce 방식이며, 상단 상태 표시에서 저장 결과를 확인합니다.

## 중요 제한사항
- GitHub Pages는 Python 서버를 실행하지 않습니다. 기존 `/api/fx`, `/api/quote` 서버 호출은 비활성화되어 현재 자동 시세/환율 조회는 동작하지 않습니다. 앱의 수동 환율 및 기존/수동 시세 데이터는 사용할 수 있습니다. 시세 자동화를 원하면 별도의 Supabase Edge Function 또는 외부 API 서비스를 다음 단계에서 연결해야 합니다.
- 로그인 기능은 Supabase Auth를 사용합니다. Supabase Dashboard에서 생성한 관리자 계정만 사용하세요.
- 공개용 anon/publishable key만 `config.js`에 넣습니다. `service_role` 키, DB 비밀번호는 절대 브라우저 코드나 GitHub에 올리지 마세요.
- JSON 백업을 정기적으로 내려받아 별도 보관하세요.

## 파일
- `index.html`: 앱 UI 및 클라이언트 코드
- `config.js`: Supabase 공개 연결 설정
- `supabase/schema.sql`: 테이블, RLS 정책 및 권한
