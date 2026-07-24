# 웹 터미널 (web-terminal)

브라우저(특히 **태블릿**)에서 서버의 쉘과 Claude Code를 사용하는 자체 호스팅 웹 터미널.

- **왼쪽 사이드바에서 터미널 탭 관리** — "＋ 새 쉘"로 즉시 추가, 탭마다 독립 세션. 탭 이름은 쉘의 **현재 폴더를 자동 반영** (`cd` 하면 이름도 바뀜)
- 쉘에서 원하는 폴더로 이동해 `claude` 실행 → Claude Code TUI 전체 기능 사용 (권한 프롬프트, plan 모드 등 — Esc/화살표/Tab 버튼으로 조작). 대화형 CLI라 **구독 과금 유지**
- 기본은 터미널에 직접 입력. **한글이 깨지는 환경이라면 ⌨ 버튼**으로 하단 IME-safe 입력창을 켤 수 있음 (브라우저 네이티브 IME → 조합이 깨지지 않음)
- **최초 접속자가 관리자 비밀번호를 설정**하는 로그인 (30일 유지, 시도 제한 포함)
- 접속이 끊겨도 세션 유지 + 재접속 시 화면 복원, 여러 기기 동시 접속 시 같은 세션 미러링
- **이미지/파일 업로드 → 경로 자동 입력**: 스크린샷을 붙여넣기·드래그·📎 버튼으로 올리면 세션 폴더 `.uploads/`에 저장되고 경로가 입력됨 → Claude에게 이미지를 바로 보여줄 수 있음
- **클립보드 연동**: 터미널에서 드래그 선택하면 자동 복사, 📋 버튼으로 붙여넣기 (이미지면 업로드로 처리) — HTTPS 또는 localhost(SSH 포워딩) 접속에서 동작
- **PWA**: 태블릿 홈 화면에 설치하면 주소창 없는 전체화면 앱으로 실행. 🔆 버튼으로 화면 꺼짐 방지

## 실행

```bash
npm start                # 기본 38080 포트
PORT=8888 npm start      # 포트 변경
```

브라우저에서 `http://<서버IP>:38080` 접속:

1. **최초 접속**: 관리자 비밀번호 설정 화면이 나옴 → 설정 즉시 로그인됨
2. 이후: 비밀번호로 로그인 (쿠키로 30일 유지)
3. 사이드바 **＋ 새 쉘**로 탭 추가 → 클릭으로 전환 (같은 폴더 여러 탭 가능)

> ⚠️ 서버를 띄운 직후 바로 접속해서 비밀번호를 설정하세요. 설정 전에는 누구든 먼저 접속한 사람이 설정하게 됩니다.

### 환경변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `PORT` | `38080` | 웹 서버 포트 |
| `HOST` | `127.0.0.1` | 바인딩 주소 — 기본은 **localhost 전용**. LAN에 직접 노출하려면 `0.0.0.0` |
| `TARGET_DIR` | `$HOME` | 첫 실행 시 시드되는 기본 작업 폴더 (이후엔 UI에서 관리) |
| `CLAUDE_CMD` | `claude` | 실행할 명령 |
| `CLAUDE_ARGS` | (없음) | 추가 인자 (예: `--permission-mode acceptEdits`) |

### 데이터 파일 (앱 폴더에 생성됨)

| 파일 | 내용 |
|---|---|
| `.auth.json` | 관리자 비밀번호 해시 (scrypt) — **삭제하면 비밀번호 재설정 가능** |
| `.sessions.json` | 로그인 세션 목록 — 삭제하면 모든 기기 로그아웃 |
| `.workspaces.json` | 등록된 작업 폴더 목록 |

## 백그라운드 실행 (tmux 추천)

```bash
tmux new -d -s ccw "cd ~/web-terminal && npm start"
tmux attach -t ccw   # 로그 보기 (빠져나오기: Ctrl+B, D)
```

## 다른 기기에서 접속 (태블릿 등)

기본 바인딩이 `127.0.0.1`이므로 **이 PC에서만** 접속됩니다. 다른 기기에서 쓰려면:

### 방법 A — SSH 포트포워딩 (서버에 sshd만 있으면 됨, 추가 노출 없음)

태블릿의 SSH 앱(ConnectBot, JuiceSSH, Termius 등)에서 로컬 포워딩을 걸고:

```bash
ssh -N -L 38080:127.0.0.1:38080 사용자@서버
```

브라우저에서 `http://localhost:38080` 접속. 브라우저가 localhost를 **secure context로 취급**하므로
클립보드 📋 / 화면 꺼짐 방지 🔆 / PWA 설치가 HTTPS 없이도 전부 동작합니다.
SSH 앱이 백그라운드에서 종료되면 터널이 끊기니, 터널 복구 후 새로고침하면 세션이 그대로 이어집니다.

### 방법 B — Tailscale (localhost 바인딩 유지 + 사설망에만 노출 + HTTPS)

```bash
# WSL 안에서 (1회)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up                       # 출력되는 링크로 로그인
sudo tailscale serve --bg 38080         # 127.0.0.1:38080 을 tailnet에 HTTPS로 공개
tailscale serve status                  # 접속 주소 확인
```

태블릿에도 Tailscale 앱을 설치하고 같은 계정으로 로그인 →
`https://<기기명>.<테일넷>.ts.net` 으로 접속. 서버는 localhost 바인딩 그대로라 LAN/인터넷에는 열리지 않습니다.

### 방법 C — LAN에 직접 노출 (같은 공유기 기기 전부 접근 가능)

```bash
tmux new -d -s ccw 'cd ~/web-terminal && HOST=0.0.0.0 npm start'
```

미러 네트워킹이 아니면 Windows 쪽 방화벽 허용/포트프록시가 추가로 필요할 수 있습니다 (관리자 PowerShell):

```powershell
New-NetFirewallRule -DisplayName "web-terminal" -Direction Inbound -Protocol TCP -LocalPort 38080 -Action Allow
```

## ⚠️ 보안 주의

- **비밀번호를 아는 사람은 사실상 이 서버의 쉘 권한을 갖습니다.** (Claude Code가 Bash를 실행할 수 있으므로)
- 절대 공용 인터넷에 직접 노출하지 마세요. **LAN / Tailscale / VPN 안에서만** 사용하세요.
- HTTP 평문 통신이므로 신뢰할 수 없는 네트워크에서는 Tailscale(자체 암호화) 또는 Caddy 등으로 HTTPS를 씌우세요.
- 비밀번호 재설정: 서버 중지 → `.auth.json` 삭제 → 재시작 → 다시 최초 설정.

## 사용 팁

- **탭 전환**: 사이드바에서 클릭 (태블릿은 ☰ 버튼). 각 탭의 세션은 백그라운드에서 계속 살아있음
- **탭 닫기**: 항목의 ✕ — 해당 세션이 종료되고 목록에서 빠짐
- **Claude 실행**: 쉘에서 원하는 폴더로 `cd` 후 `claude` 입력. Claude용 권한 프롬프트/메뉴는 `↑` `↓` `⏎` 버튼으로 선택, `Esc` 취소, `⇧Tab` 권한 모드 전환, `^C` 중단
- **⌨ 버튼**: 하단 입력창 켜기/끄기 — 소프트 키보드에서 한글 조합이 깨질 때 사용 (입력창이 켜져 있으면 터미널을 탭해도 키보드가 안 뜸)
- **이미지를 Claude에게 보여주기**: 스크린샷을 복사한 뒤 📋(또는 Ctrl+V), 파일은 📎 버튼이나 드래그&드롭 — `.uploads/`에 저장되고 경로가 자동 입력되므로 그대로 Enter
- **홈 화면 설치(PWA)**: `http://localhost:38080`(SSH 포워딩) 또는 Tailscale HTTPS로 접속 → 브라우저 메뉴에서 "홈 화면에 추가/앱 설치". 설치하면 전체화면으로 실행됨
- **🔆 버튼**: 화면 꺼짐 방지 — Claude가 긴 작업을 하는 동안 태블릿 화면이 안 꺼지게 (HTTPS 또는 localhost 접속에서만 지원)
- 여러 줄 입력(입력창 사용 시): "Enter 전송" 체크 해제 또는 Shift+Enter
- Claude 전용 탭을 만들고 싶으면: `curl -X POST localhost:38080/api/sessions -H 'Content-Type: application/json' -d '{"dir":"~/프로젝트","kind":"claude"}'` (로그인 쿠키 필요) — 보통은 쉘에서 `claude` 실행이 더 간단

## 재설치 시 참고

`node-pty` 네이티브 모듈의 설치 스크립트가 npm 정책에 막히면:

```bash
cd node_modules/node-pty && node scripts/prebuild.js; node scripts/post-install.js
```
