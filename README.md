# tailherdr

Use the [herdr](https://herdr.dev) session running on your computer from your
phone's browser, over Tailscale.

The page shows the real herdr TUI, attached to your existing session as a second
client, and adds four things a phone needs:

- **A prompt composer.** Write with the normal phone keyboard (dictation,
  autocorrect) and send the whole prompt at once to an agent or shell pane.
- **Image attachments.** Pictures are saved on the computer and their paths are
  added to the prompt, so the agent can read them. The picture button shows how
  many are attached; tap it to review or remove them.
- **A key strip.** `esc`, `tab`, arrows, `ctrl`, `alt` and herdr's prefix key,
  which a phone keyboard cannot type. Dragging on the terminal scrolls.
- **Copy, paste and links.** Hold a finger on the terminal to freeze the screen
  as ordinary text you can select and copy; `paste` types the phone's clipboard
  into the terminal; tapping a web address offers to open it.

<p>
  <img src="docs/terminal.png" width="300" alt="The herdr terminal on a phone, with the key strip and the composer below it">
  <img src="docs/composer.png" width="300" alt="Writing a prompt with two pictures attached; the tray shows them above the composer">
</p>

It is a personal tool, developed against iOS Safari and Chromium. Other browsers
are untested.

## How it works

```
phone browser ──HTTPS──> tailscale serve ──> 127.0.0.1:7433   server.js
                                              ├─ /            page (xterm.js)
                                              ├─ /pty         WebSocket <-> PTY running `herdr`
                                              ├─ /api/state   panes and agents, from `herdr api snapshot`
                                              ├─ /api/send    `herdr agent prompt` / `herdr pane send-text`
                                              └─ /api/upload  saves an image, returns its path
```

The service keeps no state. Each open page gets its own `herdr` client, which is
closed when the page goes away; the herdr server and your agents are untouched.

## Install

Needs Node 20+, `jq`, herdr, and Tailscale with HTTPS certificates enabled for
the tailnet. Your user must be the Tailscale operator
(`sudo tailscale set --operator=$USER`).

```sh
npm install
scripts/install.sh --device my-phone
```

`--device` is the phone's name in `tailscale status`; leave it out to allow any
device signed in with your Tailscale login. The script writes
`~/.config/tailherdr/env`, installs a systemd user service, and runs
`tailscale serve`. It prints the URL to open. On iOS, "Add to Home Screen" gives
a full-screen app.

`scripts/uninstall.sh` reverses it.

## Using it

- Each screen has its own view in herdr, and typing on a screen goes to the pane
  that screen shows. The composer can't see the phone's view, so it sends to the
  pane herdr last switched to, and the placeholder names it ("Message
  myproject · claude"). Pick a different one with herdr's own switcher.
- If you switch pane on the computer, the page reconnects and follows, so
  prompts never go somewhere you can't see. Typing on the computer without
  switching does not move the phone.
- While you write, the key strip hides and the terminal keeps its size, with the
  keyboard covering its top rows. Tap or drag the terminal to put the keyboard
  away and read; the draft stays in the composer. Sending does the same.
- Prompts to an agent are submitted with `herdr agent prompt`, which refuses if
  the agent is waiting at an approval dialog. Answer the dialog in the terminal
  (arrows and `⏎` on the key strip) and send again.
- `ctrl` and `alt` are sticky: tap one, then a key. `keyboard` raises the phone
  keyboard for typing straight into the terminal.
- The live terminal cannot be selected: it is redrawn many times a second, which
  would drop a selection, and herdr takes taps as clicks and drags as scrolling.
  Holding a finger still on it (or `copy` on the key strip) freezes the screen
  as ordinary page text, with the word under the finger selected. Adjust the
  selection the way the phone normally does, then tap "Copy". Output keeps
  arriving underneath; "Done" or a tap elsewhere returns to it.
- A selection over several rows is copied with wrapped rows put back together:
  a row break counts as a wrap when the next row's first word would not have
  fitted on the row above. Real line breaks (lists, code, blank lines) are
  kept. It is worked out from what is on screen, so it can guess wrong.
- "All text" in that mode opens the focused pane's last 1000 lines as plain
  text, with "Copy all". Lines that only wrapped because the phone is narrow
  come back in one piece there, so use it for anything longer than a screen row.
- Tapping a web address shows it in full with "Open" and "Copy link"; nothing
  opens on the first tap. An address that runs to the right edge is taken to
  continue on the next row, which is a guess: check the address shown. With a
  mouse, plain clicks go to herdr and ctrl- or cmd-click offers the link.
- `paste` types the clipboard into the terminal as a single paste, so a shell
  does not run it line by line. iOS asks to confirm with its own "Paste" bubble.
- `prefix` sends herdr's prefix key, the one pressed before a herdr command
  (`prefix` then `c` opens a tab). It is set to `ctrl+space`; if yours is
  different, change it in the `KEYS` table in `public/app.js`.
- herdr sizes a tab for the screen that last typed in it. Touching the page
  takes the size back for the phone; typing on the computer takes it back there.
  When the page follows a switch made on the computer it also takes that tab's
  size, until you type on the computer again.

## Good to know

- herdr must already be running. The service only attaches; it never starts
  herdr, because a herdr server started by the service would stop with it.
- It is a systemd user service, so it runs only while you are logged in on the
  computer.
- If the phone gets "Forbidden", look at
  `journalctl --user -u tailherdr -n 20`. A `denied (ip)` line means the device
  allowlist doesn't match the phone: empty `TAILHERDR_ALLOWED_IPS` in
  `~/.config/tailherdr/env` and re-run `scripts/install.sh`.
- Opened from the iOS Home Screen, a strip at the bottom of the screen stays
  empty. iOS gives installed web apps a view shorter than the screen (a WebKit
  bug) and the page cannot draw there. In Safari the page uses the full height.

## Settings

`~/.config/tailherdr/env`, applied by re-running `scripts/install.sh`.

| Variable | Meaning |
| --- | --- |
| `TAILHERDR_HOST` | Tailnet hostname the page is served on (`name.tailnet.ts.net`, plus `:port` if not 443). |
| `TAILHERDR_ALLOWED_LOGINS` | Tailscale logins allowed in, comma-separated. |
| `TAILHERDR_ALLOWED_IPS` | Tailscale addresses of the allowed devices. Empty allows every device of an allowed login. |
| `TAILHERDR_PATH_SECRET` | Random path prefix shared with `tailscale serve`. |
| `TAILHERDR_LISTEN` | `127.0.0.1:port`, or a unix socket path. |
| `TAILHERDR_SESSION` | herdr session name, if not the default one. |
| `TAILHERDR_UPLOAD_DIR` | Where images go (default `~/.cache/tailherdr/uploads`). |
| `TAILHERDR_UPLOAD_TTL_DAYS` | Images older than this are deleted (default 7). |
| `TAILHERDR_MAX_UPLOAD_MB` | Largest accepted image (default 25). |

## Security

Whoever passes these checks gets a shell as you. The code has had no independent
security review; read `lib/guard.js` before trusting it with your machine.

The service refuses to start without its access settings and checks every
request:

| Check | Stops |
| --- | --- |
| Loopback only, never Funnel | Anything outside the tailnet. Funnel traffic carries no login header and is refused. |
| `Tailscale-User-Login` allowlist | Other people on the tailnet, and tagged devices. |
| Device address allowlist | Your own other machines, if one is compromised. |
| Exact `Host` | DNS rebinding. |
| Exact `Origin` on the WebSocket and API | Other websites open in the phone's browser driving the terminal. |
| Secret path prefix | Local processes connecting straight to the loopback port with forged headers. |

Limits worth knowing:

- Anyone holding the unlocked phone has your shell.
- The path secret is readable by anything that can run `tailscale serve status`
  or read the env file as you. To take the loopback port away entirely, set
  `TAILHERDR_LISTEN` to a socket path and point Tailscale at it with
  `sudo tailscale serve --bg unix:/path/to.sock` (needs root).
- Prompt text is stripped of control characters and passed to herdr as a single
  argument, never through a shell. Pasted clipboard text is stripped the same
  way.

## Development

```sh
npm test    # request checks and config validation
```

## License

MIT
