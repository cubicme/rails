# Jira dashboard

A separate local app that lists the Jira tickets you act on and hands one to Rails as a draft run. It has
its own server, its own saved views and its own tests. It talks to Rails over HTTP only, and Rails works
when it is not running. It reads Jira and never writes to it.

## Run it

```sh
npm --prefix jira run dev      # then open http://127.0.0.1:3101/jira/
```

It needs the `twg` CLI signed in to `ajdigital.atlassian.net` (found on `PATH`, or set `TWG_PATH`) and Node 22.22 or newer.
The packages come from `jira/node_modules` or, in this repository, from the root `node_modules`.
The Rails dev server proxies `/jira/` to this process, so `http://localhost:5173/jira/` works too.

## Settings (environment, read once at start)

| Variable | Default | Meaning |
| --- | --- | --- |
| `JIRA_PORT` | `3101` | Port on `127.0.0.1`. |
| `RAILS_API_URL` | `http://127.0.0.1:3001/api` | Rails API. Loopback only. |
| `RAILS_WEB_URL` | `http://localhost:5173` | Rails web, for run links. Loopback only. Its host is also an allowed `Host`. |
| `JIRA_DATA_DIR` | `jira/data` | Where saved views are kept. Ignored by git. |
| `JIRA_PAGE_SIZE` | `50` | Tickets per page, 1 to 100. |
| `TWG_PATH` | first `twg` on `PATH` | Absolute path of `twg`. |

No Jira credential is read from the environment. `twg` keeps its own login; the child process gets only `HOME`, a fixed `PATH` and `TWG_CONFIG_DIR`.

## API under `/jira/api`

JSON in and out. A failure is `{ "error": code }` (and `retryAfterSeconds` when throttled); it is never an empty list.

| Route | Body | Answer |
| --- | --- | --- |
| `GET session` | | `{ site, account, railsWebUrl, views, selectedId }`. Reads the login again. |
| `POST views` | `{ account, view: { name, query } }` | the whole views file |
| `PUT views/:id` | `{ account, view: { name, query } }` | the whole views file |
| `DELETE views/:id` | `{ account }` | the whole views file |
| `PUT selection` | `{ account, id }` | the whole views file |
| `GET projects` | | `[{ key, name }]` |
| `POST issues` | `{ query }` | `{ items, next? }` |
| `POST issues/more` | `{ next }` | `{ items, next? }` |
| `GET contexts`, `GET workflows` | | `[{ id, name, cwd, personal? }]`, `[{ id, name }]` |
| `POST launches` | `{ launchId, issueKey, contextId, workflowId, note }` | an outcome, below |

`POST launches` is the one call that changes anything outside the dashboard. The server builds the request text
(the ticket's URL, then a blank line and the trimmed note when it is not empty) and posts exactly
`{ contextId, workflowId, request }` to Rails `POST /api/runs`, once, on a new connection, with a 30 s deadline.
`launchId` is 8 to 64 of `A-Za-z0-9_-`, `issueKey` a Jira key, `note` text of at most 20 000 characters (use `""` for none).
The server remembers the last 100 launches: the same `launchId` gets the same outcome and no second request, and
the same `launchId` with another ticket, note or choice is a 409 `launch_conflict`. A closed browser request does not
stop a launch. Nothing retries.

| `kind` | Meaning | Other fields |
| --- | --- | --- |
| `started` | Rails answered 201 with a run ID | `runId`, `runUrl` (`${railsWebUrl}/runs/{id}`) |
| `rejected` | Rails answered 4xx, which it raises before storing a run | `status`, `message`, `problems` |
| `offline` | the connection was never made: nothing was sent | |
| `unconfirmed` | the request may have arrived and no usable answer came back: a run may exist | `message?` |

`query` is `{ scope, relationship, sort, hideFinished }`. There is no query-text field; a body with one is a 400.
`next` is an opaque token. It stays valid until 256 newer ones exist, the server restarts, or the login changes (then 410 `list_expired`).
A write carries `account` from the last `session`; another login answers 409 `account_changed`.

| Status | `error` |
| --- | --- |
| 400 | `invalid` |
| 401 | `signed_out` |
| 403 | `forbidden`, `forbidden_host`, `forbidden_origin` |
| 404 | `scope_unavailable`, `board_unavailable`, `view_not_found`, `not_found` |
| 405, 413, 415 | `method_not_allowed`, `too_large`, `unsupported_media_type` |
| 409 | `account_changed`, `last_view`, `too_many`, `launch_conflict` |
| 410 | `list_expired` |
| 429 | `throttled` |
| 500 | `storage_failed`, `internal` |
| 502, 503, 504 | `malformed` or `failed`; `offline` or `cli_missing`; `timeout` |

## Local access

The server listens on `127.0.0.1`. It accepts only its own `Host` values and the Rails web host, rejects any other `Origin`,
needs `content-type: application/json` on writes, and sends no CORS header. One log line per request holds the method,
the route pattern, the status, the duration and a failure code, and nothing else.

## Checks

```sh
env -u FORCE_COLOR npm --prefix jira test       # module tests
npm --prefix jira run typecheck
npm --prefix jira run check:live                # opt-in: reads Jira and Rails (GET only)
FLOW_RAILS_API_URL=http://127.0.0.1:3391/api npm --prefix jira run check:flow   # opt-in: see below
```

`check:flow` starts the dashboard itself and drives it over HTTP against the real Jira and an **isolated** Rails
(`FLOW_RAILS_API_URL`, optional `FLOW_RAILS_WEB_URL`). It starts two harmless script-only runs there. It refuses to
write unless that Rails is on loopback, is not port 3001 and has no run and no context. Start a throwaway Rails
instance first (a copy of the repository with its own `config.json` and port); never point it at your own Rails.
It prints one JSON line per check with outcomes and counts only. Exit 0: all passed. 2: nothing failed, but a check
was short, drifted or skipped. 1: a failure or a blocked step.
