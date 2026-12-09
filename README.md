# tailherdr

Use the [herdr](https://herdr.dev) session running on your computer from your
phone's browser, over Tailscale.

The page shows the real herdr TUI, attached to your existing session as a second
client, and adds three things a phone needs:

- **A prompt composer.** Write with the normal phone keyboard (dictation,
  autocorrect) and send the whole prompt at once to an agent or shell pane.
- **Image attachments.** Pictures are saved on the computer and their paths are
  added to the prompt, so the agent can read them.
- **A key strip.** `esc`, `tab`, arrows, `ctrl`, `alt` and herdr's prefix key,
  which a phone keyboard cannot type. Dragging on the terminal scrolls.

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

- The chip above the composer shows where the next prompt goes. By default that
  is the pane focused in herdr; tap it to pin a specific pane instead.
- Prompts to an agent are submitted with `herdr agent prompt`, which refuses if
  the agent is waiting at an approval dialog. Answer the dialog in the terminal
  (arrows and `⏎` on the key strip) and send again.
- `ctrl` and `alt` are sticky: tap one, then a key. `keyboard` raises the phone
  keyboard for typing straight into the terminal.
- `prefix` sends `ctrl+space`. If your herdr prefix is different, change it in
  the `KEYS` table in `public/app.js`.
- If the phone and the computer look at the same herdr tab, the tab is sized
  for whichever touched it last.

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

This is a shell as your user, so the service refuses to start without its access
settings and checks every request (`lib/guard.js`):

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
  argument, never through a shell.

## Development

```sh
npm test    # request checks and config validation
```
