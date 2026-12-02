# Refactor Notes

## Scope
This document tracks the UI and structure refactor that moved the app from a stacked single-view layout to section-based navigation inside one document.

## Refactor Outcomes
- Added navbar-driven page sections (`home`, `sessions`, `people`, `add-expense`, `conversions`, `expenses`, `balances`, `settlements`)
- Centralized page switching through `showPage()` and nav state updates
- Preserved existing domain logic while improving flow and discoverability
- Added mobile menu behavior and active state handling

## Mobile-first revamp
- Bottom tab bar (Home, Expenses, Add, Balances, More) on phones; the same buttons form a sidebar on desktop. Each `data-page` button exists exactly once in the DOM.
- Secondary pages (Settle up, People, Conversions, Sessions, Account) live in the "More" sheet.
- Sign-in moved to its own Account page; a global `[hidden] { display: none !important }` rule guarantees hidden views stay hidden.
- Tables replaced with cards; `alert()` replaced with toasts (`toast()`); native `confirm()`/`prompt()` kept for destructive actions and renames.
- Hash-based history so the browser/Android back button navigates between pages.
- Expenses are edited/deleted by id instead of list index.

## Stability Considerations
- Core calculation and persistence logic remained in `app.js`
- Render pipeline remained centralized to avoid divergent page state
- No build tooling introduced during refactor

## Follow-up Work Already Done
- Regression tests were introduced after refactor to guard key flows
- CI automation now runs those tests on push/PR

## Future Refactor Targets
1. Extract pure calculation helpers into standalone modules for easier unit testing.
2. Introduce small view/controller boundaries to reduce file size pressure in `app.js`.
3. Add typed contracts (JSDoc or TypeScript) for expense/conversion/session payloads.
