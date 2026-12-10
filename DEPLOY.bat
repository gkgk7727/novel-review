@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   소설 검수실 - Cloudflare에 올리기
echo ============================================
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js 가 설치되어 있지 않습니다.
  echo     잠시 후 열리는 사이트에서 왼쪽 초록색 LTS 버튼을 눌러 설치한 뒤,
  echo     이 창을 닫고 DEPLOY.bat 을 다시 더블클릭하세요.
  start https://nodejs.org/ko
  pause
  exit /b
)
echo [1/3] 필요한 부품을 내려받는 중입니다... (처음엔 1~3분)
call npm install --no-audit --no-fund
if errorlevel 1 (
  echo [!] 부품 설치에 실패했습니다. 이 검은 창을 캡처해서 클로드에게 보내 주세요.
  pause
  exit /b
)
echo.
echo [2/3] Cloudflare 로그인 확인 중...
call npx wrangler whoami 2>&1 | find "not authenticated" >nul
if not errorlevel 1 (
  echo     브라우저가 열리면 Cloudflare에 로그인하고 [Allow] 버튼을 누르세요.
  call npx wrangler login
)
echo.
set "CODE="
set /p CODE=입장 코드(두 분이 함께 쓸 비밀번호)를 입력하고 Enter: 
if "%CODE%"=="" (
  echo [!] 입장 코드가 비어 있습니다. 다시 실행해서 입력해 주세요.
  pause
  exit /b
)
echo.
echo [3/3] Cloudflare에 올리는 중...
call npx wrangler deploy --var ACCESS_CODE:%CODE%
echo.
echo ============================================
echo  위쪽에 https://novel-review....workers.dev 주소가 보이면 성공입니다.
echo  그 주소를 복사해서 함께 쓸 분께 입장 코드와 같이 알려 주세요.
echo ============================================
pause
