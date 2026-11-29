# Web Terminal (web-terminal)

A self-hosted web terminal for using your server's shell and **Claude Code** from a browser — especially on **tablets**.

> Note: the app UI is currently Korean-only.

- **Manage terminal tabs in the left sidebar** — add one instantly with "+ New shell"; each tab is an independent session. Tab names **automatically follow the shell's current directory** (`cd` renames the tab). **Ctrl+Tab / Ctrl+Shift+Tab** cycles through tabs (browsers reserve Ctrl+Tab inside a normal browser tab, so this works in the installed PWA or in fullscreen). **Ctrl+Shift+W / Ctrl+Shift+Q** (next / previous, reachable with the left hand alone) does the same in the installed app, for devices where Ctrl+Tab does not reach the app even when installed (Chrome on Android tablets)
- `cd` to any folder in the shell and run `claude` → full Claude Code TUI (permission prompts, plan mode, etc. — driven with the Esc/arrow/Tab buttons). Since it's the interactive CLI, **subscription billing still applies** (no separate API costs)
- **Touch scrolling inside TUI apps**: swipes in alternate-screen apps (Claude Code, `less`, `vim`, …) are bridged to mouse-wheel events, so scrolling back through Claude Code's previous output works on tablets too. In the plain shell, swipes scroll the terminal scrollback directly, with momentum
- Direct terminal typing by default. **If IME input (e.g. Korean) gets garbled, tap ⌨** to enable the bottom IME-safe composer (native browser IME → compositions never break)
- **The first visitor sets the admin password** (login lasts 30 days, brute-force lockout included)
- Sessions survive disconnects; the screen is restored on reconnect, and multiple devices mirror the same session
- **File/image upload → path auto-typed**: paste, drag & drop, or the 📎 button; files land in the session folder's `.uploads/` and the path is typed for you → show screenshots to Claude instantly
- **Clipboard integration**: drag-select in the terminal to auto-copy, paste with 📋 (images are routed to upload) — works over HTTPS or localhost (SSH forwarding)
- **🔲 Block-select mode for touch**: tap 🔲 and drag over any range of terminal text to select and copy it — works even inside mouse-tracking TUIs (Claude Code), where drags normally go to the app instead of selecting
- **PWA**: install to the tablet home screen for a fullscreen, address-bar-free app. The 🔆 button keeps the screen awake

## Run

The sidebar shows `cswap list` accounts and usage above **+ New shell**, refreshing
every 30 seconds. The active account is highlighted; unavailable usage is marked
as a previous reading when one exists. Install `cswap` on the server; the app
looks in `~/.local/bin` and then `PATH`, or uses `CSWAP_CMD` when set.
Click an account to activate it with `cswap switch`; this changes the server's
shared Claude account. The active badge updates after the switch succeeds.
Each usage window labels its percentage as used and shows the time until reset
on one compact line. Automatic refresh preserves keyboard focus and list scroll.
Expand the chevron next to the account name to see exact reset dates and times in
the browser's local timezone; missing reset times are marked explicitly.
Click the **cswap 계정** heading to collapse or expand the whole account section;
the browser remembers this preference after a refresh. The collapsed heading
still shows the currently active account in green, with its usage percentages
and time until reset below. Other accounts stay hidden until expanded.
Refresh failures remain visible while collapsed, so cached readings are clear.

```bash
npm start                # default port 38080
PORT=8888 npm start      # change port
```

Open `http://<server-ip>:38080` in a browser:

1. **First visit**: you're asked to set the admin password → logged in immediately
2. After that: log in with the password (kept for 30 days via cookie)
3. Add tabs with **+ New shell** in the sidebar → click to switch (multiple tabs for the same folder are fine)

> ⚠️ Set the password right after starting the server. Until it is set, whoever connects first gets to choose it.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `38080` | Web server port |
| `HOST` | `127.0.0.1` | Bind address — **localhost-only** by default. Use `0.0.0.0` to expose on the LAN |
| `TARGET_DIR` | `$HOME` | Default workspace folder seeded on first run (managed in the UI afterwards) |
| `CLAUDE_CMD` | `claude` | Command to run |
| `CLAUDE_ARGS` | (none) | Extra arguments (e.g. `--permission-mode acceptEdits`) |
| `CSWAP_CMD` | `~/.local/bin/cswap` or `cswap` on PATH | Path to the cswap executable for the sidebar account list |

### Data files (created in the app folder)

| File | Contents |
|---|---|
| `.auth.json` | Admin password hash (scrypt) — **delete it to reset the password** |
| `.sessions.json` | Login sessions — delete to log out every device |
| `.workspaces.json` | Registered workspace folders |

## Running in the background (tmux recommended)

```bash
tmux new -d -s ccw "cd ~/web-terminal && npm start"
tmux attach -t ccw   # view logs (detach: Ctrl+B, D)
```

## Access from other devices (tablets etc.)

The default bind is `127.0.0.1`, so only **this machine** can connect. To use it from another device:

### Option A — SSH port forwarding (only needs sshd on the server, nothing else exposed)

Set up local forwarding in your tablet's SSH app (ConnectBot, JuiceSSH, Termius, …):

```bash
ssh -N -L 38080:127.0.0.1:38080 user@server
```

Then open `http://localhost:38080`. Browsers treat localhost as a **secure context**, so
clipboard 📋, keep-awake 🔆, and PWA install all work without HTTPS.
If the SSH app is killed in the background the tunnel drops; once it's back, refresh and the session continues where it was.

### Option B — Tailscale (keeps the localhost bind + private-network-only exposure + HTTPS)

```bash
# inside WSL (once)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up                       # log in via the printed link
sudo tailscale serve --bg 38080         # expose 127.0.0.1:38080 to your tailnet over HTTPS
tailscale serve status                  # check the URL
```

Install the Tailscale app on the tablet, log in with the same account →
open `https://<machine>.<tailnet>.ts.net`. The server keeps its localhost bind, so nothing is exposed to the LAN/internet.

### Option C — Direct LAN exposure (every device behind your router can reach it)

```bash
tmux new -d -s ccw 'cd ~/web-terminal && HOST=0.0.0.0 npm start'
```

Without mirrored networking you may also need a Windows firewall rule / port proxy (admin PowerShell):

```powershell
New-NetFirewallRule -DisplayName "web-terminal" -Direction Inbound -Protocol TCP -LocalPort 38080 -Action Allow
```

## ⚠️ Security notes

- **Anyone who knows the password effectively has shell access to this server.** (Claude Code can run Bash)
- Never expose it directly to the public internet. Use it **only within a LAN / Tailscale / VPN**.
- Traffic is plain HTTP; on untrusted networks use Tailscale (encrypted on its own) or put HTTPS in front with Caddy etc.
- Password reset: stop the server → delete `.auth.json` → restart → run first-time setup again.

## Tips

- **Switch tabs**: click in the sidebar (☰ button on tablets). Background tab sessions keep running
- **Close a tab**: the ✕ on the item — ends that session and removes it from the list
- **Run Claude**: `cd` to the target folder in a shell and type `claude`. Drive Claude's permission prompts/menus with the `↑` `↓` `⏎` buttons, `Esc` to cancel, `⇧Tab` to switch permission modes, `^C` to interrupt
- **⌨ button**: toggle the bottom composer — for when soft-keyboard IME composition breaks (while the composer is on, tapping the terminal won't pop up the keyboard)
- **Show images to Claude**: copy a screenshot and hit 📋 (or Ctrl+V); for files use 📎 or drag & drop — saved to `.uploads/` with the path auto-typed, so just press Enter
- **Install to home screen (PWA)**: open via `http://localhost:38080` (SSH forwarding) or Tailscale HTTPS → browser menu → "Add to Home screen / Install app". Runs fullscreen once installed
- **🔆 button**: keeps the screen awake while Claude grinds through something long (HTTPS or localhost only)
- **🔲 button (copy text)**: enters block-select mode — drag across the range you want (finger or mouse) and it's copied to the clipboard automatically, then the mode turns itself off. A plain tap keeps the mode on so you can retry; tap 🔲 again to cancel
- Multi-line input (with the composer on): uncheck "Enter to send" or use Shift+Enter
- To create a claude-kind tab directly: `curl -X POST localhost:38080/api/sessions -H 'Content-Type: application/json' -d '{"dir":"~/project","kind":"claude"}'` (login cookie required) — usually running `claude` in a shell tab is simpler

## Reinstall note

If npm's script policy blocks `node-pty`'s native install scripts:

```bash
cd node_modules/node-pty && node scripts/prebuild.js; node scripts/post-install.js
```
