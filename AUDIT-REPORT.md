# TD Microfinance Business — Code Audit Report

## Scope and test status
- Reviewed `index.html`, `manifest.json`, and `service-worker.js` from the supplied ZIP.
- JavaScript syntax check: **passed** (`node --check`).
- Static HTML/JavaScript ID reference check: **no missing static element IDs**; one `view-` reference is dynamically assembled by navigation code.
- Targeted loan-engine smoke tests: **passed** (historical payment cutoff, payment balance, partial cycle count, flexible-loan accrual).
- A full interactive browser test could not be completed in this environment, so this is not a certification that every UI path works.

## Findings and changes made

### Fixed in this revision
1. **Unsafe HTML rendering from user-controlled text.** Borrower names, addresses, branch names, purposes, notes, and imported records were interpolated into HTML templates without consistent escaping. Added `esc()` and applied it to rendered text/attributes in the affected screens.
2. **Backup restore had no file-import path.** Added an “Import backup” button that accepts the app's exported JSON format, validates it, and asks for confirmation before replacing current records.
3. **Backup/import validation was too permissive.** Added structural and field validation for borrowers, loans, dates, monetary values, ledger event types, identifiers, and duplicate IDs. Imported loans must reference an existing borrower.
4. **Corrupt stored data could be overwritten during startup.** Invalid/unreadable saved data now sets a guard so the initial empty render will not overwrite the existing storage. A valid import clears the guard.
5. **Storage write failures were silently swallowed.** Save failures now produce a visible warning. Password setup/change no longer proceeds if saving the password hash fails.
6. **Partial final loan cycles could be rounded down.** Fixed-term cycle count now uses `ceil` rather than `round` to avoid dropping a partial cycle.
7. **Date handling in historical loan-state calculations.** Payment and adjustment entries are bounded by the requested as-of date, preventing out-of-period entries from being counted in historical state calculations.
8. **Export download URL was revoked immediately.** Revocation is deferred briefly to reduce the chance of racing the browser's download handling.
9. **Offline cache version.** Bumped the service-worker cache name so updated app assets replace the previous cache.

## Important remaining risks / recommendations

### High: password is not real security
The existing password mechanism uses a simple custom integer hash and the app stores financial records unencrypted in browser `localStorage`. Someone with access to the device/browser profile or developer tools can bypass the screen or read the data. The interface itself describes this as a casual lock. This revision intentionally preserves that mechanism to avoid locking users out of existing data; it should not be treated as access control for sensitive borrower records.

**Recommended before real production use:** implement a proper authenticated backend or, for a strictly local app, a carefully designed Web Crypto-based encryption/key-management flow with migration and recovery testing. A password hash alone does not encrypt the records.

### High: local-only storage and no automatic off-device backup
Data is tied to the browser profile/device. Clearing browser data, device loss, or storage failure can lose records. Export backups regularly and store them in a secure location. The in-session “Backup data” remains temporary by design; “Export all data” creates the durable JSON file.

### Medium: financial rules need owner/accountant confirmation
The app implements flat, diminishing, and flexible interest with custom rules. Confirm that the per-cycle rate, interest allocation order, treatment of arrears, adjustments, term/cycle alignment, and rounding match the business's written loan policy. Run representative test cases against independently calculated expected results before relying on balances for collections or reports.

### Medium: accounting semantics
Cash availability, capital deployed, and profit are application-defined summaries. They are not a substitute for a reconciled accounting ledger. Review how principal corrections, deleted loans, backdated transactions, and withdrawals should affect reporting before production use.

## Deployment notes
- Keep a copy of the original ZIP and export current records before replacing the app.
- Replace the app files as a set so `index.html` and `service-worker.js` stay in sync.
- Test the updated app with a copy of the data first. Verify borrower creation/edit/delete, loan creation/edit, payment recording/editing/deleting, backtrack/adjustments, statements/printing, export/import, password setup/change, and offline behavior.
