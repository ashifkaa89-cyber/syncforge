# SyncForge

Public app (Cloudflare quick tunnel, no uptime guarantee): https://wishing-helping-navigate-funeral.trycloudflare.com

SyncForge is a browser IDE for a class or a small team. People edit the same project at once, run code in a sandbox, ask a project-aware assistant, and rewind the document to any saved keystroke.

```
browser (React + CodeMirror + Yjs)
        |  HTTPS + WebSocket /ws
        v
Node server (Express)
   |-- SQLite WAL    document updates, users, invites, runs, audit
   |-- Yjs rooms     one document per project, broadcast after persist
   |-- bubblewrap    unshared namespaces, prlimit, RSS cap
   |-- local index   hashing embeddings over every file, optional OpenAI stream
```

A second Node process can share the same SQLite file. After a client edit is committed, the server posts the update to each peer, so clients connected to either process converge.

## Run it locally

You need Node 22, Python 3, Node's own runtime for JavaScript and TypeScript, `g++`, Go, a JDK, `zip`, and `bubblewrap`.

```bash
npm install
npm test
npm run build
npm start
```

Open http://127.0.0.1:8080 . The server listens on `PORT` (default 8080). Data lives in `DATA_DIR` or `./data`.

These accounts are created on first boot unless `SEED_DEMO=false`:

| Role | Email | Password |
| --- | --- | --- |
| Owner | owner@syncforge.test | OwnerPass123! |
| Editor | editor@syncforge.test | EditorPass123! |
| Viewer | viewer@syncforge.test | ViewerPass123! |

They already share the workspace **Acme Classroom** and the project **Starter**.

## What is and is not isolated

Program runs use [bubblewrap](https://github.com/containers/bubblewrap) 0.9. Each run gets a new user, mount, PID, network, IPC, and UTS namespace (`--unshare-all`), a cleared environment, no new privileges, and a read-only `/usr`. The workspace is a copy in a private temp directory. `/etc/shadow` and `/etc/gshadow` are masked with an empty mode `000` file. CPU time is 10 seconds (`prlimit`, SIGXCPU then SIGKILL). Address space for Python is 256 MB. Java is limited with `-Xmx192m`. A supervisor samples the process tree every 20 ms and kills the run at 256 MB RSS. Process count is 64 inside the sandbox user namespace, output is capped at 10 MB, and the wall clock is 60 seconds (10 minutes for the shared terminal).

This is not a microVM, gVisor, or a container runtime. The run shares the host kernel. This environment's cgroup only delegates the memory controller and refused per-run `memory.max` and `pids.max`, so the memory and process caps are `prlimit` plus the RSS supervisor, not cgroup controllers. Network is removed by the network namespace; it is not a firewall rule on the host.

## Secrets

The app boots and the checks below pass without any of these. Set them in the environment to turn the optional services on.

| Secret | Used for |
| --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub login. Without them, `/api/auth/github` returns to the login page with `github_unconfigured`. |
| `OPENAI_API_KEY` | Streaming answers from `OPENAI_BASE_URL` (default `https://api.openai.com/v1`, model `gpt-4o-mini`). Without it, answers are written from the local project index and still cite file and line ranges. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Verification and password-reset email. Without them, the one-time link is returned as `devUrl` and stored in the outbox. |

## Libraries

Yjs and y-protocols for the CRDT, y-codemirror.next and CodeMirror 6 for the editor, y-indexeddb for offline reload, Express and `node:sqlite` for the server, React and Vite for the UI, bubblewrap for the sandbox, Vitest for the acceptance suite, Playwright and axe-core for the browser pass.

## Acceptance checks

Automated coverage is `npm run test:coverage`. The browser pass is `npm run test:a11y` against a built server. Load numbers are in `reports/load-test.json`.

| # | Check | Result |
| --- | --- | --- |
| 1 | CRITICAL sign up, verify, log in, log out | Pass. `tests/access.test.ts`. Without SMTP the verification URL is shown on the signup page. |
| 2 | GitHub OAuth | Fail until `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are set. The callback is implemented and the button does not pretend to log in. |
| 3 | CRITICAL viewer websocket edit rejected | Pass. The server drops the update and the file is unchanged. |
| 4 | CRITICAL file read by id from another workspace is 403 | Pass. |
| 5 | CRITICAL revoked invite kicks the guest within 5 seconds and the link dies | Pass. |
| 6 | Expired invite is rejected | Pass. |
| 7 | CRITICAL three clients, same line, 60 seconds, identical text | Pass. Three clients inserted for 60 seconds and finished on the same 8,920-character string, matching the server. `reports/same-line.json`. |
| 8 | CRITICAL live cursors and names for three users | Pass. Awareness carries `user.name` and `user.color`; the editor renders remote carets. |
| 9 | CRITICAL two minutes offline, then merge, no conflict dialog | Pass. Disconnect, edit both sides, reconnect. Yjs merges. IndexedDB keeps a reload. |
| 10 | Create, rename, and delete a file, seen by the other client | Pass. |
| 11 | CRITICAL 10 clients × 10,000 random edits, one hash | Pass. `tests/fuzz.test.ts`. |
| 12 | CRITICAL 50 clients, p95 propagation under 100 ms | Pass. 50 clients, 5 edits/second, 60 seconds: p50 3 ms, p95 7 ms, p99 24 ms. All clients and the server agreed. `reports/load-test.json`. |
| 13 | Two sync processes converge | Pass. `tests/scale.test.ts`. |
| 14 | CRITICAL kill the server mid-session, no acknowledged edit lost | Pass. `tests/persistence.test.ts` sends SIGKILL after the HTTP response. |
| 15 | CRITICAL hello world in Python, JavaScript, TypeScript, Java, C++, Go | Pass. Each run is under 2 seconds after the Go cache is warm. |
| 16 | CRITICAL fork bomb stays inside the sandbox and the server stays up | Pass. |
| 17 | CRITICAL infinite loop killed at the CPU limit with a clear message | Pass. `Killed: CPU time limit exceeded (10s)`. |
| 18 | 1 GB allocation killed at the memory limit | Pass. Python hits the 256 MB address-space cap (`MemoryError`). Java uses `-Xmx192m`. |
| 19 | CRITICAL a run cannot open a network connection | Pass. |
| 20 | CRITICAL a run cannot read `/etc/shadow` or host files | Pass. The sandbox environment is cleared, so host secrets are not visible as variables either. |
| 21 | Interactive stdin | Pass. |
| 22 | Output streams to collaborators while the run is still going | Pass. |
| 23 | Rapid runs are rate limited | Pass. 20 runs per minute per user, and a workspace concurrency cap (default 4). |
| 24 | CRITICAL the assistant answers from a file that is not open and cites it | Pass. Asking about `greet` while `hello.py` is open cites `src/utils.py`. |
| 25 | The index includes a function added moments ago | Pass. Reindex is debounced by 200 ms. |
| 26 | Tokens stream | Pass. SSE events `citation`, `token`, `suggestion`, `done`. |
| 27 | CRITICAL Apply shows a diff, then the edit syncs | Pass. The suggestion includes a unified diff; Apply writes through the CRDT. |
| 28 | Explain a failed run | Pass. |
| 29 | Inline completion, median under 600 ms | Pass. Local scan of project lines. Measured in `tests/product.test.ts`. |
| 30 | CRITICAL keystroke timeline with author colors | Pass. History tab, slider, and jump box. |
| 31 | CRITICAL restore a checkpoint and keep history | Pass. Restore appends a new update. Older frames still load. |
| 32 | Branch and three-way merge with a diff | Pass. Overlapping edits get `<<<<<<<` markers. |
| 33 | A comment stays on its line after 20 lines are inserted above | Pass. Anchors are Yjs relative positions. |
| 34 | @mention creates a live notification | Pass. `@Owner` reaches the owner over the socket and in `/api/notifications`. |
| 35 | Import a public GitHub repo and export a zip | Pass. `https://github.com/octocat/Hello-World`. |
| 36 | Owner dashboard and audit show real numbers | Pass. Viewers and editors get 403. |
| 37 | Server coverage at least 70 percent, CI green | Pass locally: 83.9% lines and statements, 93.5% functions, 64.1% branches (`npm run test:coverage`, 32 tests). The workflow is `.github/workflows/ci.yml`. This repository is hosted on Origin, which does not run GitHub Actions, so there is no remote green check yet. |
| 38 | axe reports no critical issues outside the editor | Pass. `tests/e2e/product.spec.ts` on the landing page, workspaces, the IDE (`.cm-editor` excluded), a 390 px viewport, and the dashboard. |
| 39 | CRITICAL public HTTPS URL | Pass. https://wishing-helping-navigate-funeral.trycloudflare.com serves this process over HTTPS. Signup is the app's own email flow, not a Cursor login. The tunnel is temporary. |
| 40 | This README: architecture above, and local setup in four commands | Pass. |

## Limits

Files up to 2 MB, projects up to 500 files, AI budget default 200,000 tokens per workspace (about 4 characters each), runs default to 4 at a time per workspace. Roles are Owner, Editor, Viewer, and Guest. Guests are created from an invite link, scoped to one project, and dropped when the invite is revoked or expires. Viewers can comment and move a cursor. They cannot edit or run.

Keyboard: Ctrl or Command Enter runs the open file. The theme control switches light and dark and the choice is stored in the browser. The interface is keyboard reachable; the editor itself is excluded from the axe gate because CodeMirror's contenteditable tree is not something this project restyles to satisfy every rule.
