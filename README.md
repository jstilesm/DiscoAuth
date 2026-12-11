# DiscoAuth

A website for Recursers to use the Recurse Center's pen plotter, an HP 7440A ColorPro. You
sign in with your Recurse account, draw in the browser or paste HP-GL, and send it to a print
queue that runs on the plotter's Raspberry Pi. The site also has a guide to using the machine
and links to other plotter projects.

Built by Jessica McDonnell (F1'26). Questions and ideas are welcome on Zulip.

## What's on the site

| Page | What it does |
| --- | --- |
| **Home** | Guide to the machine: loading paper, the front-panel buttons, and loading pens (with videos), the pen map, a link to the HP ColorPro programming manual, and other plotter apps. |
| **Drawing** | Draw freehand or with line, rectangle, triangle, ellipse and hatch-fill tools, or import an SVG. The drawing is converted to HP-GL, previewed, and can be sent to the queue. Shows stats including an estimated plot time. **Save** keeps your drawing in this browser so it survives a reload. |
| **Plot queue** | What's plotting, what's next, and what recently finished, plus a live camera view of the plotter. You can cancel your own plots. |
| **Websocket** | Documents the live-control bridge, which skips the queue, for interactive projects. Recursers should use the secure websocket, `wss://plotpi.ts.batchmate.cloud` (Tailscale only; certificate expires March 10, 2027). Read the disclaimer on that page before using it: it shares the plotter with the queue. |
| **Help** | How the pieces fit together. |

### Things to know about the plotter

- **Pens:** carousel slots 1–3 are broken, so plots use slots 4–8 (4 black, 5 green, 6 blue,
  7 red, 8 white). The server maps any request for slots 1–3 onto pen 4.
- **Every plot waits for a person.** Queued jobs don't start until someone at the plotter
  checks the paper and pens on its touchscreen and taps Print. Starting, pausing and
  reordering happen only there.
- **Plot time:** the plotter's input buffer is tiny, so plots are fed in small chunks and the
  time depends mostly on how much HP-GL there is, not on how far the pen moves. The estimate
  in `hpg1/estimate.ts` is fitted to real plot times; see the comments there to recalibrate.

## How it fits together

```
browser ──► DiscoAuth (this repo, Fastify)
              ├─ Recurse sign-in (OAuth), sessions
              ├─ static pages in web/
              ├─ drawing → HP-GL conversion and previews (hpg1/)
              └─ forwards plots, queue status and the camera to services on the plotter's Pi
```

The print queue, camera stream and websocket bridge run on the plotter's Raspberry Pi and are
not part of this repo. DiscoAuth needs network access to the Pi to send plots and show the
queue and camera. Drawing, previews and HP-GL export work without it.

## Running locally

### Prerequisites

- **Node.js 23.6 or newer** (24 recommended). The server is TypeScript run directly by Node,
  with no build step.
- **pnpm**. `package.json` pins the version; with Corepack enabled (`corepack enable`), the
  right one is used automatically.
- **A Recurse OAuth application** for sign-in. Set its redirect URI to
  `http://localhost:3000/login/callback` for local development.

### Setup

```sh
pnpm install
```

Create a `.env` file in the project root (it's in `.gitignore`; never commit it):

```sh
# Recurse OAuth app credentials
OAUTH_ID=your-client-id
OAUTH_SECRET=your-client-secret

# Must match the OAuth app's redirect URI
SESSION_URL=http://localhost:3000/login/callback

# Signs session cookies: a random string of at least 32 characters,
# e.g. the output of: openssl rand -hex 32
SESSION_SECRET=replace-with-a-long-random-string

# Optional: the print queue's base URL. Ask the maintainer for access.
# PLOTQ_URL=

# Optional: queue username for signed-in users with no Recurse name
# PLOTQ_USER=

# Optional: a SOCKS5 proxy for reaching the plotter's network
# ALL_PROXY=socks5://127.0.0.1:1080
```

### Start

```sh
pnpm start
```

Then open <http://localhost:3000>. You'll be sent to sign in with Recurse, then back to the
home page.

Node loads the server code once at startup, so **restart `pnpm start` after changing anything
outside `web/`**. Files in `web/` are served as-is: reload the page to see changes (use a hard
refresh, Cmd+Shift+R, if the browser caches them).

Without access to the plotter's network, the site still runs. The Drawing page draws,
previews, estimates and exports HP-GL, but sending a plot, the queue list and the camera will
show connection errors.

### Docker

```sh
docker build -t discoauth .
docker run --env-file .env -p 3000:3000 discoauth
```

## Project layout

| Path | Contents |
| --- | --- |
| `server.ts` | Fastify server: sign-in, sessions, API routes, static files, and forwarding to the plotter's services |
| `batchmate.ts` | Looks up the signed-in user's name, used to label their queue jobs |
| `hpg1/` | HP-GL generation (`commands.ts`, `canvas.ts`), previews (`preview.ts`), the bed and pen map (`bed.ts`), the queue client (`plotter-link.ts`), and the plot-time estimate (`estimate.ts`) |
| `web/` | The pages (`index.html`, `draw.html`, `queue.html`, `websocket.html`, `help.html`), their scripts, `styles.css`, and guide media |

The look matches [plot.recurse.com](https://plot.recurse.com), using
[98.css](https://jdan.github.io/98.css/).

## Credits

- OneKHP, a pen plotter racing game, by William West (S2'26)
- plot.recurse.com, the original plotter website, by Sarah Schulte (S1'26)
