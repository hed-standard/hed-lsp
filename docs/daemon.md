# HED-LSP Daemon

The daemon serves the HED engine over Hypertext Transfer Protocol (HTTP).
It is the third adapter over the same engine, beside the language server and the `hed-suggest` command line tool.
Hierarchical Event Descriptors (HED) annotations from an editor, a web page, or a service can be validated and completed with one call each.

The contract is versioned: every path starts with `/v1`, and every response body carries `"apiVersion": "1.0"`.
Within version 1 only additive changes are made, such as new response fields.
There are no accounts, Application Programming Interface (API) keys, or quotas.
The limits below exist only to protect the machine, and every one of them is an environment variable with a documented default.

## Running locally

```bash
bun install
bun run compile
cd server
node out/daemon/main.js
```

The daemon listens on `127.0.0.1:38530`, loads the schema allowlist in the background, and writes one JavaScript Object Notation (JSON) line to standard error when it is listening.
`bun run daemon` in `server/` does the same, and `hed-lsp-daemon` is the same program as a command after `bun link --global`.

```bash
curl -s http://127.0.0.1:38530/v1/health
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"strings":["Sensory-event, Red"],"schema":"8.4.0"}' \
  http://127.0.0.1:38530/v1/validate
```

Settings are read once from `HED_LSP_*` environment variables (see [Limits and settings](#limits-and-settings)).
A bad value stops the daemon before it listens, with a message that names the variable, and exit status 2.
On SIGTERM or SIGINT the daemon stops accepting connections, lets the requests in flight finish for up to 8 seconds, and exits 0.
Eight seconds is below the 10 seconds that Docker waits after SIGTERM before it sends SIGKILL.
Work that is still running when the connections are closed, such as that of a request whose client has gone, is told to stop, and the daemon waits up to one second for it before it exits.
Exit status 1 means a failure at run time, such as an address that cannot be bound.

## API reference, version 1

### Conventions

- Every response carries an `X-Request-Id` header, and the same ID is in the body of an error.
- A POST body must be a JSON object with the media type `application/json`.
  A charset parameter is allowed if it is UTF-8.
- A POST must carry a `Content-Length` header.
  A body sent in chunks, without a length, gets 411 `LENGTH_REQUIRED` before any of it is read.
- A route that answers GET also answers HEAD, with the status and headers of the GET, `Content-Length` included, and no body.
  HEAD on a POST route gets 405.
- A body that is not valid JSON gets 400 `INVALID_JSON`.
  A body that is JSON but not an object, such as an array, gets 400 `INVALID_REQUEST`.
- A field the endpoint does not define gets 400 `UNKNOWN_FIELD`, with the field names and the allowed names in `details`.
  A client that sends a field from a later 1.x version to an older daemon therefore gets an error, not silence.
- Batch results are an ordered array, and each item has its `index`.
  Duplicates, order, and names such as `__proto__` are preserved.
- A request that fails as a whole is an error with a status code.
  A bad item inside a batch is an `error` on that item, inside a 200 response.
- An error has one shape, for every code:

```json
{
 "apiVersion": "1.0",
 "error": {
  "code": "PAYLOAD_TOO_LARGE",
  "message": "the request body is larger than 524288 bytes",
  "details": { "maxBytes": 524288 }
 },
 "requestId": "22793564-5484-405e-a9d1-e7235d3e163e"
}
```

- Cross-Origin Resource Sharing (CORS) allows any origin to call the API with GET, POST, and OPTIONS, without credentials.
  `Access-Control-Expose-Headers` lists `Retry-After` and `X-Request-Id`, and an OPTIONS request is answered 204 with an `Allow` header.
  A preflight answer carries `Access-Control-Max-Age: 600`, so a browser asks once in ten minutes and not before each request.
- Responses carry `Cache-Control: no-store`.

### `GET /v1/health`

Answers 200 when the daemon can serve requests and 503 while it is starting.
Health is exempt from every limit when the request has no body, so a probe never competes with clients.

```json
{
 "apiVersion": "1.0",
 "status": "ok",
 "version": "0.4.0",
 "commit": "abc1234",
 "schemas": {
  "default": "8.5.0",
  "degraded": [],
  "source": "static",
  "checkedAt": null,
  "lastError": null,
  "released": []
 },
 "semantic": {
  "state": "disabled",
  "failures": 0,
  "index": "8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0"
 },
 "uptimeSeconds": 5
}
```

| Field | Meaning |
|---|---|
| `status` | `ok`; `degraded`, which is still 200, when the default schema runs on the bundled fallback or an allowlisted schema has failed; `starting`, which is 503 with `Retry-After: 1`, until the default schema has loaded or failed |
| `commit` | The source revision the image was built from, or `unknown` |
| `schemas.degraded` | The allowlisted schema specs that failed or run on the fallback |
| `schemas.source` | `static` when only the allowlist is served; `auto` when released schemas are served as well (see [Released schemas](#released-schemas-auto-mode)) |
| `schemas.checkedAt` | When the released schemas were last discovered, as an ISO 8601 time; `null` in static mode or before the first discovery |
| `schemas.lastError` | Every current problem, joined with `; `: the last discovery when it failed, each part that failed its canary and is refused, and why the default did not move to a newer version; `null` when there is none |
| `schemas.released` | The released parts discovered, such as `8.5.0` and `lang_1.2.0`; empty in static mode |
| `semantic.state` | `disabled`, `loading`, `ready`, or `unavailable`; see [Semantic search](#semantic-search) |
| `semantic.failures` | Failed warm-ups in a row |

### `GET /v1/schemas`

Lists the allowlist with the load state of each schema, and in auto mode the specs loaded on demand after it, from the least to the most recently used.
`used` differs from `spec` when the bundled fallback ran.
A failed schema carries `retryAfterSeconds`, the time until a request may try it again.
The response also carries `source`, `checkedAt`, `lastError`, and `released`, with the same meaning as in health.

```json
{
 "apiVersion": "1.0",
 "default": "8.5.0",
 "schemas": [
  { "spec": "8.5.0", "status": "loaded", "used": "8.5.0" },
  { "spec": "8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0", "status": "loaded", "used": "8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0" },
  { "spec": "8.5.0,la:lang_1.2.0", "status": "loaded", "used": "8.5.0,la:lang_1.2.0" },
  { "spec": "8.5.0,sc:score_2.2.0", "status": "loaded", "used": "8.5.0,sc:score_2.2.0" },
  { "spec": "8.4.0", "status": "loaded", "used": "8.4.0" },
  { "spec": "8.3.0", "status": "loaded", "used": "8.3.0" }
 ],
 "source": "static",
 "checkedAt": null,
 "lastError": null,
 "released": []
}
```

#### Choosing a schema

Both POST endpoints take an optional `schema`.
In static mode, the default, only the six schemas of the allowlist are served, because each loaded schema stays in memory; auto mode serves released parts as well (see [Released schemas](#released-schemas-auto-mode)).
The default allowlist is the standard schema 8.5.0 alone; 8.5.0 with SCORE 2.2.0, LANG 1.2.0, and MOUSE 1.0.0; 8.5.0 with LANG alone; 8.5.0 with SCORE alone; and the earlier standard schemas 8.4.0 and 8.3.0.
The library releases are the current ones in hed-schemas, all partnered with 8.5.0, and like 8.5.0 they are fetched from GitHub when they first load.
A request without `schema` uses `8.5.0`, the standard schema alone, so a bare request does not accept library tags such as `sc:Modulator`.
`schema` may be a string or an array of strings.
It is split on commas, trimmed, and compared as a case-sensitive set, so `"8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0"`, `["mo:mouse_1.0.0", "la:lang_1.2.0", "sc:score_2.2.0", "8.5.0"]`, and a different order of the same parts name the same schema.
A value of another type gets 400 `INVALID_REQUEST`, and in static mode a spec outside the allowlist gets 400 `UNKNOWN_SCHEMA`, with the allowed specs in `details.allowed`; in auto mode a spec is refused only by the rules of [Released schemas](#released-schemas-auto-mode).
A `schema` longer than 256 characters, or an array whose parts joined with commas are longer, gets 400 `UNKNOWN_SCHEMA` as well, without being parsed, because parsing costs time in proportion to its length.
The longest default entry is 49 characters.
The response names the schema as `schema: { requested, used }`.

#### Released schemas (auto mode)

<!-- cspell:words hedxml testlib -->

With `HED_LSP_SCHEMAS=auto` the daemon also serves any combination of released hed-schemas parts, and follows new releases without a code change, an image, or a deploy.
The allowlist above stays: it is loaded at startup and never evicted.

- A part is released when its file is in `standard_schema/hedxml/` (`HED<version>.xml`) or in `library_schemas/<library>/hedxml/` (`HED_<library>_<version>.xml`) of hed-standard/hed-schemas on `main`.
  The `Latest` files, `deprecated/` and `prerelease/` directories, and the test library are not releases, and a library without a `hedxml` directory has none.
- The daemon lists them with one request to the GitHub trees API at startup and every `SCHEMA_REFRESH_HOURS` hours, with a 10 second timeout.
  The host's unauthenticated quota, 60 requests an hour, is shared with other tools, and one request a day leaves it nearly whole.
  A discovery that fails keeps the last good list, and `lastError` says why.
  It is tried again after 5 minutes, doubling with each failure in a row and never later than `SCHEMA_REFRESH_HOURS`; when GitHub answers 403 or 429 with `Retry-After`, or with `X-RateLimit-Reset` and a spent quota, the retry waits at least that long.
- A spec is accepted when every part is released or in the allowlist, it names at most one standard version and at most `MAX_LIBRARIES` libraries, and each prefix is 1 to 8 lowercase letters or none, such as `8.5.0,lg:lang_1.2.0`.
  Parts that share a prefix, or that have none, are merged, which needs the same `withStandard`: `8.5.0,lang_1.2.0` is served, and `8.4.0,lang_1.2.0` is refused when it first loads.
  A refused spec gets 400 `UNKNOWN_SCHEMA` with the reason in `details.reason`.
- The parts are sorted for the cache key, so `schema.requested` names the spec in that order, such as `8.5.0,lg:lang_1.2.0`.
- A spec outside the allowlist loads on first use, and at most `MAX_SCHEMAS` such specs stay loaded; past that, the least recently used one that no request is using is evicted.
  Concurrent requests for a spec that is loading share one load.
  A request that starts such a load pays `SCHEMA_LOAD_COST` units more (see [How requests are charged](#how-requests-are-charged)).
  All clients together may start at most `MAX_LOADS_PER_MINUTE` such loads a minute, because each parse holds the event loop for 50 to 210 ms; past that, a request that would start one gets 503 `SCHEMA_UNAVAILABLE` with `Retry-After`, and pays only the door.
- A part outside the allowlist is served only after a canary: the part loads on its own, as itself and not as a fallback; one tag of the standard schema and one tag of its library each validate without an error; and an unknown tag gives one.
  A part that fails is refused and named in `lastError`, and its cached file is deleted.
  After the next discovery that succeeds it is tried once more on its next use, with its file fetched again, so a release that is fixed upstream is served within a refresh period.
- With `DEFAULT_SCHEMA=auto` the default starts at `8.5.0` and moves to the newest released standard version of the same major once that version passes its canary and loads.
  A new major is never adopted at run time.
  When the newer version fails to load, the default stays, and `lastError` says `default not advanced` until a later move succeeds.
- The schema files fetched from GitHub are kept in `CACHE_DIR/schemas/`, and the discovered list in `CACHE_DIR/releases.json`, both written atomically.
  `CACHE_DIR` is `~/.cache/hed-lsp`; in the container it is `/home/node/.cache/hed-lsp`, on the cache volume, so it survives a new container.
  A released file never changes, so a file on disk is used without asking GitHub, and during an outage the daemon serves every schema it fetched once and the last list it discovered.
- The first start with an empty cache needs the network: the six schemas of the allowlist that are not bundled in hed-validator (8.5.0 and the current libraries) are fetched once, and the release list is empty until the first discovery succeeds.

The language server and the `hed-suggest` command are unchanged: they serve the versions they are given and keep no disk cache.

### `POST /v1/validate`

```json
{ "strings": ["Sensory-event, Red", "Sensory-event, Not-a-tag", 42], "schema": "8.4.0" }
```

`strings` is an array of at most `MAX_STRINGS` (100) items, and each string is at most `MAX_STRING_CHARS` (4096) characters.
Any other item, a longer string or a value that is not a string, gets an `INVALID_STRING` error on that item and does not stop the others.
More strings than the limit get 400 `BATCH_TOO_LARGE`.

```json
{
 "apiVersion": "1.0",
 "schema": { "requested": "8.4.0", "used": "8.4.0" },
 "results": [
  { "index": 0, "valid": true, "issues": [], "issueCount": 0, "truncated": false },
  {
   "index": 1,
   "valid": false,
   "issues": [
    {
     "code": "TAG_INVALID",
     "level": "error",
     "message": "ERROR: [TAG_INVALID] Invalid tag - \"Not-a-tag\". Tag extensions must have a parent in the HED schema.  (For more information on this HED error, see https://hed-specification.readthedocs.io/en/latest/Appendix_B.html#tag-invalid.)",
     "bounds": [15, 24]
    }
   ],
   "issueCount": 1,
   "truncated": false
  },
  { "index": 2, "error": { "code": "INVALID_STRING", "message": "must be a string of at most 4096 characters" } }
 ]
}
```

- `valid` is true when no issue has the level `error`.
  A string with only warnings is valid.
- Each issue has `code`, the HED error code; `level`, `error` or `warning`; `message`; and `bounds`, the start and end character offsets in the string when the issue points at a part of it.
  A message names a library tag without its prefix, as the validator writes it (`Nonexistent-tag` for `la:Nonexistent-tag`), while `bounds` cover the prefixed tag as written; an issue whose tag cannot be told apart from another occurrence of the same name has no `bounds`.
- `issueCount` is the number of issues found, and `valid` counts all of them, even those left out of `issues`.
- `truncated` is true when an issue was left out or a message was cut.
  A string with no issues is never truncated.
- A string with a repeated tag, such as `Red, Red`, gets the issue `TAG_EXPRESSION_REPEATED` with the validator's own message, like any other issue.
  The validator throws this issue instead of returning it, and the engine reports it with its code and message, not as an internal error.
- A string that makes the validator fail in any other way gets an item error, `INTERNAL_ERROR` with the message `validation failed`, and nothing of the exception is returned or logged.
  A string nested thousands of levels deep runs the validator out of stack (2045 levels, or 4095 characters, did on Node 26, and the depth varies with the Node version).

The answer is bounded because a string of n open parentheses gives about n + 2 issues, and each message quotes the string, so the output grows with the square of its length.
Three limits apply, and none of them changes `valid` or `issueCount`:

- `MAX_ISSUES_PER_STRING` (100): the first issues, in the order the engine found them.
- `MAX_ISSUE_MESSAGE_CHARS` (1024): a longer message is cut and ends with `...`.
  Ordinary messages are 227 to 309 characters, so they stay whole.
- `MAX_ISSUE_TEXT_CHARS` (1,048,576): the message characters of one whole response.
  Items fill this budget in order.
  The message that crosses it is cut to what is left, or dropped when fewer than 4 characters are left, and every later item has `issues: []`.
  Only message text spends the budget, so a string with no issues costs nothing.
  A request of 100 strings of 4096 open parentheses is answered in about 1.1 MB.

### `POST /v1/suggest`

```json
{ "queries": ["button press", "", ["x"]], "schema": "8.5.0", "top": 5, "semantic": true }
```

- `queries` is an array of at most `MAX_QUERIES` (50) items, or at most `MAX_SEMANTIC_QUERIES` (20) when `semantic` is true.
  The semantic limit applies whatever the state of the daemon, so whether a request is valid never depends on whether the model has loaded.
  Each query is a non-blank string of at most `MAX_QUERY_CHARS` (512) characters, and anything else gets an `INVALID_QUERY` error on that item.
- `top` is an integer from 1 to 50, 10 when absent.
  Any other value, including `0`, `51`, `1.5`, `"5"`, and `null`, gets 400 `INVALID_REQUEST`.
- `semantic` is a boolean, false when absent.

```json
{
 "apiVersion": "1.0",
 "schema": { "requested": "8.5.0", "used": "8.5.0" },
 "semantic": { "requested": true, "status": "disabled" },
 "results": [
  {
   "index": 0,
   "query": "button press",
   "suggestions": [{ "tag": "Mouse-button" }, { "tag": "Press" }, { "tag": "Push" }, { "tag": "Press-foot" }, { "tag": "Push-button" }]
  },
  { "index": 1, "query": "", "error": { "code": "INVALID_QUERY", "message": "must be a non-empty string of at most 512 characters" } },
  { "index": 2, "error": { "code": "INVALID_QUERY", "message": "must be a non-empty string of at most 512 characters" } }
 ]
}
```

A suggestion is an object, so that more fields can be added later.
Every suggestion is a tag of the requested schema, so a query can return fewer than `top` suggestions: matches that the requested schema lacks are dropped, not replaced.
A value-taking term is suggested as the term itself, never as `<term>-#`, and some such terms need a value (`Term/<value>`) before they validate: `Duration`, `Delay`, and `sc:Episode-event-count` fail with `TAG_REQUIRES_CHILD` alone, and `sc:Episode-event-count/3` is valid.
`Def`, `Def-expand`, and `Definition` are never suggested, because each needs the name of a definition.
A query that fails inside the engine is an `INTERNAL_ERROR` on its own item, and the other queries still return.
The `semantic` object is present only when the request set `semantic: true`.
Its `status` says what happened to semantic search; see [Semantic search](#semantic-search).

### Errors

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_JSON` | The body is not valid JSON in UTF-8 |
| 400 | `INVALID_REQUEST` | The body is not an object, or a field has the wrong type or value |
| 400 | `UNKNOWN_FIELD` | The body has a field the endpoint does not define |
| 400 | `BATCH_TOO_LARGE` | More items than `MAX_STRINGS`, `MAX_QUERIES`, or `MAX_SEMANTIC_QUERIES` |
| 400 | `UNKNOWN_SCHEMA` | The schema is not in the allowlist; `details.allowed` lists them, and in auto mode `details.reason` says why the spec is refused |
| 404 | `NOT_FOUND` | No such path |
| 405 | `METHOD_NOT_ALLOWED` | Wrong method for the path; the `Allow` header lists the right ones |
| 408 | `REQUEST_TIMEOUT` | The body was still incomplete `BODY_TIMEOUT_MS` after the headers; the connection is closed |
| 411 | `LENGTH_REQUIRED` | A POST without `Content-Length`, such as a chunked body; refused before the body is read |
| 413 | `PAYLOAD_TOO_LARGE` | The body is larger than `MAX_BODY_BYTES`, by its Content-Length; refused before the body is read |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | The Content-Type is not `application/json` in UTF-8 |
| 429 | `RATE_LIMITED` | The client is over its rate; `Retry-After` gives whole seconds |
| 500 | `INTERNAL_ERROR` | An unexpected failure; the message is generic and the detail is in the log |
| 503 | `STARTING` | The default schema has not loaded yet; `Retry-After: 1` |
| 503 | `OVERLOADED` | The client already has `MAX_IN_FLIGHT_PER_CLIENT` requests running, or all clients together have `MAX_IN_FLIGHT`, or a POST finds `MAX_PENDING_BODIES_PER_CLIENT` bodies of the client still arriving; `Retry-After: 1` |
| 503 | `SEMANTIC_BUSY` | The semantic slot and its queue are full; `Retry-After: 5` |
| 503 | `SCHEMA_UNAVAILABLE` | The schema failed to load and is waiting out its backoff; `Retry-After` gives the wait |
| 503 | `TIMEOUT` | The request ran past `REQUEST_TIMEOUT_MS`; `Retry-After: 1`, and the connection is closed |
| 200, on an item | `INVALID_STRING`, `INVALID_QUERY`, `INTERNAL_ERROR` | One item of a batch failed; the others are unaffected |

A schema that failed to load is not tried again by every request that names it.
The daemon answers 503 `SCHEMA_UNAVAILABLE` until the backoff has passed, 30 seconds doubling to 10 minutes, so a GitHub outage is not hammered.
`Retry-After` is always a whole number of seconds.

## Limits and settings

Every setting is an environment variable with the prefix `HED_LSP_`.
The values below are starting values chosen to keep one shared machine safe, and they will be tuned once they have been measured on the public host.

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` (the image: `0.0.0.0`) | Address to listen on |
| `PORT` | `38530` | Port to listen on; `0` picks a free one |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Addresses whose `X-Forwarded-For` header is believed; an empty value trusts no one |
| `SCHEMAS` | the six schemas above, separated by `;` | The allowlist, or `auto` for the six schemas above and any combination of released parts |
| `DEFAULT_SCHEMA` | `8.5.0` | The allowlisted schema used when a request names none; with `SCHEMAS=auto` it may be `auto`, which follows the newest released standard version of its major |
| `SCHEMA_LOAD_TIMEOUT_MS` | `60000` | How long one schema load may take; in auto mode, also the timeout of each schema file fetch |
| `SCHEMA_REFRESH_HOURS` | `24` | Hours between two discoveries of the released schemas in auto mode; 1 to 596 |
| `MAX_SCHEMAS` | `8` | Specs outside the allowlist kept loaded in auto mode, besides the allowlist |
| `MAX_LIBRARIES` | `4` | Libraries one spec may name in auto mode |
| `SCHEMA_LOAD_COST` | `50` | Units a request pays, in auto mode, when it starts a load of a spec outside the allowlist |
| `MAX_LOADS_PER_MINUTE` | `6` | Loads of specs outside the allowlist that requests of all clients together may start in a minute, in auto mode |
| `CACHE_DIR` | `~/.cache/hed-lsp` | Where auto mode keeps the fetched schema files and the discovered list; an absolute path |
| `SEMANTIC` | `0` | `1` turns on semantic search |
| `ONNX_THREADS` | `1` | Threads for the Open Neural Network Exchange (ONNX) runtime that runs the embedding model |
| `MODEL_DOWNLOAD` | `1` (the image: `0`) | Whether the daemon may download the embedding model |
| `MAX_BODY_BYTES` | `524288` | Largest request body, 512 KiB |
| `MAX_STRINGS` | `100` | Strings in one validate request |
| `MAX_STRING_CHARS` | `4096` | Characters in one string; the longest string of the evaluation set is 381 |
| `MAX_ISSUES_PER_STRING` | `100` | Issues returned for one string |
| `MAX_ISSUE_MESSAGE_CHARS` | `1024` | Characters in one issue message; at least 4 |
| `MAX_ISSUE_TEXT_CHARS` | `1048576` | Message characters in one validate response |
| `MAX_QUERIES` | `50` | Queries in one suggest request |
| `MAX_SEMANTIC_QUERIES` | `20` | Queries in one suggest request with `semantic: true` |
| `MAX_QUERY_CHARS` | `512` | Characters in one query; the longest in the evaluation set is 110 |
| `RATE_ITEMS_PER_SEC`, `RATE_ITEMS_BURST` | `100`, `1000` | Refill rate and size of each client's general bucket, in units |
| `SEMANTIC_RATE_PER_SEC`, `SEMANTIC_RATE_BURST` | `1`, `20` | The same for each client's semantic bucket |
| `CHARGE_CHARS_PER_UNIT` | `256` | Characters that cost one unit of charge |
| `MAX_IN_FLIGHT` | `8` | Requests running at once, all clients together |
| `MAX_IN_FLIGHT_PER_CLIENT` | `4` | Requests running at once for one client |
| `MAX_PENDING_BODIES_PER_CLIENT` | `4` | Bodies of one client still arriving at once; they hold no in-flight slot |
| `SEMANTIC_CONCURRENCY` | `1` | Semantic requests running at once; 1 is the only accepted value |
| `SEMANTIC_QUEUE` | `8` | Semantic requests waiting for the slot |
| `REQUEST_TIMEOUT_MS` | `30000` | Time for a whole request, queue wait included |
| `BODY_TIMEOUT_MS` | `10000` | Time for a request body to arrive in full, counted from the headers |
| `HEADERS_TIMEOUT_MS` | `10000` | Time for the headers to arrive; at most the request timeout plus 5000 |
| `WRITE_STALL_MS` | `10000` | Time a response being written may go with no progress before its connection is reset; at least 1 |
| `WRITE_TOTAL_MS` | `60000` | Time the whole write of one response may take, whatever its progress, before its connection is reset; at least 1 |
| `KEEPALIVE_TIMEOUT_MS` | `65000` | Idle time before a connection is closed, longer than a proxy's reuse window |
| `MAX_CONNECTIONS` | `256` | Open connections |
| `MAX_CLIENTS` | `10000` | Clients tracked for rate limiting |
| `CLIENT_IDLE_MS` | `600000` | How long an idle client is remembered, 10 minutes |
| `COMMIT` | `unknown` | The revision reported by health; the image sets it from a build argument |

### How requests are charged

Each client has a bucket of units that refills at `RATE_ITEMS_PER_SEC` up to `RATE_ITEMS_BURST`.

- Every request except a GET or HEAD of `/v1/health` that has no body pays at the door, before anything else is done with it and before a byte of its body is read.
  A request pays one unit for each 4096 bytes of body it declares in `Content-Length`, rounded up and at least one, whatever its method, so a large body costs more than a small one even when it is refused, on a GET or an unknown path as on a POST.
  A request that declares no length, such as one with a chunked body, pays one unit.
  Unknown paths, wrong methods, and OPTIONS requests are limited like other traffic.
  A GET of health that carries a body pays like any other request, because the daemon has to read and discard the body.
- A request then pays for what it asks.
  A string or a query costs `max(1, ceil(length / CHARGE_CHARS_PER_UNIT))` units, and an item that is not a string costs one.
  The door counts toward this charge: a request costs the larger of what the door took and what its items cost, and never more than the burst, so an empty batch is not free.
- Time grows with length, which is why length is charged: a string of 4096 open parentheses, the slowest kind measured, takes 19.5 to 25 ms to validate, and 100 of them take 2.2 s of processor time, while 4096 characters of ordinary text take 3.9 ms.
  An ordinary string costs 1 unit, and a string of 4096 characters costs 16.
- A request that costs more than the burst is charged the whole burst, so it can pass from a full bucket.
  At the defaults, 100 strings of 4096 characters cost 1600 units, are charged 1000, and can be sent about once every 10 seconds.
- A request that asks for semantic search and runs it is charged the same number of units against the semantic bucket as well.
- In auto mode, a request that starts a load of a spec outside the allowlist pays `SCHEMA_LOAD_COST` units more, against the general bucket only, because a load takes far longer than a string.
  A request that waits for a load already running, or whose spec is waiting out a failed load's backoff, pays nothing for it.
  The loads that all clients together may start are held to `MAX_LOADS_PER_MINUTE`, checked before the request is charged.
- Nothing is refunded.
  A charge is for the request and not for its result, so a request that is refused for its rate, its schema, a full queue, a timeout, or a daemon that is busy or starting keeps what it paid, the door included.
  A client that is over its rate gets 429 `RATE_LIMITED` with `Retry-After`, the whole seconds after which the same request would pass, counting the door that the next attempt pays again.
- The buckets read a monotonic clock, so a change of the system clock does not stop a bucket from refilling or end a schema backoff early.
  The uptime in health and the time of each request read it too, so neither jumps or goes negative when the system clock is set.

### Who a client is

The rate limit is per client address.
The address of the connection is used, unless it is in `TRUSTED_PROXIES`, in which case the rightmost entry of `X-Forwarded-For` is used, which is the one the proxy itself appended.
Only that entry is read.
If it is not an Internet Protocol (IP) address, the address of the connection is used, and the entries to its left are never looked at.
An IPv6 client is limited by its /64 prefix, because one subscriber usually controls a whole /64.
When the daemon listens on an address other than loopback and trusts only the default proxies, every client reaches it through some other address and shares one key, so the daemon warns at startup.
Set `TRUSTED_PROXIES` to the address of the proxy in front of it.

### Requests in flight and timeouts

A body is input, not work, so a client that sends one slowly holds no in-flight slot.
A POST takes one of its client's pending-body slots while its body is arriving, `MAX_PENDING_BODIES_PER_CLIENT` of them (4), and gives it back when the body is complete, when `BODY_TIMEOUT_MS` has passed, or when the request ends.
A POST over that count gets 503 `OVERLOADED` with `Retry-After: 1` before its body is read.
A slow sender can therefore hold at most four connections, for at most `BODY_TIMEOUT_MS` each, and never a slot that another client's work needs.
A body that is still incomplete `BODY_TIMEOUT_MS` after the headers gets 408 `REQUEST_TIMEOUT` and the connection is closed, so it holds its pending-body slot for 10 seconds and not for the whole request timeout.

A request is in flight from the moment its body is complete, or at once when it has none, until its work stops.
Two caps apply: `MAX_IN_FLIGHT_PER_CLIENT` for one client, so that one client cannot take every slot, and `MAX_IN_FLIGHT` for all clients together.
A request over either cap gets 503 `OVERLOADED` with `Retry-After: 1`; its body has been read by then.
A request that runs past `REQUEST_TIMEOUT_MS` is answered 503 `TIMEOUT`.
Its work stops between items, and it keeps its slot until then; a semantic run that has already started finishes.
Node's own request timer is set 5 seconds past the daemon's, so the daemon always answers first.

A request that is refused before its body is read, for whatever reason, does not leave the client free to keep sending.
This protects a client that keeps its connection alive, which is the default of common client libraries; see [Known limits](#known-limits) for a client that does not.
The daemon reads and drops up to four times `MAX_BODY_BYTES` of the body, counted from its first byte (2 MiB by default), so a client that sends a little more than the limit still reads the answer, and it closes the connection past that.
The same holds for a body that nobody reads on a request that is answered, such as a GET with a body.
The discard has a deadline too: a body that is not complete `BODY_TIMEOUT_MS` after the answer ends the connection, so a body dripped in a byte at a time cannot hold it open.

A response that is being written is bounded twice, by `WRITE_STALL_MS` (10 seconds) and by `WRITE_TOTAL_MS` (60 seconds).
The daemon writes the body in pieces of 64 KiB, each after the socket has taken the one before, and when the write makes no progress for that long it resets the connection.
Progress is a drain of the socket or a piece written out, so a client that reads a large answer slowly but steadily is not stalled, and a client that sends a request and then stops reading loses its connection after `WRITE_STALL_MS`.
A slow but steady reader makes progress for as long as it likes, so the total bound ends it: a response whose write has not finished `WRITE_TOTAL_MS` after it began is reset, whatever its progress.
At the defaults the largest answer is about 1.1 MB, so a client has to read at about 20 KB a second or faster to receive it.
The watchdog runs only while a response is pending; it stops when the response is finished or the connection closes or fails, so it never touches an idle kept-alive connection.
The operating system's buffers take in the first part of an answer whether or not the client reads it, at least 2.4 MB on a macOS loopback connection, so a write stalls only for an answer larger than the buffers of the two ends.

Node's socket timeout is set to `REQUEST_TIMEOUT_MS` plus 5 seconds, so a connection that moves no bytes at all is closed.
It stays as a backstop, and it is not the bound for a stalled write: Node does not fire it while a write is in progress until a whole period has passed with the write unmoved, so a stuck write is closed after two to three periods, about 70 to 105 seconds with the defaults, which is why `WRITE_STALL_MS` exists.
A kept-alive connection that is idle between requests is closed after `KEEPALIVE_TIMEOUT_MS` instead, plus one second that Node adds, and the socket timeout does not shorten that.

## Semantic search

Semantic search finds tags by meaning with an embedding model, and it is off by default.
`HED_LSP_SEMANTIC=1` turns it on.

- The daemon owns the model.
  When semantic search is on, the model loads in the background after the server starts listening, so no request waits for the load, and a download of about 600 MB is never part of a request.
  The image sets `MODEL_DOWNLOAD=0`, so a running daemon never downloads; seed the model cache once with a run that allows it.
- `semantic.state` in health is `disabled`, `loading` (the first warm-up has not finished), `ready`, or `unavailable` (a warm-up failed, or the model was lost after it was ready).
  A failed warm-up is retried in the background after 30 seconds, then after 60, doubling up to 15 minutes, and never because a request arrived.
- Inference runs on one worker thread, so an embedding does not hold the event loop, and requests that do not ask for semantic search are answered while it runs.
  The tag vectors and the search over them stay on the main thread.
  If the worker stops, the embedding in flight fails, the stop is logged as one error, and the next embedding starts a new worker and loads the model again; the daemon never runs inference on the main thread instead.
  If that load fails, or the worker stops again before an embedding has succeeded, the state becomes `unavailable`, the log says that the model was lost after it was ready, and the warm-up is retried as above.
  On SIGTERM the worker is asked to end after the requests in flight have finished, and it ends between two calls of the model: a thread ended inside one would abort the process.
  The process exits once the call in progress has returned, which takes at most a few seconds unless the machine is overloaded.
- The usage telemetry of ONNX Runtime is off: the engine sets `ORT_DISABLE_TELEMETRY=1` before it starts the worker.
- A request with `semantic: true` always gets its keyword and schema results.
  `semantic.status` in the response is `ok` when the model was ready and the step did not fail, `disabled`, `loading`, or `unavailable`.
  All four are HTTP 200.
- The semantic step runs only for a query whose keyword and schema results are fewer than `top` tags.
  A request whose queries all found enough tags without it is `ok` and did not use the model.
- The daemon runs one semantic request at a time and holds at most `SEMANTIC_QUEUE` others in a queue.
  A request that finds both full gets 503 `SEMANTIC_BUSY` with `Retry-After: 5`.
- `ONNX_THREADS` sets the threads of the embedding runtime inside the worker.
  The default is 1; set it to the number of processors the daemon may use.
  With more than 1, the threads sleep while they wait for work instead of spinning, so that they do not use up a CPU quota.

## What is logged and kept

The daemon writes one JSON line per request to standard error: the time, the request ID, the method, the path without its query string, the status, the milliseconds, the number of items, the schema used, the semantic status, the error code, and whether the client went away before the answer was sent.
A path that is not a route is logged as `unknown route`, because it is the client's text, and a request that was cut off before its answer was written is logged with `aborted: true` and no status.
A connection that is reset because its response stalled gets one more line, a warning with the request ID and no other detail.
Engine messages go through the same writer as JSON lines.
An unexpected exception is logged by its type and its stack frames, never its message, which can quote the request.
Some engine lines carry the message of an error as a detail beside their text.
The language server and the `hed-suggest` command print the detail after the text, and the daemon's sink writes the text alone and drops the detail, for the same reason.

- Request bodies, queries, HED strings, and IP addresses are never logged.
  A test checks that no log line carries request text.
- IP addresses exist only in the in-memory rate table.
  An entry is dropped after 10 minutes without a request, the table is bounded by `MAX_CLIENTS`, and nothing is written to disk.
- The daemon stores nothing else about a request.
  In auto mode it writes schema files and the list of released schemas to `CACHE_DIR`, which hold nothing of a request.

A reverse proxy in front of the daemon, such as Apache, has its own logs, and they follow that server's policy.

## The container image

The `Dockerfile` at the root builds the daemon for `linux/amd64`.
The build stage runs on the Bun image, installs with `bun install --frozen-lockfile`, compiles, and installs only the production dependencies with `bun install --frozen-lockfile --production`.
The runtime stage is `node:22-bookworm-slim`.
Both base images are pinned by digest, and both stages are pinned to `linux/amd64` with `FROM --platform`, so the build gives the same image on any host.
BuildKit's linter warns about a constant platform in `FROM`; the warning is expected.
Dependabot proposes updates to the digests.
The `.dockerignore` keeps environment files, built extensions, agent notes, and logs out of the build context.

```bash
docker buildx build --platform linux/amd64 \
  --build-arg HED_LSP_COMMIT=$(git rev-parse --short HEAD) -t hed-lsp-daemon:local .

docker run -d --name hed-lsp --restart unless-stopped \
  --stop-timeout 15 \
  -p 127.0.0.1:38530:38530 \
  --read-only --tmpfs /tmp \
  -v hed-lsp-cache:/home/node/.cache \
  -e HED_LSP_TRUSTED_PROXIES=<address of the proxy in front> \
  hed-lsp-daemon:local
```

- The process runs as the `node` user and listens on `0.0.0.0:38530` inside the container.
  Publish the port on the loopback address of the host, and let a reverse proxy face the network.
- `--stop-timeout 15` is recommended.
  The daemon drains for 8 seconds after SIGTERM, below Docker's default stop timeout of 10 seconds, and 15 leaves room for the exit that follows.
- `/home/node/.cache` is the mount point of the model cache, owned by `node`.
- The image has no `curl`, so its `HEALTHCHECK` runs `node out/daemon/healthcheck.js`, which asks for `/v1/health` and succeeds for `ok` and `degraded`.
- Measured in a local container, the daemon used about 200 MiB with semantic search off and about 2 GiB with it on and the model loaded.
  The image is about 390 MB compressed and about 830 MB on disk.
- A reverse proxy that strips a path prefix, such as `/hed-lsp/`, passes `/hed-lsp/v1/health` to the daemon as `/v1/health`.
  A proxy in front of the daemon cannot be relied on to enforce this limit: Apache 2.4.52 does not limit a proxied body with `LimitRequestBody`, so the daemon's own check is the limit.
  See Oversize request bodies in docs/deployment-hedtools.md.

`scripts/daemon-smoke.sh` is the smoke test of a running daemon.
It checks health, the schema list, a valid and an invalid string, a suggestion, a 413, a 400 for an unknown field, and that `dataDir()` resolves to `/app/server/data` in the container.
Online, it also checks that every allowlisted schema has loaded as itself, and that a LANG string validates under `8.5.0,la:lang_1.2.0`.

```bash
HED_LSP_DAEMON_URL=http://127.0.0.1:38530 HED_LSP_DAEMON_CONTAINER=hed-lsp scripts/daemon-smoke.sh
```

With `--offline` it expects a daemon that has no network, as when the container runs with `--network none`, which publishes no port: copy the script into the container with `docker cp` and run it with `docker exec`.
Offline, the daemon is `degraded`.
Schema 8.5.0 is served by the bundled 8.4.0 and says so in `used`.
The three specs of 8.5.0 with libraries have failed, because the library releases they name are not bundled, and a request for 8.5.0 with all three libraries is refused as `SCHEMA_UNAVAILABLE`.
8.4.0 and 8.3.0 load from the bundled files.

Continuous integration builds the image and runs both smoke tests for a pull request into `main` and for a push to `main`.
A push to `main` then publishes the tested image to `ghcr.io/hed-standard/hed-lsp-daemon`, tagged with the package version and `sha-<short commit>`, and never `latest`.
The publish job waits for approval in the `ghcr-publish` environment and prints the digest.
Deploy by digest.

## Measuring a running daemon

`server/src/daemon/loadTest.ts` is a load harness.
After `bun run compile`, `node out/daemon/loadTest.js --help` lists its options.

```bash
node out/daemon/loadTest.js --url http://127.0.0.1:38530 --concurrency 4 --duration 60 \
  --mix suggest=60,validate=30,semantic=10 --clients 64 --out load.json
```

It sends requests built from the 206 description and HED pairs of `server/eval/hed-examples-pairs.json`.
The JSON report has, for each endpoint and for the run, the p50, p95, and p99 latency in milliseconds, the error rate, the 429 and 503 answers counted by error code, and the throughput, with the run parameters and `/v1/health` before and after.
`--clients` sends that many distinct `X-Forwarded-For` addresses, so the per-client limits apply to each separately.
The target honors the header only when the address of the machine running the harness is in its `TRUSTED_PROXIES`; otherwise every request shares one key.

The cost of a semantic request depends on how many of its queries reach the embedding model, and the daemon sends a query there only when its keyword and schema results are fewer than `top` tags.
`--semantic-top` (1 to 50, default 10) and `--semantic-batch` (1 to 20, default 1) set the `top` and the number of queries of each semantic request.
On the 206 evaluation queries with semantic search off, 34.5% return fewer than 10 tags and 97.1% return fewer than 50, so the default `top` of 10 understates the cost of the model by a factor of about 2.8.
These shares were measured against a local daemon with `node out/daemon/loadTest.js --url http://127.0.0.1:38541 --reach-check --semantic-top 10 --duration 1 --concurrency 1 --mix suggest=1`, and the same with `--semantic-top 50`.
`--reach-check` measures this before the run: it sends every corpus query as a suggest request with semantic search off and `top` set to `--semantic-top`, and adds a `reach` object to the report with the number of queries answered, the number below `top`, and their share.
The check sends as one extra client address, so it does not spend the rate budget of the clients of the run.

## Monitoring

The `Watch` workflow (`.github/workflows/watch.yml`) runs two checks on a schedule, and either one by hand from the Actions tab (`workflow_dispatch`, input `check`).
Both use only the workflow token, and each job stops after 10 minutes.
Each check runs one at a time (job concurrency groups `watch-health`, `watch-releases`, and `watch-releases-publish`; a running job is never cancelled, and a newer queued run replaces a waiting one), so a scheduled and a dispatched run cannot open two issues or push the same branch.

**Health of the public daemon**, every 6 hours: `scripts/watch-health.ts` asks `https://hedtools.org/hed-lsp/v1/health`.
The check fails when the daemon does not answer 200 within 15 seconds (a redirect is not followed), the body is not a JSON object, `status` is not `ok`, or `schemas.degraded` is not empty.
It also fails when `schemas.lastError` is not null or `schemas.checkedAt` is more than 48 hours old;
a null `checkedAt` fails only when `schemas.source` is `auto`, and a daemon that reports neither field is not judged on them.
On a failure the job opens one issue, "Public daemon health check failed", with the label `operations` (created if missing), and the run fails.
While that issue is open, the job comments on it only when the set of reasons changes, or once a day while it stays the same;
the report carries a hidden `health-reasons` key for this, and every failed run is still red.
A later run that passes closes the issue with a comment.

**New hed-schemas releases**, every Monday at 15:00 UTC: `scripts/watch-releases.ts` lists the released parts with one request to the GitHub tree of hed-schemas and compares them with `DEFAULT_SCHEMAS` and `LIBRARY_SCHEMAS`.
A newer standard version of the same major version, or a newer release of a listed library with the same major version, is loaded with the built engine and must validate `Sensory-event`, and then so must each new entry of the raised list.
A new major version, of the standard or of a library, and a library that is not listed are reported in the run summary and change nothing.
When every newer part loads, the job opens one pull request into `main` from a `bot/schema-floor-<date>` branch that raises the lists, and the pinned copy in `daemonConfig.test.ts`, the way they were raised for SCORE 2.2.0 and LANG 1.2.0;
if such a pull request is already open, it comments there instead.
If a person closed a raise pull request for the same lists without merging it, no new one is opened until a newer release changes the lists, and the issue below is left as it is, since nothing was loaded.
Only a pull request the workflow opened counts for both: from a branch of this repository and by `app/github-actions`, because a fork can name its branch `bot/schema-floor-*` too.
`DEFAULT_SCHEMA`, the engine default, the documentation, and the changelog are left for the person who merges it.
A pull request opened with the workflow token does not start CI, so close and reopen it to run the checks.
When a part does not load, the job opens one issue, "A hed-schemas release does not load", with the label `operations`, naming the part and its load error, and the run fails;
a later run in which every newer part loads closes it.
When the tree request itself fails, for example on a rate limit, or the script stops for any other reason, the run fails with no issue and no pull request; the red run in the Actions tab is the only signal.

The release check runs in two jobs, so that third-party package scripts never run in a job that holds a write token.
`release-check` has read permissions only: it installs, builds, compares, loads, and uploads the report and the rewritten list files as an artifact.
`release-publish` has the write permissions and runs no code of the repository: it checks that the artifact holds only those files and that the raise modifies at least one of the three list files and nothing else (a raise of the standard version alone leaves `schemaManager.ts` as it is), then opens the pull request or the issue with git and gh.
It never pushes to `main`, and runs only on `main`, so a run started by hand on another branch only reports.

Run the checks locally:

```bash
bun scripts/watch-health.ts --url https://hedtools.org/hed-lsp
bun run compile && bun scripts/watch-releases.ts
```

## Known limits

- The bounded discard of an unread body protects clients that keep the connection alive.
  A client that sends `Connection: close`, or that gets a close from the daemon (408, `TIMEOUT`, or a shutdown), may see a connection reset instead of the answer when part of its body is still unread, because the operating system resets a connection that is closed with unread data.
  The staged close of RFC 9112 section 9.6, which stops writing, waits for the client to read the answer, and then closes, is not implemented: Node does not expose it, and taking over the socket would bypass Node's own handling of the connection.
- The language server has the same quadratic output for a long string in a document: a string of n open parentheses makes about n + 2 diagnostics that each quote the string.
  The daemon bounds its answer, and the language server does not; that is outside this change.
- In static mode, if GitHub cannot be reached when the daemon starts, the default schema `8.5.0` is served by the bundled 8.4.0, and the response says so in `used`, until the daemon restarts, because the engine keeps the fallback.
  Only the exact schema `8.5.0` has a fallback.
  The three specs of 8.5.0 with libraries are refused until GitHub is reachable again and their backoff, 30 seconds doubling to 10 minutes, has passed.
- In auto mode the same holds for a schema file that was never fetched, or a cache volume that is empty, and the release list is empty until the first discovery succeeds, so only the allowlist is served.
  Which parts passed their canary is kept in memory only, so after a restart each part outside the allowlist runs its canary again on first use, from the files on disk.
- Semantic suggestions come from the index built for 8.5.0 with SCORE 2.2.0, LANG 1.2.0, and MOUSE 1.0.0, whichever schema the request names.
  Each match is checked against the requested schema and written with the prefix the request gives its library, but a tag that only a newer library release has can never be a semantic match until the index is rebuilt.
- An embedding already running on the worker thread always finishes, even when its request has timed out, and the next one waits for it.
  With one processor, the worker and the event loop share it, so semantic load can still slow other requests.
- Concurrent requests are interleaved: a long batch yields between items, so requests share the thread and each takes longer.
  This is deliberate, because it keeps small requests responsive while a large one runs, and the caps on requests in flight bound the overload.
- The limits are starting values and have not yet been measured on the public host.
