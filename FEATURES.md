# Features

## Session and Collaboration
- Multiple named sessions
- Active session switching
- Rename and delete session (host only); members can leave a session
- Invite link generation, copy, and native share
- View-only links: members create (and can turn off) a link that shows the session read-only to anyone, no account needed
- Session member management

## Authentication and Storage
- Local-first usage without account
- Optional Firebase email/password and Google sign-in (with redirect fallback when popups are blocked)
- Password reset email
- Firestore sync when authenticated
- Separate local vs remote active-session tracking

## People Management
- Add person with validation
- Rename person
- Remove person
- Automatic propagation to forms and calculations

## Expense Management
- Add expense with payer, amount, description, beneficiaries (everyone selected by default)
- Live per-person split preview
- Search expenses (newest first)
- Currency-aware input and display
- FX-aware expense support
- Edit and delete expenses

## Conversion Management
- Record conversion lots (from amount/currency -> to amount/currency)
- Track holdings and lot usage
- Manual or conversion-source funding for conversions
- Prevent deletion of in-use conversions

## Calculation and Settlement
- Balance calculation per person
- Optimized settlement mode using greedy matching
- Simple collector settlement mode
- Share/copy a settle-up summary for group chats
- Floating-point tolerance handling via epsilon

## UX and Platform
- Mobile-first layout: bottom tab bar + "More" sheet on phones, sidebar on desktop
- Browser back button moves between pages (hash-based history)
- Light and dark themes (follows the system setting)
- Non-blocking toast notifications instead of alert() popups
- Home dashboard with getting-started checklist, settle-up preview and recent expenses
- Service worker caching and PWA manifest
- Clear empty states and validation messaging

## Quality and Tooling
- Playwright regression suite
- CI workflow for regression tests on push/PR
