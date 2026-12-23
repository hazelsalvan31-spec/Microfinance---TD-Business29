TD Microfinance Business — Separate Yearly Records

- Added a Year Records selector and a New Year control.
- Each year is stored as an independent record book: borrowers, loans, payment/adjustment ledgers, capital entries, withdrawals, and sequence counters are kept within that year.
- Creating a new year starts with empty records and zero opening cash. No previous-year cash, capital, borrowers, loans, or payments are copied automatically.
- Switching years saves the current book and loads the selected book.
- Previous years remain selectable and editable.
- Export all data now includes every yearly book. Import supports both the new multi-year backup format and the previous single-year backup format.
- Existing single-database records are migrated into the current calendar-year book on first launch without deleting the records.

Validation performed: JavaScript syntax check and ZIP integrity check. No live browser/device test was performed.
