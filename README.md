# server
The Disbox server.

It stores the file index of each Disbox user: names, folder structure, sizes and, for every file,
the ids of the Discord messages that hold its chunks. File contents never reach this server: the
web client uploads them to Discord through the user's webhook. Users are identified by the SHA-256
hash of their webhook URL, which the client computes; the webhook URL itself is never sent here.

## Running locally

Requires Node.js 22 or later.

```sh
npm ci
npm start
```

The server listens on port 8080 and stores its data in `./disbox.db` by default.

## Configuration

All environment variables are optional.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | HTTP port. |
| `DB_URL` | `disbox.db` | Path of the SQLite database file (`/data/sqlite.db` in the Docker image). |
| `CORS_ORIGINS` | `*` | `*` lets any web origin call the API (no cookies or credentials are used). Set a comma-separated list such as `https://disboxapp.github.io,http://localhost:3000` to allow only those origins. |
| `TRUST_PROXY` | `1` on fly.io, otherwise `false` | Express [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html) setting, used to find the client address for rate limiting. Accepts `true`, `false`, a number of proxy hops, or a list of addresses or subnets. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Length of the rate-limiting window, in milliseconds. |
| `RATE_LIMIT_MAX` | `600` | Requests allowed per client address and window. `0` disables rate limiting. |
| `BODY_LIMIT` | `100kb` | Maximum size of JSON request bodies. |

## API

`:userId` is the hex SHA-256 hash of the user's webhook URL. `:id` is the numeric id of a file or
folder. Every response is JSON.

| Method and path | Body | Success response |
|---|---|---|
| `GET /files/get/:userId` | | The user's tree: `{"children": {"<name>": {"id", "parent_id", "name", "type", "size", "content", "created_at", "updated_at", "children"?}}}`. An unknown user gets `{"children": {}}`. |
| `POST /files/create/:userId` | `{"name", "type", "parent_id"?, "size"?, "content"?, "created_at"?, "updated_at"?}` | The new id, as a bare number. |
| `POST /files/update/:userId/:id` | Any of `{"name", "parent_id", "size", "content", "updated_at"}` | The id, as a bare number. |
| `DELETE /files/delete/:userId/:id` | | The id, as a bare number. Deleting an item that does not exist also succeeds. |
| `GET /health` | | `{"status": "ok"}`, or `503` when the database is unavailable. |

Fields:

- `type` is `"file"` or `"directory"` and cannot be changed after creation.
- `parent_id` is the id of a folder of the same user, or `null` (or omitted on creation) for the root folder.
- `name` must be unique within its folder, must not contain `/`, and cannot be `.`, `..` or `__proto__`.
- `size` is the file size in bytes.
- `content` is a JSON-encoded array of Discord message ids, for example `"[\"1234567890\"]"`.
- `created_at` and `updated_at` are date strings (the web client sends ISO 8601). They default to the current time on creation.

Errors use the matching status code and a body such as `{"error": "Folder is not empty"}`:

| Status | Meaning |
|---|---|
| `400` | Invalid request: unknown or read-only field, wrong type, invalid name, malformed JSON. |
| `403` | Cross-site request that cannot be an API call (for example an `<img>` or `<script>` load, or a form post). |
| `404` | The item to update does not exist, or the route does not exist. |
| `409` | Conflict with the stored data: duplicate name, missing parent folder, moving a folder into itself, deleting a folder that is not empty. |
| `413` | Request body too large. |
| `429` | Too many requests. The `Retry-After` header gives the delay in seconds. |
| `500` | Unexpected server error. Details are only written to the server log. |

## Data compatibility

- The `files` table keeps its original definition. On startup the server only creates the table if it
  is missing and adds a non-unique index on `(user_id, parent_id)`; existing rows are never rewritten.
- Rows written by earlier versions are returned exactly as before, including unusual ones (duplicate
  names, names containing `/`, files without content). Validation only applies to new writes.

## Development

```sh
npm test      # node:test suites, including compatibility tests against legacy databases
npm run lint  # ESLint
```

## Deployment

The app runs on [fly.io](https://fly.io) (`fly.toml`). The SQLite file lives on the `data` volume
mounted at `/data`, and fly.io checks `GET /health` to route traffic only to a healthy machine.
Deploy with `fly deploy`.
