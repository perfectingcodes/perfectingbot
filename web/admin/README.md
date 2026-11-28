# Account admin centre

A standalone page for tracking the trading accounts day by day: cash and coin
balances per account, the daily pump.fun callout reward, week and month views,
insights, history and a CSV export. The pump.fun rewards playbook sits behind
the last item in its sidebar.

It is published as a Claude Artifact:
<https://claude.ai/artifact/DRBbfEfpmdcZKTZ7XQabfu>

## Where the data lives

The page has two homes and the same shape in both.

- **Served from this project** (`npm run serve`, or your Replit) it reads and
  writes `/api/journal`, which keeps everything in `state/journal.json`. That
  file is gitignored - it holds real balances.
- **Published as a Claude Artifact** it uses the artifact's own database
  instead. Nothing above the storage shim in `admin.html` knows which one it
  got.

### The code

Every journal request needs an `x-journal-code` header, reads included, so the
code the landing page asks for is a real credential rather than a curtain. Set
it with the `JOURNAL_CODE` environment variable - on Replit, Tools -> Secrets.

Leave it unset and it falls back to `2524`, which is written into
`admin.html` and so is readable by anyone who views the page source. The server
prints a warning at startup when that is the case. **Set it before putting this
on a public URL.**

The code is remembered for the browser tab only. "Lock the journal" in the
sidebar forgets it.

### What the server cannot do

Two buttons are hidden when the page is served from here, because they need the
artifact runtime: the CSV download, and uploading a photo for an account.
Account colours and icons work either way.

## The front door

Opening the page lands on a linktree-style welcome: the profile, the links out,
the rewards playbook (open to anyone), and the trading journal behind a four
digit code. Entering the code reveals the sidebar and the journal; "Lock the
journal" in the sidebar puts it away again. The unlock lasts for the browser
tab only (`sessionStorage`).

**The code is not a secret, and is not meant to be one.** It sits in
`admin.html` as plain text, so anyone reading the page source or this
repository can find it. It is a door, not a safe. What actually keeps the
numbers private is the artifact's own access rules: the database is
`read: admin, write: admin`, so to anybody who is not the owner the journal
opens empty whatever they type.

## What this directory is, and isn't

`admin.html` is the **publish source**, not a runnable app. It deliberately has
no `<!doctype>`, `<html>`, `<head>` or `<body>` tags: the Artifact publisher
wraps it in those, along with a small CSS reset, at publish time. Opening the
file straight off disk renders it in quirks mode and without the runtime, so it
will look wrong. To publish a change, hand this file to the Artifact tool with
that same artifact URL.

**No balances live here.** Accounts and daily figures are stored in the
artifact's own database, under access rules that only the owner can read or
write (`read: admin, write: admin`). Nothing in this repo contains them, and
nothing in this repo can reach them.

## The images

The page references three files beside it: `avatar.jpg`, `card.jpg` and
`payouts.jpg`. Only the avatar is committed. The other two are screenshots of
real payouts and this repository is public, so they are gitignored. The
published artifact already carries all three as its own files, so the live page
is complete; only a local checkout shows two missing images.

## It is served at `/`

`src/serve.ts` serves this page at the root, wrapping it in the publish
skeleton on the way out, and the scanner dashboard moved to `/scanner`:

```sh
npm run serve      # home on :5173, scanner dashboard on :5173/scanner
```

The landing and the rewards playbook work fully that way. The journal does
not: `window.claude` only exists inside the artifact, so it opens on the code
as usual and then shows an empty, read-only desk. Use the artifact for real
logging.

`avatar.jpg`, `card.jpg` and `payouts.jpg` are served from this directory by
name. Only the avatar is committed, so a fresh clone shows the playbook with
two missing screenshots until you drop your own copies in here; they stay
gitignored.

## Previewing it standalone

The page needs the publish skeleton around it and a server (it fetches its
images by relative path). Wrap it and serve the directory, e.g.

```sh
python3 - <<'PY'
head = ('<!doctype html><html><head><meta charset="utf8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,'
        'viewport-fit=cover"><style>:root{color-scheme:light}'
        'body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}'
        '[hidden]{display:none!important}</style></head><body>')
open('index.html', 'w').write(head + open('admin.html').read() + '</body></html>')
PY
python3 -m http.server 8731
```

`window.claude` is absent outside the artifact, so the page falls back to its
read-only state: it renders, but there is no data and nothing can be saved.
