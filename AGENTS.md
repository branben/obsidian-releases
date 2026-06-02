# obsidian-omniroute-sync — Agent Guidelines

## Project

OmniRoute Sync is an Obsidian community plugin that syncs vaults between desktop and mobile over Tailscale.
It is **not** part of the OmniRoute monorepo — it is a standalone community plugin owned by branben.

## Stack

- **Language**: TypeScript 5.9
- **Build**: esbuild → single `main.js`
- **Test**: Node.js native test runner (`node --import tsx/esm --test`)
- **No runtime dependencies** — uses only Obsidian API

## Build & Test

```bash
npm install
npm run typecheck    # TypeScript type checking
npm run build        # Build dist/main.js
npm run test         # Run unit tests
npm run dev          # Dev mode with watch
```

## File Structure

```
obsidian-omniroute-sync/
├── src/
│   ├── main.ts          # Plugin entry point, commands, sync orchestration
│   ├── server.ts        # VaultServer — HTTP server for mobile clients
│   ├── client.ts        # VaultClient — HTTP client (mobile side)
│   ├── settings.ts      # Settings tab UI
│   ├── filter.ts        # Frontmatter parser, wikilink extractor, scoring
│   ├── logger.ts        # In-memory structured logger with per-category toggles
│   └── __tests__/
│       └── obsidian-plugin-sync.test.ts  # 49 unit tests
├── dist/                # Built output (main.js)
├── manifest.json        # Obsidian plugin manifest
├── styles.css           # Plugin styles
├── esbuild.config.mjs   # Build config
├── tsconfig.json        # TypeScript config
├── package.json         # Dependencies
├── LICENSE              # MIT
├── README.md            # User-facing documentation
└── .github/workflows/ci.yml  # GitHub Actions CI
```

## Architecture

### Sync Flow

```
Mobile (VaultClient)                    Desktop (VaultServer)
        |                                        |
        |--- GET /vault/sync/metadata ---------->|  (frontmatter + link counts)
        |<-- {files: [...]} ---------------------|
        |                                        |
        |--- POST /vault/sync/pull ------------>|  (with wantedPaths filter)
        |    {since, localManifest, wantedPaths} |
        |<-- {files, deleted, folders} ----------|
        |                                        |
        |--- POST /vault/sync/push ------------>|  (with createConflictFiles flag)
        |    {path, content, mtime}              |
        |<-- {ok, mtime, conflict} --------------|
        |                                        |
        |--- GET /vault/sync/manifest ---------->|  (verify push)
        |<-- {files: [...]} ---------------------|
```

### Key Design Decisions

- **Client-side filtering**: Server sends metadata, client decides what to pull
- **Server-side push conflict detection**: Server compares mtimes, creates `.conflict.md` if needed
- **E2E verification**: Client fetches remote manifest after push to confirm mtime match
- **No feedback loop**: `syncIgnore` flag during `syncNow()` prevents pull writes from triggering push-back
- **Debounced sync-on-save**: 2-second delay prevents rapid-fire pushes
- **Rate limiting**: 120 requests/minute per IP on the server
- **Debug mode**: Per-category logging, conflict file creation toggle, in-plugin log viewer

### Security

- Auth token (Bearer) required on all endpoints except `/vault/discover`
- Rate limiting per IP (120 req/min)
- CORS enabled for all origins (required for mobile clients)
- Max body size: 10MB

## Code Conventions

- No comments unless explaining non-obvious logic
- camelCase for functions/variables, PascalCase for classes/interfaces
- UPPER_SNAKE for constants
- All API inputs validated with Zod schemas (in server.ts handlers)
- Error responses use proper HTTP status codes (401, 404, 429, 500)

## Testing

Unit tests cover pure functions in `filter.ts` and `server.ts`:
- Sync pull manifest diff (10 tests)
- Sync push conflict detection (6 tests)
- Tombstone log (7 tests)
- Discovery candidates (9 tests)
- Conflict file detection (5 tests)
- Conflict resolution (5 tests)
- End-to-end scenarios (7 tests)

Run: `npm run test`

## Submission Checklist

- [x] Unique plugin ID (`omniroute-sync`)
- [x] Proper manifest.json with author, description, version
- [x] README.md with install instructions
- [x] MIT LICENSE
- [x] Rate limiting on server
- [x] No external dependencies
- [x] Works on desktop and mobile
- [x] GitHub Actions CI
- [ ] Submit to Obsidian community plugins (https://github.com/obsidianmd/obsidian-releases)
