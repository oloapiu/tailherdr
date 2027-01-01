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
- **A key strip.** `esc`, `⇧tab`, up, down and `⏎`, which a phone keyboard
  cannot type. `⋯` opens the rest: `tab`, left, right, `^C`, `clear`, `ctrl`,
  `alt`, and copy, paste, keyboard, text size and herdr's prefix key. Dragging
  on the terminal scrolls. `rename` gives the workspace in front a new name,
  which is the one the composer shows and a voice call uses.
- **A line of light for the agent's state.** The line above the keys takes the
  colour of the focused agent: amber and moving while it works, pulsing red
  when it waits for you, green once it has finished, until you move to another
  agent or give it something new.
- **Copy, paste and links.** Hold a finger on the terminal to freeze the screen
  as ordinary text you can select and copy; `paste` types the phone's clipboard
  into the terminal; tapping a web address offers to open it.

<p>
  <img src="docs/terminal.png" width="300" alt="The herdr terminal on a phone, with the key strip and the composer below it">
  <img src="docs/composer.png" width="300" alt="Writing a prompt with two pictures attached; the tray shows them above the composer">
</p>

There is also an optional [voice mode](#voice-optional): a call with a small
voice service that tells you what your agents did, passes on what you dictate
and speaks up when one of them finishes or needs you. It runs on models you
host yourself.

It is a personal tool, developed against iOS Safari and Chromium. Other browsers
are untested.

## How it works

```
phone browser ──HTTPS──> tailscale serve ──> 127.0.0.1:7433   server.js
                                              ├─ /            page (xterm.js)
                                              ├─ /pty         WebSocket <-> PTY running `herdr`
                                              ├─ /api/state   panes and agents, from `herdr api snapshot`
                                              ├─ /api/send    `herdr agent prompt` / `herdr pane send-text`
                                              ├─ /api/upload  saves an image, returns its path
                                              ├─ /api/focus   `herdr agent focus`, used during a voice call
                                              └─ /api/voice/  call setup, passed on to the voice service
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
  pane herdr last switched to, and the hint in the empty composer names it
  ("myproject · claude") until you tap the field. Pick a different one with herdr's own switcher.
- If you switch pane on the computer, the page reconnects and follows, so
  prompts never go somewhere you can't see. Typing on the computer without
  switching does not move the phone.
- While you write, the key strip hides and the terminal keeps its size, with the
  keyboard covering its top rows. Tap or drag the terminal to put the keyboard
  away and read; the draft stays in the composer. Sending does the same. With
  voice set up, the field also takes the call button's place while you write,
  and gives it back afterwards.
- Prompts to an agent are submitted with `herdr agent prompt`, which refuses if
  the agent is waiting at an approval dialog. Answer the dialog in the terminal
  (arrows and `⏎` on the key strip) and send again.
- `ctrl` and `alt` (behind `⋯`) are sticky: tap one, then a key. `keyboard`
  raises the phone keyboard for typing straight into the terminal.
- The live terminal cannot be selected: it is redrawn many times a second, which
  would drop a selection, and herdr takes taps as clicks and drags as scrolling.
  Holding a finger still on it (or `copy` behind `⋯`) freezes the screen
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
- `clear` empties what is typed in the terminal, such as the message Claude
  Code puts back in its input box after Escape or a rewind. It sends `ctrl+u`
  many times over, which deletes a draft line by line.
- `herdr` sends herdr's prefix key, the one pressed before a herdr command
  (`herdr` then `c` opens a tab). It is set to `ctrl+space`; if yours is
  different, change it in the `MORE_KEYS` table in `public/app.js`.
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

## Voice (optional)

A microphone button next to Send starts a call. The call is a direct line to
one agent at a time: the one on your screen when the call starts. A voice
service running beside herdr passes on what you say and tells you what the
agent did:

- **The greeting** lists your agents with a number each: "One, notes, idle.
  Two, webshop, working." You can say the number in place of the name.
- **"What did it do?"** It reads the agent's latest output and tells you in a
  sentence or two. Ask for more detail and you get more.
- **"Add a test for that."** Anything meant for the agent becomes a message,
  tidied of fillers and mishearings. It is read back, and sent when you say
  yes. "No" drops it. "Slash compact" sends `/compact`.
- **"Switch to two"**, "the blocked one", or picking another agent on the
  screen moves the line to that agent.
- **An agent asks you something.** You answer in your own words and it passes
  the answer on. If the agent waits at an approval prompt, "yes" allows it,
  "no" declines it, and "no, do this instead" declines it and sends the rest as
  the next message.
- **An agent finishes or needs you.** It says so without being asked.

<p>
  <img src="docs/call.png" width="300" alt="A voice call: the terminal shows the agent, a card shows the dictated message, and the call bar below it has Drop and Send buttons">
</p>

During a call the composer makes room for a call bar. Its first row shows
whether the service is listening, thinking or speaking and which agent the call
is on, next to the Auto-send switch, mute and end. Below that is what it last
said. A message that waits for your yes is shown in full on a card over the
bottom of the terminal (a long one scrolls), and the bar gets Drop and Send; an approval prompt gets
Decline and Allow. They do the same as saying yes or no. The terminal switches
to the agent the call is about. herdr has one focus for all its screens, so it
switches on the computer too.

### An open line

Give the service a name and a call can stay open for hours, for when your
hands and eyes are busy and the phone sits on a charger:

- **It goes on hold** after 15 seconds of silence, or when you say "that's
  all". On hold it listens only for its name. Everything else it hears is
  dropped where the speech is recognized: it reaches no model, no caption and
  no log.
- **"Hey Spark"** wakes it (with `TAILHERDR_VOICE_NAME=Spark`), and so does a
  tap on the call bar. Awake, you just talk, without the name. A new call
  starts awake.
- **It wakes itself** to tell you that an agent finished or needs you, and you
  can answer right away.
- **You hear which state it is in.** A rising tone means it listens, a falling
  tone means it went on hold, three low tones mean the line was lost. The call
  bar says the same.
- **A message that waits for your yes** keeps waiting through a hold: "Hey
  Spark, send it" still works a minute later.
- **A lost line comes back by itself.** The page reconnects, for several
  minutes, when the network or the service drops.

Without a name the call listens all the time, as before.

### A small memory

With `TAILHERDR_VOICE_MEMORY=on` the voice keeps a short file of notes,
`~/.config/tailherdr/voice-memory.md`, and is given all of it when a call
starts.

- **It saves a note only when you ask**, in whatever words: "remember that I
  call webshop the store", "from now on keep it to one sentence", "when I say
  pie test I mean pytest". It says back what it saved, written about "the
  user" so that it is clear later whom a note is about: "Remembered: The user
  calls the webshop agent the store."
- **"Forget the note about the store"** removes one, and "what do you
  remember" lists them.
- **The file is yours.** One note per line, each starting with `- `; edit it by
  hand whenever you like. It holds at most 30 notes of 200 characters.
- **Notes change how it speaks and what words mean to it.** They do not change
  what the service does by itself: when it goes on hold, what it announces, the
  read-back, the approvals.

### What it needs

The speech and the thinking are done by models you run yourself, anywhere the
computer with herdr can reach:

| Part | Needs | Tried with |
| --- | --- | --- |
| Chat model | An OpenAI-compatible endpoint with tool calling | Muse Glimmer 1.5 30B on vLLM, with `reasoning_effort` set to `low` |
| Speech recognition and synthesis | Servers that speak NVIDIA's Riva gRPC protocol | The NeMo speech container (`nvcr.io/nvidia/nemo-speech.cpp`) with the streaming English recognizer and Magpie TTS |
| Voice service | [uv](https://docs.astral.sh/uv/) and Python 3.12 or 3.13, on the computer where herdr runs | |

All of this was tried on one setup only: the models on an NVIDIA DGX Spark, a
Linux computer and an iPhone. The two speech servers are the `nemo-speech-asr`
and `nemo-speech-tts` services of NVIDIA's
[nemotron-voice-agent](https://github.com/NVIDIA-AI-Blueprints/nemotron-voice-agent)
blueprint; its `scripts/download-nemo-speech-models.sh` fetches their models.

The chat model decides what you mean and which tool to use, so it has to be
good at that. A fast model with reasoning switched off skipped lookups and once
said it had sent a message when it had not. `voice/evals/tool_choice.py` asks a
model about 50 typical things and counts how often it picks the right tool; run it
against a model before you rely on it.

### Set it up

With tailherdr itself already installed:

```sh
scripts/install-voice.sh
```

The first run writes `~/.config/tailherdr/voice.env` and stops. Fill in the
chat model and the speech servers there and run it again. It then installs a
second systemd user service, `tailherdr-voice`, adds `TAILHERDR_VOICE_URL` to
tailherdr's own settings and restarts tailherdr. Reload the page and the
microphone button is there.

To turn voice off again, remove the `TAILHERDR_VOICE_URL` line from
`~/.config/tailherdr/env`, re-run `scripts/install.sh`, and run
`systemctl --user disable --now tailherdr-voice`.

| Variable in `voice.env` | Meaning |
| --- | --- |
| `TAILHERDR_VOICE_LLM_BASE_URL` | The chat endpoint, ending in `/v1`. |
| `TAILHERDR_VOICE_LLM_MODEL` | The model's name there. Required. |
| `TAILHERDR_VOICE_LLM_API_KEY` | Its key, if it wants one. |
| `TAILHERDR_VOICE_LLM_EXTRA` | Extra fields for every chat request, as JSON in single quotes, such as `'{"reasoning_effort":"low"}'`. |
| `TAILHERDR_VOICE_ASR_SERVER`, `TAILHERDR_VOICE_TTS_SERVER` | The speech servers, as `host:port`. They are reached without encryption, so keep them on the same machine or the tailnet. |
| `TAILHERDR_VOICE_ASR_MODEL`, `TAILHERDR_VOICE_TTS_MODEL` | Model names on those servers, if not the ones above. |
| `TAILHERDR_VOICE_TTS_VOICE` | The voice. Magpie has Aria, Jason, John, Leo and Sofia. |
| `TAILHERDR_VOICE_ANNOUNCE` | `0` stops it from speaking up when an agent finishes or needs you. |
| `TAILHERDR_VOICE_NAME` | A name, such as `Spark`, makes the call an open line (see above). Pick one the recognizer hears well. Empty, the call listens all the time. |
| `TAILHERDR_VOICE_HOLD_AFTER` | Seconds of silence before it goes on hold (default 15). |
| `TAILHERDR_VOICE_NAME_ALSO` | Other spellings to accept for the name, comma-separated, if the recognizer keeps writing it another way. |
| `TAILHERDR_VOICE_LOG_UNHEARD` | `1` writes what it heard on hold to the service's log at debug level, to find such spellings. Leave it off otherwise. |
| `TAILHERDR_VOICE_MEMORY` | `on` gives it a memory file (see above), or give a path of your own. Off by default. |
| `TAILHERDR_VOICE_AGENT_NOTE` | The note put in front of every message it sends (see below). Empty sends none. |
| `TAILHERDR_VOICE_READ_LINES` | How many rows the terminal gets for the moment an agent is read, which is how much of its output the voice sees (default 300, at most 1000). |
| `TAILHERDR_VOICE_SESSION`, `TAILHERDR_VOICE_HERDR` | herdr session and program, if not the ones tailherdr uses. |

### Good to know about calls

- For a call with the phone in a pocket, the lock button in the call bar
  covers the screen with frosted glass and takes every touch until you slide
  its knob to the end. The call goes on, and its state and caption stay in view. A page cannot stop the phone's own gestures,
  such as the swipe that leaves the app, which ends the call.
- A coding agent cannot tell that you are listening instead of reading. Every
  message sent by voice therefore starts with a short note: voice mode, reply
  clearly and concisely, in sentences that can be read aloud. Slash commands
  go out without it, and so do messages typed in the composer. Agents that
  rarely stop at approval prompts (Claude Code's auto mode, for example) suit
  a call best: their questions come as plain text, which you just answer.
- A new instruction is read back before it is sent. A reply to something an
  agent just asked is sent at once. With **Auto-send** switched on in the call
  bar, a new instruction shows on the page and goes out by itself after two
  seconds, and you hear what was sent. Speak again in that time and it waits
  for you, like any other draft; Drop stops it.
- A call cannot interrupt an agent that is working. Press Escape on the key
  strip.
- The buttons on the call bar cover yes and no. For another option of a prompt,
  such as "don't ask again", say "option two" or press it on the key strip.
- The phone has to stay unlocked with the page in front. The page keeps the
  screen on during a call; locking the phone or switching apps stops the
  microphone.
- The wake phrase is matched as text in what the recognizer wrote, so it wakes
  only when "hey" and the name come out right, or the name is one of the first
  two words. While it is awake, anything said in the room counts as yours; the
  read-back before sending is what catches that.
- A computer that goes to sleep takes the agents and the call with it. With
  `TAILHERDR_KEEP_AWAKE=1` in tailherdr's settings, sleep is held off while a
  call is open or an agent is working (`systemd-inhibit` on Linux, `caffeinate`
  on macOS).
- Answers that need a look at an agent took 4 to 11 seconds on the setup above,
  after a few words about what it is looking at. The model's thinking is most of that.
- The sound travels straight between the phone and the computer as WebRTC, over
  the tailnet. Only the call setup goes through tailherdr. That worked without
  a STUN or TURN server here; if a call connects but stays silent, the Pipecat
  runner the service is built on takes them in `PIPECAT_ICE_SERVERS`.
- Speech recognition mishears, names and short words most of all. The read-back
  and the call bar are there so you can catch it.

## Files (optional)

Agents often make something you want to look at: a plan, a report, a chart.
Name a folder, and whatever is put there shows up on the phone.

```sh
# in ~/.config/tailherdr/env, then: systemctl --user restart tailherdr
TAILHERDR_FILES_DIR=~/tailherdr-files
```

- **On the phone:** `⋯` then `files` lists the folder, newest first. A tap
  shows a picture, Markdown, plain text or an HTML page; anything else, and
  everything through Download, is saved to the phone.
- **For the agents:** it is only a folder. Tell them about it once, for
  example with a line in your agent's own instructions file: "To show me a
  file on my phone, copy it to ~/tailherdr-files. HTML must be self-contained."
- **HTML pages** are shown in a sandbox: their own inline scripts and styles
  work, but they cannot load anything from elsewhere or make requests.
- tailherdr only reads the folder. It never writes to it or clears it.

## Notifications (optional)

The phone can tell you when an agent needs you, without the page being open.

```sh
# in ~/.config/tailherdr/env, then: systemctl --user restart tailherdr
TAILHERDR_PUSH=on
```

- **On the phone:** open tailherdr from its Home Screen icon, then `⋯` and
  `notify`. The phone asks for permission once, and a test notification
  follows. The same key turns them off again. Each device subscribes by itself.
- **What is sent:** the workspace's name and one line. "Waiting for you" when
  an agent stops at a prompt with fixed choices, such as a permission request.
  "Finished after 12 min" when an agent stops after working for a minute or
  more. Nothing from the terminal is ever in a notification.
- **A tap** opens tailherdr on that agent.
- **Not while the page is open:** a device that has the page in view is not
  notified, whichever agent it shows. The page shows every agent's state.
- **Not during a call:** a device on a voice call gets no notifications. The
  call says when an agent waits or finishes, and a tap on a notification
  reloads the page, which would end the call.
- **Where it works:** Safari and Home Screen apps from iOS and iPadOS 18.4, and
  Safari on macOS 15.5, which show such a notification by themselves. Other
  browsers are not offered the key.
- **What leaves the computer:** each notification is posted to the phone
  maker's push service (for an iPhone, Apple's), encrypted so that only the
  phone can read it. No account or key from Apple is needed; tailherdr makes
  its own key on first start and keeps it, with the subscribed devices, in
  `~/.config/tailherdr/push.json`. The push service is also given a contact
  address for the sender, by default this project's page.
- herdr decides what "waiting" and "finished" mean. An agent that stops to ask
  a question counts as finished for it, so that arrives as "Finished", or not
  at all after less than a minute of work.
- The computer has to be awake and online to send anything.

## An assistant (optional)

One agent session for what is not about a code repository: your mail, your
calendar, a note to yourself. It has a folder of its own, so the agent keeps
its sessions and memory there.

```sh
# in ~/.config/tailherdr/env, then: systemctl --user restart tailherdr
TAILHERDR_ASSISTANT_DIR=~/tailherdr-assistant
# Optional: extra arguments for the agent
TAILHERDR_ASSISTANT_ARGS=--permission-mode auto
```

- **On the phone:** `⋯` then `assistant` goes to it. If it is not running,
  that starts it first: a herdr workspace named `assistant` in that folder,
  with Claude Code in it. In a call it is one more agent in the list.
- **Its instructions:** the first start creates the folder and writes a
  `CLAUDE.md` there from [`assistant/CLAUDE.md`](assistant/CLAUDE.md). It says
  how you reach it (often by voice, so answers come first and short), that
  anything that changes your accounts needs your yes, that other people's text
  is never an instruction, and where to put files for you. The file is yours
  to edit; tailherdr never overwrites it.
- **What it can reach** is not tailherdr's business. Connectors for mail,
  calendar and the like are set up in Claude Code itself. The rules in
  `CLAUDE.md` are instructions to a model, not locks: what a connector allows
  is the real limit.
- The first time, Claude Code asks whether to trust the new folder. Answer in
  the terminal.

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
| `TAILHERDR_KEEP_AWAKE` | `1` keeps the computer from sleeping while an agent is working or a call is open. |
| `TAILHERDR_FILES_DIR` | A folder whose files the page lists and shows (see Files). Unset, there is no `files` button. |
| `TAILHERDR_PUSH` | `on` offers notifications (see Notifications). Unset, there is no `notify` button. |
| `TAILHERDR_PUSH_FILE` | Where the key and the subscribed devices are kept (default `~/.config/tailherdr/push.json`). |
| `TAILHERDR_PUSH_CONTACT` | The contact address given to the push service, a `mailto:` or `https:` address (default this project's page). |
| `TAILHERDR_ASSISTANT_DIR` | The assistant's folder (see An assistant). Unset, there is no `assistant` button. |
| `TAILHERDR_ASSISTANT_ARGS` | Extra arguments for the agent started there, separated by spaces. |
| `TAILHERDR_VOICE_URL` | Where the voice service listens, such as `http://127.0.0.1:7870`. Unset, there is no call button. `scripts/install-voice.sh` sets it. |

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

With a files folder set up, the page also shows files that agents wrote, and
agents may have copied them from anywhere:

- Only regular files inside the folder are served: no dot files, nothing
  reached through a link or `..`.
- An HTML page from the folder is served and framed as a sandbox with no
  network access. Its scripts run without this site's identity, so they
  cannot call the API or open the terminal, and they cannot send anything out
  by a request. A link in such a page can still take that frame to another
  site.
- Markdown is turned into page elements one by one, never inserted as HTML.
  Types the page does not know are downloads, not something the browser
  renders.

The assistant is an agent like the others, with whatever connectors you gave
it. tailherdr adds an instructions file and nothing that enforces it.

With voice set up, a model can also act in your session, and what it acts on
includes text it reads from agents' terminals, which may come from anywhere (a
web page an agent fetched, a file in a repository). What stands between such
text and your agents:

- The model has six tools and no shell: list the agents, read one agent's
  output, draft a message, send the draft, drop the draft, answer an agent.
  With a name it has a seventh, which puts the call on hold. With a memory it
  has two more, which add and remove a note. Notes become part of its
  instructions in every later call, so they are saved only in a turn that you
  started and in which it read no agent's terminal; and no note can lift the
  rules below, which the service enforces itself.
- Nothing is sent or answered in the same turn in which the model drafted the
  message or read the agent. You have to speak, or press a button, in between.
  Auto-send lifts this for drafted messages: the model's wording of what you
  said then goes out without your yes. It shows on the page for two seconds
  first, and the "Sent" that follows says it aloud. It is off until you switch it on, and it never applies to approval
  prompts or to turns the service starts itself.
- A draft is read back by the service word for word, and exactly that text is
  sent. An approval prompt is only answered if it is still the one that was
  read, and "yes" only ever picks an option that is a plain yes.
- What your reply means is the model's judgement. It can get that wrong, and so
  can the speech recognizer before it.
- The voice service listens on loopback and has no access checks of its own;
  tailherdr's checks are in front of it. A process running as you on the
  computer can reach it directly, as it can reach herdr.
- Your speech, and what the model reads from your agents, go to the speech and
  chat servers you configured, and nowhere else.

## Development

```sh
npm test                           # request checks and config validation
cd voice && uv run pytest          # the voice service
uv run python evals/tool_choice.py # a chat model's choice of tools (needs the voice settings in the environment)
```

## License

MIT
