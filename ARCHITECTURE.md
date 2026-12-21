# Architecture

## Repository Map
- `index.html`: UI structure and page sections
- `app.js`: state, logic, rendering, auth/sync orchestration
- `style.css`: visual system and responsive behavior
- `sw.js`: network-first caching with offline fallback
- `manifest.json`: install metadata for PWA
- `tests/regression/*`: regression tests
- `.github/workflows/*`: CI automation

## High-Level Flow
1. App boots on `DOMContentLoaded`.
2. Elements are cached and local state is loaded.
3. Firebase auth is initialized if configured.
4. UI handlers mutate state.
5. Render functions update all dependent views.
6. Changes are persisted locally and optionally synced.

## Data Domains
- Session domain: session metadata and active selection
- Member domain: people and profile references
- Expense domain: payer, amount, beneficiaries, FX metadata
- Conversion domain: lots, funding sources, remaining usage
- Settlement domain: computed balances and payment instructions

## Rendering Strategy
A centralized `render()` fan-outs to page-specific renderers:
- sessions
- people
- expense form/list
- conversion form/list/holdings
- balances
- settlements
- home stats

## Storage Strategy
- LocalStorage for local-mode session payloads and preferences
- Firestore for authenticated session sync, with IndexedDB offline persistence (`enablePersistence({ synchronizeTabs: true })`) so reloads read from the cache and unsent writes survive a reload
- An on-device copy of the signed-in account's sessions (`ganan_remote_cache`) is shown on startup while sign-in is restored, instead of this device's local sessions; it is cleared on logout. Session-level actions (create/rename/delete) wait until the account is connected; data edits made meanwhile are kept and synced
- Remote-save queueing to avoid noisy writes; pending saves are flushed before switching sessions, logging out, or when the page is hidden/closed
- Saves don't wait for the server's acknowledgement (Firestore applies and orders writes locally), and routine saves write only `data`, `memberProfiles` and `updatedAt`, never `memberIds`, `name` or `ownerId`
- Remote snapshots never overwrite unsaved local edits: if both sides changed, the data is merged per expense/conversion id (`mergeSessionData`) against the last synced copy (`syncBase`), and in-progress form input is kept
- The `people`/`expenses` collections are a write-only mirror, updated in the background one run at a time: the first run per session after startup reconciles it with the server, later runs write only what changed
- The sessions listener restarts with backoff after an error; an empty result from the offline cache never creates a default session
- Newly created/joined/uploaded sessions are activated once the listener delivers them (`switchToSessionWhenAvailable`)
- View-only links: a member creates a random token and, in one batch, writes `shareKeys/{token}` = `{sessionId}` (readable only by the session's members), `shares/{token}` = `{name, data, signature, updatedAt}` (readable by anyone, never listed, and holding no session or member ids, so it can't be turned into an invite) and `viewShareId` on the session. Members' apps republish the copy shortly after the session changes (only data already written to the session, and only when the stored `signature` differs; a copy that was taken down is never recreated). Turning the link off deletes both documents. Opening `?view={token}` loads only that copy, without signing in, hides all editing controls, and never writes anything (`save()` is a no-op)
- Re-renders don't rebuild `<select>` options or split chips unless the people/sessions changed (rebuilding an open select closes its picker on phones)

## Testing Strategy
- Playwright end-to-end regression on key user flows
- Tests run locally and in CI (`regression-tests.yml`)
- Service workers are blocked during tests for determinism
