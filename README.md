# Stock Receive — Version 1

A mobile-first, static Hyperpure stock receiving tool. The app automatically extracts digital Hyperpure invoice PDFs, previews the items, rejects duplicate invoice numbers and creates a separate checklist entry for every invoiced pack/count. For weight-based or fractional quantities, it uses numeric receipt fields. Missing and damaged units, notes, invoice completion, product and invoice searches, status filtering, CSV export, and print-to-PDF are included.

**No customer invoice, example data, Supabase project, or credentials are included.**

## 1. Test locally

Unzip the package. Open a terminal in the folder containing index.html:
```sh
python -m http.server 8080
```
Visit http://localhost:8080. Use a web server rather than opening the HTML as file:// because PDF.js uses a JavaScript worker. Upload one or more digital Hyperpure invoices, review the extracted items, and choose Import. Duplicate invoice numbers (regardless of filename) are skipped. Completed invoices remain in history.

Without sign-in, records are saved in the current browser's localStorage. Clearing browser data, private browsing, storage limits or switching devices can remove local-only access. Export CSV before clearing data.

## 2. Supabase database and authentication

1. Create or open your own Supabase project.
2. Open SQL Editor, paste the entire contents of supabase.sql and run it.
3. In Authentication > Users create an email/password user, confirmed as needed. This first release isolates data by signed-in account; use the same account on your own devices. Separate accounts have separate data. It is not a team/role-management system. Disable public signups if not needed.
4. Copy the project URL and a publishable key (or legacy anon key) from the project dashboard. Never use a secret or service_role key.
5. In the app press the gear icon, paste the URL/public key, enter the account email/password, and connect. The app saves accessible records and progress to Supabase; when the account is signed in on another device, it fetches those records. The sign-in token is stored in the browser.
6. If you entered local-mode records before signing in: choose "Copy local invoices to cloud account" in settings. Existing invoice numbers are skipped. Existing locally completed reports are preserved in local mode.
7. Check the sync indicator. "Cloud synced" means there are no pending local writes; "Pending sync" means edits are cached locally and may not yet exist on the server. If a simultaneous modification is detected, the app keeps the local version and offers a deliberate reload from cloud after CSV export. It does not silently overwrite a remote invoice.

Row level security isolates all rows by owner_id. The unique composite primary key (owner_id, invoice_no) protects against double import even during concurrent uploads. A revision condition on updates prevents overwriting stale data. Offline writes to already loaded pages queue locally and retry on reconnection. Use "Sync now" to check. Offline page reload availability depends on the browser cache because there is no service worker.

## 3. Deploy on GitHub Pages

1. Create your GitHub repository (e.g. stock-receive).
2. Upload the unzipped folder contents, so index.html, app.mjs, parser.mjs, styles.css, vendor/ and .nojekyll are at the repository root. The database SQL and this guide may remain in the repo. Do not upload invoices, passwords or service-role keys.
3. Commit to main. Open repository Settings > Pages, select Deploy from a branch, choose main and /(root), then Save.
4. Open the resulting Pages HTTPS address on your phone. You can add it to the home screen using the browser's menu. Connect to Supabase using the app's settings.

Reference: https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site
Reference: https://supabase.com/docs/guides/getting-started/api-keys

## 4. Receiving workflow and limitations

- The parser is intended for text-based Hyperpure invoices with the layout of the provided sample. Scanned PDFs and different layouts may require a future OCR/parser extension. Always compare the import preview with the invoice before confirming. A combined PDF with distinct invoice numbers on separate pages can be handled, but a page with multiple invoice numbers is rejected. Reuploading an existing invoice never resets its checklist.
- Other Charges are not receiving items; the invoice total still includes charges.
- For integer Pack and Count values, mark each individual billed unit. A 100-piece blister pack billed as one Pack counts as one receiving unit. For fractional and weight/volume invoice units, enter received, missing and damaged quantities; one measured line counts as one verification check. If a measured line contains both missing and damaged quantities it can contribute to both issue categories.
- The 16px input font size prevents automatic iPhone Safari focus zoom in normal settings while allowing user-controlled pinch zoom.
- Cloud mode stores extracted invoice metadata, items, unit statuses, remarks and completion time, not the original PDF or damage photos. PDF contents are parsed in the browser. Original PDF/photographic attachments, OCR, shared multi-user workspaces, and inventory on-hand balances are future features.
- Print/PDF is through the browser's print dialog. CSV opens in Excel or other spreadsheets.
- For testing or migration, use a fresh project. Live Supabase deployment requires the user's project and has not been provisioned by this package.

PDF.js is bundled under its Apache 2.0 license in vendor/LICENSE; see included WebAssembly notices.
