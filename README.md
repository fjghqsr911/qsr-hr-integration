# hrint-api — QSR Group HR Integrations API

Azure Functions (Node 22, TypeScript, v4 model). Entra ID-protected API over UKG Pro with
**app scopes x user roles** access control and a fail-closed audit log for sensitive data.

## Endpoints

| Route | App scope required | User role required | Returns |
|---|---|---|---|
| `GET /api/health` | — (sign-in only) | — | UKG connectivity check |
| `GET /api/me` | — (sign-in only) | — | How the API sees you: caller type, app, roles, scopes |
| `GET /api/employees/{id}/summary` | `Employees.Summary.Read` | `Summary.Read` or `Summary.Admin` | Company, store, job, status, dates |
| `GET /api/employees/{id}/sensitive` | `Employees.Sensitive.Read` | `Sensitive.Read` or `Sensitive.Admin` | Masked SIN, DOB, address, personal contact, pay |
| `GET /api/hub/roster` | `Employees.Summary.Read` | `Summary.Read` or `Summary.Admin` (or app role `Integration.Run` / `Roster.Read.All`) | Active + on-leave roster from the hub: names, store, district, job, dates. Optional comma-separated filters: `jobCodes`, `store`, `district`, `company`, `status` (A/L) |
| `GET /api/hub/roster/contacts` | `Employees.Sensitive.Read` (or app role `RosterContacts.Read.All`) | `Sensitive.Read` / `Sensitive.Admin` | Roster + personal email, work email, work phone, company phone, `birthMonth` / `birthDay` (no year). Audited, fail-closed. Same filters as the roster |
| `GET/POST /api/hub/nightly` | `Employees.Summary.Write` (or app role `Integration.Run`) | `Summary.Admin` | Run the nightly job on demand |
| `PUT /api/hub/stores/{destination}/{store}/mode` body `{ "mode": "off" \| "shadow" \| "live" }` | `Employees.Summary.Write` | `Summary.Admin` | Switch a store's delivery mode for `clearview` or `rosnet` (upserts `ref.store_modes`, `changed_by` = caller). Returns the row. Nothing is queued for events built while the store was off (the outgoing integration carries current changes until cutover). Audited (`write`, field `mode`), fail-closed. No app-only callers |
| `POST /api/hub/events/queue` body `{ "destination": "clearview", "eventIds": [54302, ...] }` | `Employees.Summary.Write` | `Summary.Admin` | Queue chosen events by hand (`rpt.usp_queue_events`, provisioning/22): for each id the event must exist, the destination must take its type, its store must be shadow or live, and no delivery may exist yet; then one `pending` delivery. At most 200 ids. Returns `results[]` with `outcome` per id (`queued`, `exists`, `store_off`, `not_taken`, `not_found`) and `deliveryId`. One audit record per known event (`write`, fields `queue`, destination) before anything is queued; 503 and nothing queued if an audit cannot be written. No app-only callers |
| `POST /api/hub/deliveries/{id}/retry` | `Employees.Summary.Write` | `Summary.Admin` | Re-queue a `failed`, `dead` or `waiting` delivery: `pending`, next attempt now, attempts kept; any other status → 409. Returns the delivery. Audited (`write`, field `status`), fail-closed |
| `POST /api/hub/deliveries/{id}/resolve` | `Employees.Summary.Write` | `Summary.Admin` | Close a `review` or `dead` delivery as `resolved` (sets `finished_utc`); any other status → 409. A dead delivery blocks the employee's later ones until it is retried or resolved. Returns the delivery. Audited (`write`, field `status`), fail-closed |
| `GET /api/hub/diagnostics` | `Employees.Summary.Write` | `Summary.Read` or `Summary.Admin` | Component health for the monitor's Diagnostics tab: `caller`, `settings`, `sql`, `grants`, `audit`, `ukg`, `sync`, `entra`, `destinations`, each `pass` / `warn` / `fail`, plus `schedule` (the deployed sync timer times from `src/shared/schedules.ts`, which the monitor compares with its own settings). Read-only, not audited, always 200 (problems are statuses in the body). Setting / grant names are listed for `Summary.Admin` only; values never |
| `GET/POST /api/hub/clearview/run` | `Employees.Summary.Write` (or app role `Integration.Run`) | `Summary.Admin` | Drain the Clearview delivery queue now (runs even when `CLEARVIEW_ENABLED` is off). Returns the run counts (`claimed`, `sent`, `shadow`, `unchanged`, `skipped`, `review`, `failed`, `dead`, `waiting`, `resolved`, `purged`, `queue`); 502 when the run failed (e.g. Clearview 401). Audited (`write`, field `deliveries`), fail-closed |
| `POST /api/hub/clearview/discover?what=codes\|employees` | `Employees.Summary.Write` (or app role `Integration.Run`) | `Summary.Admin` | `codes` (default): per organization key, Clearview's stores (paired on `tdlNumber` and written to `ref.destination_codes`), jobs, termination reasons and mandatory attributes, plus unpaired stores and stale mappings, as a report to fill `provisioning/17`. `employees`: seeds `xref.employees` (`source = extract`) from Clearview's employee list by employee number (last name compared with punctuation, spaces, case and accents ignored; a number unique on both sides links even when the last name changed). 409 while `CLEARVIEW_ENABLED` is not `true` (the first Clearview call starts billing). Audited (`write`), fail-closed |
| `GET/POST /api/hub/rosnet/run` | `Employees.Summary.Write` (or app role `Integration.Run`) | `Summary.Admin` | Drain the Rosnet delivery queue now (runs even when `ROSNET_ENABLED` is off; without credentials every store runs as shadow). Returns the run counts; 502 when the run failed. Audited (`write`, field `deliveries`) before anything runs |
| `POST /api/hub/rosnet/discover?what=codes\|employees` | `Employees.Summary.Write` (or app role `Integration.Run`) | `Summary.Admin` | Read-only against Rosnet. `codes` (default): locations, job codes and termination codes; hub W stores paired with location numbers and written to `ref.destination_codes`; mappings Rosnet does not know listed. `employees`: seeds `xref.employees` (POS UID, payroll id, POS number) from the per-location lists. 409 without credentials. Counts and codes only, never names |
| `GET /api/employees/{id}/sensitive?reveal=sin` | `Employees.Sensitive.Read` **and** `Employees.Sensitive.Reveal` | `Sensitive.Admin` | Same, with full SIN |
| `POST /api/hub/entra/sync` | `Employees.Summary.Write` (or app role `Integration.Run`) | `Entra.Admin` | Run the [Entra sync](#entra-sync) now (snapshot, link, compare; never writes to Entra). Returns the run counts; 409 while another run holds the lock, 502 when the run failed. Audited (`write`, field `proposals`), fail-closed |
| `POST /api/hub/entra/proposals/{id}/accept` | `Employees.Summary.Write` | `Entra.Admin` | `proposed` -> `accepted`, then applied at once (`applyOutcome` = `applied` / `failed` / `stale`) unless the proposal is due later (`due_later`, e.g. a disable on the date last worked) or `ENTRA_WRITE_ENABLED` is off (`writes_disabled`: the acceptance is still recorded). Returns the proposal; any other status -> 409. Audited (`write`, the field or kind), fail-closed |
| `POST /api/hub/entra/proposals/{id}/reject` | `Employees.Summary.Write` | `Entra.Admin` | `proposed` / `accepted` -> `rejected` and a rejection row: the identical change is not proposed again until the difference disappears. 409 otherwise. Audited |
| `POST /api/hub/entra/proposals/{id}/withdraw` | `Employees.Summary.Write` | `Entra.Admin` | `accepted` -> `proposed`: the acceptance is undone (`decidedBy` / `decidedUtc` cleared) and nothing is recorded, so the change waits for a decision again. 409 on any other status. Audited |
| `POST /api/hub/entra/proposals/{id}/reconsider` | `Employees.Summary.Write` | `Entra.Admin` | `rejected` -> `proposed` and the rejection row is deleted, so the change is back in the queue. 409 on any other status; 409 `open_twin` when an open proposal already carries the same change (the row stays `rejected`). Audited |
| `POST /api/hub/entra/proposals/{id}/apply` | `Employees.Summary.Write` | `Entra.Admin` | `accepted` -> `applying` -> `applied` / `failed` (502, Graph status + code in `error`) / `stale` (Entra no longer holds the value the proposal was built on). 409 before the due date, 409 `writes_disabled` unless `ENTRA_WRITE_ENABLED` = `true`, 409 on any other status. Audited BEFORE the Graph write |
| `POST /api/hub/entra/proposals/decide` body `{ "ids": [..], "action": "accept" \| "reject" }` | `Employees.Summary.Write` | `Entra.Admin` | Bulk accept (same rules as above, applied at once when possible) or reject; at most `ENTRA_MAX_DECIDE` ids; `results[]` with one `outcome` per id (`applied`, `accepted`, `due_later`, `writes_disabled`, `failed`, `stale`, `rejected`, `conflict`, `not_found`). One audit record per id |
| `POST` / `DELETE /api/hub/entra/groups/{gid}/members` body `{ "employeeIds": [..] }` | `Employees.Summary.Write` | `Entra.Admin` | Add / remove linked employees to a **managed** group now (Graph write per employee, recorded as `manual` proposals in status `applied`); unlinked employees and existing / non-members are skipped (`results[].outcome`). 409 `group_not_manageable` (not managed, dynamic or role-assignable), 409 `writes_disabled`, 404 unknown group. One audit record per employee written |
| `PUT /api/hub/entra/groups/{gid}/managed` body `{ "managed": true \| false }` | `Employees.Summary.Write` | `Entra.Admin` | Opt a group in (members fetched at the next sync; rules and manual members allowed) or out. Dynamic / role-assignable groups cannot be managed (409). Audited |
| `PUT /api/hub/entra/rules`, `PUT /api/hub/entra/rules/{id}` | `Employees.Summary.Write` | `Entra.Admin` | Create / replace a group rule: `{ groupId, name, jobCodes, districts, stores, companies, statuses (A,L,T; default A,L), mode (add_only \| add_and_remove), enabled, notes }`; csv tokens `^[A-Za-z0-9]{1,20}$`, arrays or comma-separated, stored upper-case; the group must be managed (409). Returns the rule. Audited |
| `DELETE /api/hub/entra/rules/{id}` | `Employees.Summary.Write` | `Entra.Admin` | Delete a rule; its open proposals become `stale`. Audited |
| `POST /api/hub/entra/links` body `{ "employeeId", "userObjectId" }` | `Employees.Summary.Write` | `Entra.Admin` | Manual link (replaces the employee's current link; the employee's open proposals become `stale`). 404 when the user is not in the snapshot, 409 `user_already_linked` when another employee holds the user. Audited |
| `DELETE /api/hub/entra/links/{employeeId}` | `Employees.Summary.Write` | `Entra.Admin` | Unlink (open proposals -> `stale`); 404 when not linked. Audited |

`{id}` = UKG system employee ID (e.g. `EWLTH200NRY0`), visible in UKG page URLs.

### Birthday fields on `/api/hub/roster/contacts`
Every employee in the response has `birthMonth` and `birthDay` (numbers or `null`):
- `birthMonth` 1-12; `birthDay` 1-31, valid for the month; Feb 29 allowed.
- Both filled, or both `null` (no date of birth in UKG, or `HUB_STORE_BIRTHDAY` = `false`).
- No year, full date of birth or age is stored, logged or returned.
- Refreshed nightly (~2:15 AM Toronto); new hires appear the following morning.
- Returned on every call (same role, scope and filters); the access audit records the field names, never values.

**Rules:** every request needs the app's scope AND the user's role. Admin roles include their Read role
(`Entra.Admin` includes `Summary.Read`; it is the only role that may change anything in Entra and is granted by `deploy/02-entra-admin-role.sh`).
Direct browser sessions (signed in at the Function App URL, no client app) get `SELF_CLIENT_SCOPES`
(default `Employees.Summary.Read`; set to `none` to disable). App-only tokens (no user) are rejected on
user endpoints.

## Workforce Data Hub sync

| Function | Trigger | What it does |
|---|---|---|
| `hubSyncTimer` | Timer, 10:10 / 13:10 / 16:10 / 19:10 / 22:10 **UTC** (5:10 / 8:10 / 11:10 / 14:10 / 17:10 Toronto in winter, one hour later in summer): 10 minutes after Flexspring's runs at 5, 8, 11 and 14 Toronto time release UKG's change feed, plus a late-afternoon run that releases it itself (see below). Each run then waits 0 / 3 / 6 / 9 / 12 minutes before it calls UKG (`HUB_FEED_STAGGER_SECONDS`), so its rows in the sync history start at :10, :13, :16, :19 and :22. The monitor's `SYNC_HOURS_UTC` / `SYNC_MINUTE_UTC` must match | Intraday sync of UKG employee changes into `sqldb-hrint`. Does nothing unless `HUB_SYNC_ENABLED` = `true` |
| `hubSyncRun` | `GET/POST /api/hub/sync` | Same sync on demand (testing, catch-up). Needs role `Summary.Admin` + scope `Employees.Summary.Write`, or app role `Integration.Run`. Runs even when the timer is disabled |
| `clearviewConnectorTimer` | Timer, hourly at :30 | Drains `out.deliveries` for destination `clearview` (see [Clearview connector](#clearview-connector)). Does nothing unless `CLEARVIEW_ENABLED` = `true`. The timer is for retries, waiting deliveries and manual retries / queued events; new events do not wait for it, because the connector also runs right after every succeeded / partial intraday sync (`hubSyncTimer` / `hubSyncRun`) and nightly (`hubNightlyTimer` / `hubNightlyRun`) when enabled |
| `clearviewRun` | `GET/POST /api/hub/clearview/run` | Same drain on demand; always allowed. Same permissions as `hubSyncRun`, audited |
| `rosnetConnectorTimer` | Timer, hourly at :45 | Drains `out.deliveries` for destination `rosnet` (see [Rosnet connector](#rosnet-connector)). Does nothing unless `ROSNET_ENABLED` = `true`. Like Clearview, new events do not wait for it: every enabled connector runs right after each succeeded / partial intraday sync and nightly, each under its own lock (`run_type = delivery:<destination>`) |
| `rosnetRun` / `rosnetDiscover` | `GET/POST /api/hub/rosnet/run`, `POST /api/hub/rosnet/discover` | Drain on demand; discovery. Same permissions as `hubSyncRun`, audited |
| `entraSyncTimer` | Timer, 06:45 **UTC** daily (after the nightly) | Snapshots Entra users and groups, links them to employees and turns UKG differences into **proposals** (see [Entra sync](#entra-sync)). Does nothing unless `ENTRA_SYNC_ENABLED` = `true`. Also runs right after every succeeded / partial intraday sync when enabled. Never writes to Entra |
| `entraSyncRun` | `POST /api/hub/entra/sync` | Same run on demand; always allowed. Role `Entra.Admin` + scope `Employees.Summary.Write`, or app role `Integration.Run`; audited |

Each run: window = end of last successful run (or first backfill start) minus 2 hours → `employee-changes` → per employee,
employment details (in-scope check) + job history → one SQL transaction replacing those employees' rows → event rebuild
(if `rpt.usp_rebuild_events` exists). Runs are logged in `stage.sync_runs` (`rpt.v_sync_health`). A partial run (some employees
failed) does not advance the window, so the next run retries them.

**How UKG's change feed behaves** (measured 2026-11-25 with hourly and per-minute windows over ten days). `employee-changes`
does not show a change when it is entered. A call *releases* the changes entered since the last release, at most once every
3 hours for all callers together, and stamps them with the time of that call; the call that releases a batch does not
receive it, because its `endDate` is before the stamp. Old batches can be read again with a window at any time. Flexspring
calls the feed at 5:00, 8:00, 11:00 and 14:00 Toronto time, so those are the release times while it runs. Two consequences
in the sync: it reads the feed twice, `HUB_FEED_SECOND_READ_SECONDS` apart, so a batch its own call released is picked up in
the same run; and the timer runs 10 minutes after Flexspring instead of before it (a call 2 h 50 min after the last release
cannot release, and only reads the previous batch). The 22:10 UTC run has no Flexspring call before it and releases the
afternoon's changes itself. The limit is 3 hours almost to the second (measured 2026-11-27: a call 3 h 00 min 00 s after a
release released nothing, one 3 h 01 min 08 s after did), and Flexspring's own calls miss it on some days, after which the
hub's call is the one that releases. Runs exactly 3 hours apart fail from there: the first call lands on the limit, the
second read releases, and nothing reads that batch until the next run. So each scheduled run waits before it starts, its
position in the day times `HUB_FEED_STAGGER_SECONDS`: first calls at 10:10, 13:13, 16:16, 19:19 and 22:22 UTC, each
3 h 03 min after the one before, with or without Flexspring. Keep that step at least 75 seconds above the second-read
pause, so a run also recovers after a second read that did release. Flexspring's Rosnet integration calls the feed too,
once a day at 1:00 Toronto time. Do not call the feed by hand 3 hours or more after the last release unless you mean to release
a batch. UKG's `dateTimeCreated` on job history is Eastern local time without a zone.

### Leave of absence (status history, not job history)
UKG writes job history only for hires, terminations and rehires. A leave start or return is recorded in status history
alone, so leave events are built from `stage.leave_periods` (script 23), never from the L / A values on job-history rows.
- **Live:** every employment row the intraday and nightly syncs write carries the current status and its start date.
  Before `stage.employment_current` is overwritten, `stage.usp_capture_status` opens a period when the status is L (first
  day = status start date) and closes the open period the day before an A or T status started. A status that restarts
  with no period to explain it (a leave and its return both entered after the fact) raises the data quality issue
  `status_change_not_seen`.
- **Backfill and reconciliation:** the UKG People Analytics report *QSR Detail LOA History with prompts*, exported to .xlsx,
  converted with `provisioning/tools/loa-report-to-sql.py` (reads employee number, start and stop only; never names or the
  LOA reason) and run with `stage.usp_import_leave_periods`. `--dry-run` compares the report with the hub and writes nothing:
  the reconciliation. How the report reaches the hub on a schedule is not decided yet; for now it is exported and run by hand.
- **Events:** Leave of absence on the first day; Return from leave the day after the period ends, unless a termination falls
  inside the leave or on that day.
- **Clearview (script 24, HR decision 2026-11-16):** a leave of absence is sent as a **termination** dated the first day of
  leave, so the Clearview profile goes inactive (reason: a `termination` row with `ukg_code` `Leave` per company in
  `ref.destination_codes` when present, else the default 13078); a return from leave is sent as a **rehire** dated the day
  after the leave ends. Before any live create without an xref, the connector looks the employee up in Clearview by external
  id, then by employee number, and links them, so a return from leave (or a hire the previous integration created) is a
  rehire rather than a second import. Rosnet takes the same two leave events once `provisioning/26` has run (terminate on the
  first day of leave with the Deactivate code, rehire on return).

### Nightly job (`hubNightlyTimer`, 06:15 UTC = 2:15 AM Toronto summer / 1:15 AM winter)
1. Employment details for status A and L -> today's `stage.employment_snapshot` (Toronto date) + refresh current rows (with names)
2. Person details -> names + contact details + birth month/day (year discarded immediately) for active / on-leave staff only (everything else discarded)
3. Full refresh (employment + job history + events) for employees active in the DB but no longer A/L in UKG (missed terminations),
   A/L employees never seen, employees whose status, district, store, job or FT/PT differs from the DB (changes the intraday
   sync missed), and employees whose UKG `dateTimeChanged` differs from the stamp stored in `stage.employment_current.ukg_changed_at`
   (script 30). The last rule catches changes UKG's `employee-changes` feed never lists, mostly pay changes with nothing else
   changed: measured 2026-12-02, 15 such changes entered in November were in UKG and not in the hub, and for those the stamp
   equals the job-history row's created time to within 2 seconds. A stored stamp of NULL means not seen yet (stored, no refresh);
   `31-mark-for-refresh.sql` forces a refresh of chosen employees. The intraday sync stores the stamp too. Decided before step 1's
   rows are written; a failed refresh keeps the old row and stamp, so the next night retries it
4. `stage.employee_contact` fully replaced (leavers' contacts removed)
5. 1st of the month (Toronto): `stage.usp_purge_out_of_scope` (employment, job history, leave periods, events and crosswalk rows of
   employees terminated longer ago than the lookback)
6. No successful intraday sync in 24h -> logs `[hub-sync] failed: ...` (picked up by the App Insights alert)

### Contact details (sensitive tier)
Personal email, work email, work phone, company phone in `stage.employee_contact`, active / on-leave staff only.
Emails are classified by domain: `HUB_WORK_EMAIL_DOMAINS` = work, anything else = personal. Confirm fields with `ukg-contact-fields.ps1`.

Birth month and day (`birth_month`, `birth_day`, tinyint, both or neither; columns and check constraint added by
`provisioning/09-birthday.sql`) are set by the nightly job from UKG `dateOfBirth`; the year is never stored.
The intraday sync has no date of birth: it never changes these columns and leaves new employees' birthdays empty until the
next nightly run. Set `HUB_STORE_BIRTHDAY` = `false` to stop storing them (cleared at the next nightly run).

## Settings

| Setting | Purpose | Azure value |
|---|---|---|
| `UKG_BASE_URL` / `UKG_USERNAME` / `UKG_PASSWORD` / `UKG_CUSTOMER_API_KEY` | UKG connection | Key Vault references |
| `AUDIT_STORAGE_ACCOUNT` | Storage account for the audit table | `sthrintprodcc` (**required** — sensitive endpoint returns 503 without it) |
| `AUDIT_TABLE` | Audit table name | `AccessAudit` (created automatically) |
| `SELF_CLIENT_SCOPES` | Scopes for direct browser sessions | unset (= summary) or `none` |
| `ALLOWED_CLIENT_IDS` | Optional extra allow-list of client app IDs | unset, or comma-separated client IDs |
| `HUB_SQL_SERVER` | Hub SQL server | `sql-qsr-prod-cc.database.windows.net` |
| `HUB_SQL_DATABASE` | Hub database | `sqldb-hrint` |
| `HUB_LOOKBACK_MONTHS` | Scope for terminated employees | `24` |
| `HUB_FEED_SECOND_READ_SECONDS` | Pause between the two reads of UKG's change feed in an intraday sync; `0` = one read, at most 300 | default `90` |
| `HUB_FEED_STAGGER_SECONDS` | Wait before a scheduled intraday sync calls UKG's change feed, per position in the day (none for the first run, then 1x, 2x, 3x, 4x); `0` = no wait, at most 300. Keep it at least 75 s above `HUB_FEED_SECOND_READ_SECONDS`. The manual run does not wait | default `180` |
| `HUB_SYNC_ENABLED` | Kill switch for the scheduled intraday sync AND the nightly job | `false` until the backfill finishes, then `true` |
| `HUB_WORK_EMAIL_DOMAINS` | Domains treated as work email | `qsrgroup.ca` (default) |
| `HUB_EMAIL_FIELDS` | UKG fields scanned for emails | default `emailAddress,alternateEmailAddress,emailAddressAlternate` |
| `HUB_WORK_PHONE_FIELDS` | UKG fields for work phone (priority order) | default `workPhone,workPhoneNumber` |
| `HUB_COMPANY_PHONE_FIELDS` | UKG field(s) for company phone | empty until confirmed |
| `HUB_STORE_BIRTHDAY` | Store birth month + day (no year) for `/api/hub/roster/contacts` | unset (= `true`); `false` clears birthdays at the next nightly run |
| `CLEARVIEW_BASE_URL` | Clearview Connect API base | default `https://api.clearviewconnect.com`; UAT `https://api-uat-cv-api-marketplace.azurewebsites.net` |
| `CLEARVIEW_AUTH_MODE` | `oauth` (self-service API connection, OAuth2 client credentials) or `key` (the partner model: `authorizationKey` query parameter, what Flexspring uses) | default `oauth` |
| `CLEARVIEW_TOKEN_URL`, `CLEARVIEW_SCOPE` | OAuth mode: the Access Token URL and Scope shown on the Clearview Connections page | from Clearview; scope optional |
| `CLEARVIEW_CLIENT_ID_SWN6T`, `CLEARVIEW_CLIENT_SECRET_SWN6T`, `CLEARVIEW_CLIENT_ID_SWNGK`, `CLEARVIEW_CLIENT_SECRET_SWNGK` | OAuth mode: client id and secret per UKG company (one Clearview organization each). Secrets expire after 24 months | secrets as Key Vault references. Unset, blank or an unresolved reference (`@Microsoft.KeyVault(` still literal) = missing: that company runs as shadow, nothing is sent |
| `CLEARVIEW_SECRET_EXPIRES_SWN6T`, `CLEARVIEW_SECRET_EXPIRES_SWNGK` | Optional, set by hand from the Clearview page: when each OAuth secret expires (ISO date). Diagnostics warns 60 days ahead and once past | e.g. `2028-11-02` |
| `CLEARVIEW_AUTH_KEY_SWN6T`, `CLEARVIEW_AUTH_KEY_SWNGK` | Key mode only: Clearview `authorizationKey` per UKG company | Key Vault references; same missing rule as above |
| `CLEARVIEW_ENABLED` | Timer + after-sync / after-nightly runs, **and the only switch that lets any code path call Clearview** (billing starts at the first call). Off: manual `/api/hub/clearview/run` still works but every store runs as shadow, `discover` answers 409, the diagnostics probe is skipped | `false` until a deliberate first `discover` |
| `CLEARVIEW_LIVE_ENABLED` | Kill switch: `false` = every store behaves as shadow, even stores set to `live` | `false` until the phase 5 pilot |
| `CLEARVIEW_COMPANIES` | UKG companies sent to Clearview | default `SWN6T,SWNGK` (`M9WOJ` events become `review`, any other company `skipped`) |
| `CLEARVIEW_EXCLUDED_JOBS` | UKG job codes never sent | default `MM` |
| `CLEARVIEW_TERMINATION_REASON_ID` | Clearview termination reason used unless `ref.destination_codes` maps the category | default `13078` (what Flexspring sends for every termination) |
| `CLEARVIEW_MAX_PER_RUN` | Deliveries claimed per run | default `200` |
| `CLEARVIEW_WAITING_ALERT_DAYS` | Days after a sent import before `[delivery] waiting` is logged for an employee Payroll has not added | default `5` |
| `CLEARVIEW_TIMEOUT_MS` | Clearview call timeout | default `20000` |
| `HUB_SHADOW_RETENTION_DAYS` | Days masked payload copies (shadow and live) are kept in `out.shadow_payloads` | default `30` |
| `ROSNET_BASE_URL`, `ROSNET_TOKEN_URL` | Rosnet EDT API base and token endpoint. No default. Production: `https://wfmt-api.rosnet.com` and `https://iam.rosnet.com/connect/token`. The sandbox pair (`wfmt-api.rosnetqa.com`, `iam.rosnetqa.com`) is for local testing with synthetic data only: **in Azure a sandbox host is never called** | unset until production credentials exist |
| `ROSNET_CLIENT_ID`, `ROSNET_CLIENT_SECRET` | The one OAuth2 client for the company (`ROSNET_CLIENT_SECRET` as a Key Vault reference to `rosnet-client-secret`). Without all four settings nothing calls Rosnet and every store runs as shadow | unset until production credentials exist |
| `ROSNET_SECRET_EXPIRES` | Optional ISO date, set by hand: Diagnostics warns 60 days before | unset |
| `ROSNET_ENABLED` | Timer + after-sync / after-nightly runs. Off: manual `/api/hub/rosnet/run` still works. Rosnet does not bill per call, so this is not a billing guard: **credentials** decide whether Rosnet is called | `false` until scripts 25 and 26 have run |
| `ROSNET_LIVE_ENABLED` | Kill switch: `false` = every store behaves as shadow, even stores set to `live` | `false` until the pilot |
| `ROSNET_COMPANIES`, `ROSNET_CLIENT_CODE` | UKG companies sent to Rosnet; Rosnet client code | defaults `SWN1U`, `QUICKWEN` |
| `ROSNET_TERM_CODE` | Termination code when `ref.destination_codes` has neither the category nor a `Default` row | default `1` |
| `ROSNET_SEND_SIN` | `true` sends the real SIN; otherwise `ssn` is sent as null, which Rosnet accepts | default `false` |
| `ROSNET_SCOPE`, `ROSNET_API_VERSION`, `ROSNET_USER_AGENT` | OAuth scope, API version, and the User-Agent sent on every request (Rosnet's Cloudflare zone challenges requests without a descriptive one) | defaults `wfm.write`, `1.0`, `QUICKWEN-UKG-EDT-Integration/1.0` |
| `ROSNET_MAX_PER_RUN`, `ROSNET_TIMEOUT_MS` | Deliveries per run (a live one takes 5 to 15 s) and the call timeout (Rosnet writes took up to 27 s in the sandbox) | defaults `60`, `90000` |
| `ENTRA_SYNC_ENABLED` | Timer + after-sync Entra runs (snapshot, link, compare: proposals only). Manual `POST /api/hub/entra/sync` always works | `false` until `deploy/01-entra-graph-permissions.sh` has run and scripts 18-20 are in place, then `true` |
| `ENTRA_WRITE_ENABLED` | Kill switch for **every** Graph write (apply, manual group members). Off: accept still records, apply and members answer 409 `writes_disabled` | `false` until the first proposals have been reviewed, then `true` |
| `ENTRA_ACCOUNT_DOMAINS` | Account domains whose Entra users are snapshotted and matched to work emails | default `qsrgroup.ca` |
| `ENTRA_GRAPH_BASE` | Microsoft Graph base URL | default `https://graph.microsoft.com/v1.0` |
| `ENTRA_HEAD_OFFICE_CITY` | `officeLocation` for head office staff (department `Head Office`) | unset = their `officeLocation` is left alone |
| `ENTRA_MAX_DECIDE` | Max ids per `proposals/decide` and per manual group member call | default `200` |
| `ALLOW_LOCAL_NO_AUTH`, `LOCAL_ROLES`, `LOCAL_SCOPES` | Local testing without sign-in | **never set in Azure** (ignored there anyway) |

## Audit log

Sensitive reads, SIN reveals, and writes (store mode, delivery retry / resolve, Clearview run / discover, every Entra action: sync, accept / reject / withdraw / reconsider / apply,
group members, managed flag, rules, links) are recorded in Table Storage `AccessAudit`:
who, which app, which employee, which **field names**, action, outcome, time — never values.
Partition = `yyyyMM`; rows sort newest first. If the audit write fails, **no data is returned**.

## Local run

1. `npm install`
2. Copy `local.settings.example.json` → `local.settings.json`; fill in UKG values.
3. To test the sensitive endpoint locally, set `LOCAL_ROLES` = `Summary.Read,Sensitive.Admin` and
   `LOCAL_SCOPES` = `Employees.Summary.Read,Employees.Sensitive.Read,Employees.Sensitive.Reveal`.
   Audit records print to the console locally.
4. `npm start` → `http://localhost:7071/api/me`

## Tests

`npm run build`, then `node test/run-all.js` (mocked SQL / UKG / audit; no network, no real data).

## Database scripts (`provisioning/`)

Run manually in the Azure portal Query editor on `sqldb-hrint`; each is safe to re-run.

| Script | What it does |
|---|---|
| `09-birthday.sql` | Adds `birth_month` / `birth_day` + check constraint `stage.ck_contact_birthday` to `stage.employee_contact` |
| `10-workforce-event-key.sql` | Adds `event_key` (stable SHA-256 key, unique) to `rpt.workforce_events`, indexes for the event rebuild, and an `event_id` sequence if it is not an identity |
| `11-usp-rebuild-events.sql` | Creates `rpt.usp_rebuild_events` (event rules are in its header). Once it exists, every sync calls it; build the history once with `EXEC rpt.usp_rebuild_events @employee_ids = NULL`. A new event entered in UKG more than `@history_days` days ago (default 60) is history and is not queued for any destination: an employee terminated more than 24 months ago is purged from the hub and comes back with the whole job history when rehired. Such an event shows on the monitor's Changes page with no delivery and can be queued by hand there (`POST /api/hub/events/queue`). `@history_days = 0` queues every new event |
| `12-check-rebuild-events.sql` | Dry run of the full build, rolled back: events by rule and type, and a second run that must change nothing |

| `13-delivery-tables.sql` | Delivery design tables: `ref.destination_events` (seeded), `ref.destination_codes`, `ref.store_modes` (no row = off), `out.deliveries`, `out.last_sent`, `out.shadow_payloads`, `xref.employees` (never purged) |
| `14-check-deliveries.sql` | Dry run of the delivery queue for one store in shadow, rolled back; a second rebuild must queue nothing. Calls the rebuild with `@history_days = 0`, so the store's whole history queues |
| `15-admin-endpoint-grants.sql` | Grants the Function App user INSERT/UPDATE on `ref.store_modes` and UPDATE on `out.deliveries` for the admin endpoints (store mode, retry, resolve). Without it they return 503 |
| `16-connector-grants-and-columns.sql` | Clearview connector: grants to `mi-func-hrint` on `out.last_sent`, `out.shadow_payloads`, `xref.employees`, `ref.destination_codes`, `stage.sync_runs` and SELECT on the tables it reads; adds `out.deliveries.response_ref`, the `waiting` / `skipped` statuses, `ref.destination_codes.destination_id`, the `category` / `company` code types and the `company` column (primary key becomes destination, code_type, company, ukg_code). Run before the first connector run; the Diagnostics tab's grants check lists what is missing |
| `17-destination-codes-clearview.sql` | Re-runnable MERGE template for the job / termination / category / company pairs a person decides, one row per organization (`company` = `SWN6T` or `SWNGK`; empty = shared). Fill its VALUES block from the `discover` report (stores are paired automatically by `discover`, not here) |
| `18-ref-stores.sql` | `ref.stores`: store names, brands, districts, cities (filled from the store CSV) for the monitor directory and the Entra department / officeLocation |
| `19-directory-view.sql` | `rpt.v_directory`: one row per employee with store name and city, job title and **work email** (the only contact column; personal details stay out of reach of the monitor) |
| `20-entra-tables.sql` | Schema `entra`: `users`, `groups`, `group_members` (snapshot), `links`, `link_issues`, `rules`, `proposals`, `rejections`, `sync_runs`; grants the Function App user the schema plus SELECT on `ref.stores`, `rpt.v_directory` and `rpt.workforce_events`. Run after 18 and 19 and before the first Entra sync; the Diagnostics tab's entra row reports these objects and grants (skipped until they exist) |

| `23-leave-periods.sql` | `stage.leave_periods` (leave of absence periods from UKG status history, dates only), `stage.usp_capture_status` (called by the syncs), `stage.usp_import_leave_periods` (LOA report load, `@dry_run = 1` to reconcile) and the purge updated to remove periods. Run before the updated 11; see [Leave of absence](#leave-of-absence-status-history-not-job-history) |
| `25-destination-codes-rosnet.sql` | Rosnet code pairs: 36 W stores to location numbers, UKG jobs to Aloha job codes (the Flexspring lookup; `GMIT` = 650 like `GM`, HR decision 2026-11-18), termination categories to Rosnet termination codes (code 1 for everything, transfers included: HR decision 2026-11-18). Safe to rerun |
| `26-rosnet-events.sql` | Event types Rosnet takes beyond script 13: `Pay change` (pay), `Leave of absence` (terminate), `Return from leave` (create), `Cross-company transfer out` (terminate) |
| `28-entered-time-utc.sql` | Run after re-running the updated `11-usp-rebuild-events.sql`. UKG gives `dateTimeCreated` in Eastern local time with no zone; the procedure now converts it to UTC for `entered_utc`, and this script corrects the events built before (recomputed from `stage.job_history`, so a second run changes nothing). Queues no deliveries |
| `27-profile-changes.sql` | Name and email changes of existing employees: `stage.profile_changes` (dates only), `stage.usp_capture_profile` (called by the syncs before employment and contacts are overwritten), the two event types `Name change` and `Email change` for both destinations as action `update`, grants. Run it, then rerun the updated `11-usp-rebuild-events.sql` (step 3c builds the events). Until then the syncs skip the capture |
| `29-check-history-rule.sql` | Run after re-running the updated `11-usp-rebuild-events.sql`. Part 1, rolled back: deletes and rebuilds the events of one employee who came back with old history (`@employee_number`, default `107193`) and lists which were queued (only changes entered in the last 60 days may be). Part 2, read-only: events the rule kept out of the queue since the procedure was last changed. Changes nothing |
| `30-ukg-changed-at.sql` | Adds `stage.employment_current.ukg_changed_at` (UKG `dateTimeChanged` of the employment record, Eastern local as given). The nightly refreshes an employee whose stamp differs from the stored one (see the nightly job, step 3). The app works with or without the column and starts using it at its next run; no grants needed (the table grants cover it). Safe to rerun |
| `31-mark-for-refresh.sql` | Forces a full refresh of chosen employees at the next nightly: sets their stored stamp to 2000-01-01 (`@employee_numbers`, comma list, empty as written = nothing marked) and lists what it marked. Deliveries for anything new follow store mode and the 60-day history rule |
| `32-purge-crosswalk.sql` | The monthly purge also deletes the purged employees' `xref.employees` rows (same procedure as in script 23 plus one line; script 23 carries the line too). Then clears the rows the 2026-12-01 purge left behind, only if their number equals `@expected` (37) and none has a delivery; otherwise it stops and deletes nothing. Clears the monitor's "Crosswalk IDs belong to known employees" warning |
| `33-resend-skipped-hires.sql` | One-off for the import fault of 2026-12-07 to 12-09: sets the new hire deliveries marked sent with the note "already in Clearview staging (Approved)" back to pending and removes their `out.last_sent` import record, so the next Clearview run sends them. **Deploy the fixed app first.** Lists what it queues; stops at more than `@max` (15); safe to rerun and safe when the hire was meanwhile entered by hand (the connector finds the employee and sends nothing) |
| `tools/loa-report-to-sql.py` | Converts the LOA History report export (.xlsx) into an `EXEC stage.usp_import_leave_periods` script holding employee numbers and dates only. `python -I loa-report-to-sql.py report.xlsx out.sql [--dry-run] [--no-rebuild]` |

Leave rollout, in one sitting away from :05 past 10/14/18/22 UTC: run 23, then the updated 11, then a dry-run of the
converted report (review the differences), then the load, then `EXEC rpt.usp_rebuild_events @employee_ids = NULL` once so
the old job-history leave events are removed for everyone. Run the report with LOA Start Date from Jan 2020 so leaves
running at the Aug 2023 UKG go-live are included.

13 and 14 have no comments: the portal Query editor rejected them with "Missing end comment mark". The design they implement
is in the plan doc (Delivery design); 14 switches one store (`@store`, default `T00037`) to shadow for `@destination` inside a
rolled-back transaction, deletes and rebuilds that store's employees' events so they queue as new, and must queue nothing on
a second rebuild.

Run 10, 11, 12 in order, review 12's result, then run the full build. Run 13 before re-running 11 (11 queues deliveries
once 13's tables exist; with every store off it queues nothing). Connectors and the delivery queue use `event_key`, never `event_id`.

`schema/` holds the database exported as JSON (views and procedures in `modules.json`, columns and primary keys in `columns.json`);
`checks/` holds dated query results.

## Clearview connector

Phase 4 of the Flexspring replacement: `src/shared/delivery.ts` (generic runner over `out.deliveries`, reused by Rosnet in
phase 6), `src/shared/deliveryStore.ts` (SQL), `src/shared/clearview/` (`client`, pure `mapper`, `connector`, `discover`),
`src/shared/connectors.ts` (wiring) and `src/functions/clearviewConnector.ts` (timer + endpoints). Design: plan doc, "Phase 4".

**Each run** (hourly timer, after each successful intraday sync or nightly, or `/api/hub/clearview/run`): lock via `stage.sync_runs`
(`run_type = delivery:<destination>`, e.g. `delivery:clearview`: one lock per destination, so a second connector never makes
the first skip its run) → claim up to `CLEARVIEW_MAX_PER_RUN` due `pending` / `failed` / `waiting` rows, skipping employees that have a
blocking row (`dead`, or `failed` / `waiting` not yet due), ordered per employee by effective date then
create < job < store < pay < update < terminate → per delivery: re-read the store's mode (`off` → `skipped`), read what the action
needs from UKG at send time (person details for an import, pay for import / rehire / pay change), build the Clearview call
sequence (the pure mapper), hash it → shadow or live (below) → afterwards `resolveCreated` (imports Payroll has added get their
`xref`), purge shadow payloads older than `HUB_SHADOW_RETENTION_DAYS`, and log
`[delivery] queue: destination=clearview pending=N oldest_pending_minutes=M`.

**Shadow vs live.** A delivery is sent only when its store is `live` in `ref.store_modes` **and** `CLEARVIEW_LIVE_ENABLED` = `true`
**and** the employee's company has a key; otherwise it runs as shadow (one warning per run says why). Shadow builds the exact
request, stores a masked copy in `out.shadow_payloads` (DOB `****-**-**`, SIN `*********`, email `***@***`, pay `***`; Clearview ids it would look
up appear as `$lookup:…`) and marks the delivery `shadow`, so unmapped codes, missing SINs and bad dates surface before anything is
sent. Live stores the same masked copy first (marked `live`, so the monitor shows what was built whatever the outcome), checks the payload hash against `out.last_sent` (`unchanged` when equal), GETs before every write (an assignment, job or
termination that is already there is not sent twice), sends, then records `last_sent`, `response_ref` and any Clearview id learned
on the way in `xref.employees`. **`sent` means the hub made the change.** When the GET shows Clearview already had it (already
terminated on that date, already active, pay row or job or assignment already there, import already awaiting approval) nothing is
written and the delivery is `unchanged`, with the reason as its note (since 2026-12-09; before that these showed as `sent`).

**The stored Clearview id is checked first** (live only, `verifyXref`). `xref.employees` has one row per employee, not per
company, so for someone with records in both Tim Hortons companies it can hold the other organization's id, which this
organization answers with 404 (delivery 840; 38 active employees on 2026-12-08). The connector reads the employee under the stored
id; on a 404, or when that record carries another employee number, it looks the employee up in the delivery's organization by UKG
id and by employee number and stores the id it finds. Not there at all: the delivery goes on without an id (a create is an import,
anything else is `waiting`) and the stored row is left for the other organization. The row then follows whichever organization
was sent to last, at the cost of one extra lookup; a company column in the key would end that.

**Statuses.** Besides the existing ones: `waiting` = the employee is not in Clearview yet (import not approved by Payroll, or an
employee Flexspring never created); retried hourly without counting an attempt, alerted as `[delivery] waiting: …` after
`CLEARVIEW_WAITING_ALERT_DAYS`. `skipped` = out of scope at send time (store off, company or job not sent, OPS). Transient failures
(network, timeout, 429, 5xx) retry after 5 min, 30 min, 2 h, 12 h (the earliest a retry is due; it is picked up by the next run, so with the hourly timer within the hour), then `dead` (`[delivery] dead: destination=clearview
delivery_id=… employee=… attempts=5`); 400 / 422 and mapping or validation errors are `dead` at once with Clearview's message in
`last_error` (never values); 401 / 403 abort the run and leave every row untouched. A failed, waiting or dead delivery holds that
employee's later ones until it is retried or resolved (`POST /api/hub/deliveries/{id}/resolve` closes a `dead` one too). A claim
also marks `superseded` any pending / failed / waiting row that a newer version of the same event has replaced (the event rebuild
does this for pending and failed, never for waiting). Transfers to a non-store (OPS, FIN …) and `M9WOJ` events become `review`.

**Per action.** `create` is an **import** (`POST /employee/import` into Clearview's staging area, Flexspring's proven minimum plus
`preferredFirstName` and `externalId` = UKG employee ID; Payroll adds the employee, no `xref` until then) when Clearview has no
record of the employee, and a **rehire** (`PUT /employeeStatus/{id}/rehire`) when it has (`xref` present), whatever the event type.
Before the import the connector looks for the employee by UKG id and by employee number (found: nothing imported) and asks for
the import status of the number: only `AwaitingApproval` means it is already in the staging area. **`Approved` proves nothing**:
Clearview answers it for most numbers nobody ever imported (5000, 987654 ... in both organizations, 2026-12-08). Taking it as
"already imported" marked six hires sent that never reached Clearview (2026-12-07 to 12-09; `33-resend-skipped-hires.sql`).
`terminate` sends `{terminationDate, terminationReasonId}` (reason 13078 unless the category is mapped). A termination dated on
or before the hire or last rehire date Clearview holds is not sent: Clearview refuses it ("The termination date cannot precede
the hire date"; delivery 876, a rehire in Clearview that UKG does not have, and delivery 900, hired and ended the same day), so
the delivery becomes `review` with both dates for a person to settle. `store` adds the store
assignment, on a store transfer ends only the open assignment of the store the employee left (`from_store`; other open assignments
stay, a missing one is a warning) the day before. It never changes the reporting store: Clearview has no call for that on an
active employee (only the import and a rehire set it; `Employee.EmployeeUpdate` does not carry it and `PATCH /employee` refused it
live), so the connector reads it afterwards and, when it is still the old store, says so on the delivery for someone to change it
in Clearview.
`job` promotes the target job (or adds it at the current primary rate and pay type, `salaryHours` 40 when salaried) and demotes
the old primary. `pay` posts
the flat v2 body `{effectiveDate, payTypeCode, payRate, salaryHours}` on the primary job. `update` patches the employee category
(`FullTime` / `PartTime`) or the names and email. Clearview documents the field names of `Employee.EmployeeUpdate` for this
(its swagger is public at `/swagger/v2/swagger.json`), but live it refused the documented `empCatCode` as an unknown path
(delivery 810, 2026-12-03) and accepted `employeeCategoryCode` on every update since, so that name is sent first. A patch refused
as an unknown path is sent again with the other spellings (`empCatCode`, then `/payAndBenefitInformation/employeeCategoryCode`;
for the names and email `/standardInformation/firstName` and so on). A
refused patch changes nothing; the delivery note records which spelling Clearview accepted, and the delivery is dead when none is.
Which names the PATCH really takes is a question open with Clearview.

**Mapping discovery.** Codes live in `ref.destination_codes` (`destination_code` = what Clearview calls it, `destination_id` = its
internal id, `company` = the UKG company whose Clearview organization the row belongs to, empty = shared). Job codes, job ids and
termination reason ids differ per organization, so those rows are per company; stores and the company rows are shared. The mapper
looks up the employee's company first, then the shared row. `POST /api/hub/clearview/discover` reads every organization and pairs stores automatically on **`tdlNumber`**: the hub
store code's digits (`T22446` → `22446`) equal the TDL number without its leading 1 (`122446`); the UKG code is never turned into
a Clearview number by rule, because UKG could not hold six digits. Paired stores and the `company` → `organizationId` rows are
written; jobs (`jobCode`, org `jobId`, name) and termination reasons are listed for a person to pair in `provisioning/17`; unpaired
hub and Clearview stores and mappings Clearview no longer knows are reported. `?what=employees` seeds `xref.employees` from
Clearview's employee list by employee number, with the last name as a folded sanity check (Flexspring never set `externalId`). The Diagnostics tab's
`destinations[0]` shows enabled / live / credentials, a timed `GET /organization/stores` (skipped without keys), the queue counts
and how many codes of each type are mapped.

**Authentication: two organizations, one credential each.** Clearview holds two organizations (store 2462: organizationId 18,
employerCode O01189; store 6105: organizationId 1690, employerCode STIS). Self-service "API Connections" (Clearview Admin →
Connections) issue **OAuth2 client credentials** per organization: an OAuth Client ID, a Scope, the API base URL, an Access Token
URL and OAuth Secrets that expire after 24 months. That is `CLEARVIEW_AUTH_MODE = oauth` (default): the client fetches a bearer
token per organization with the client-credentials grant, caches it until expiry minus 60 s, refreshes it once on a 401 and then
fails. The `authorizationKey` query parameter in the v2 spec is the *partner* model Flexspring uses; `CLEARVIEW_AUTH_MODE = key`
keeps it available. The client picks the organization's credential from the employee's company at send time; which company is
which organization is confirmed by `discover` (the company row's notes carry the employer code).

**Billing.** Every Clearview API connection costs USD per active store per month from its **first API call** after activation
(no partial months), per organization. So nothing in hrint-api calls Clearview unless `CLEARVIEW_ENABLED` is `true`: the client
is built without credentials (every run is shadow), `discover` answers 409 and the diagnostics probe reports
`skipped: connector disabled; first call starts billing`. The first call should be a deliberate `discover`; the client logs
`[clearview] first call this process org=<company>` once per organization per process and nothing else.

**Three self-service products**, each a separate subscription per organization (the two write products are mandatory; the read
product is what the connector uses for existing employees and ID resolution):

| Product | Fee (per active store / month) | Endpoints the connector uses |
|---|---|---|
| Post New Hires to CLEARVIEW | USD 3 | `POST /employee/import`, `GET /employee/import/{n}/status`, `GET /organization/stores`, `GET /store/{id}`, `GET /job`, `GET /organization/filecontrol` (the import and all of discovery) |
| Post Updates to Existing Employees | USD 3 | `PATCH /employee/{id}`, `POST /employeeStatus/{id}/terminate`, `PUT …/terminate`, `POST /employeeStoreAssignment/{id}`, `PUT …/assignment/{aid}`, `POST /employeeJob/{id}/job`, `PUT …/job/{jobId}`, `POST …/pay`, `PUT …/pay/{payId}`. **`PUT /employeeStatus/{id}/rehire` is in neither guide: confirm it is covered by Post Updates** (rehire stays implemented) |
| Get Employees from CLEARVIEW | USD 5 | `GET /employee/externalId/…`, `GET /employee/employeeNumber/…`, `GET /employee/{id}`, `GET /organization/employees` (xref seeding and ID resolution), `GET /employeeJob/{id}` (current primary job and rate before job / pay changes), `GET /employeeStoreAssignment/{id}` (assignment to end on a transfer), `GET /terminationReason` |

Every read in the third row goes through one seam, `ClearviewReads` in `src/shared/clearview/connector.ts` (`ClearviewApiReads`
over the API today), so the read product can be dropped later by tracking `jobId` / `assignmentId` in `xref` ourselves and
replacing that one class; the write calls and the New Hires lookups stay as they are.

**To confirm in UAT before live** (the shadow build makes none of these a blocker):
1. The import flow: does `externalId` survive Import → Payroll adding the employee, and is our employee number kept as
   `employeeNumber`? (Decides how created ids resolve; the fallback is employee number, last name noted only.) The rehire body uses
   `jobs[{jobId, payTypeCode, payRate, primaryJob, salaryHours}]` and `storeAssignments[{storeId, employeeNameOnRegister,
   employeeIdOnRegister}]` as Clearview documents; confirm with one UAT rehire.
2. Reporting store on a transfer: answered 2026-12-07, it is not changeable through the API (see `store` above). To ask Clearview:
   how should an integration change it, and which path names does `PATCH /employee/{id}` take?
3. Required attributes and category codes: `filecontrol?requiredAttributesOnly=true` per organization (listed by `discover`),
   `employeeCategoryCode` for F / P (the `category` code type is reserved and not sent yet), one UAT pay call to confirm the flat
   `yyyy-MM-dd` body fixes Flexspring's 400.

Tests: `test/clearview-mapper.test.js` (fixtures in `test/fixtures/clearview/`, one per operation), `test/delivery.test.js`,
`test/clearview-connector.test.js`, `test/clearview-function.test.js`; mocks only.

## Rosnet connector

Phase 6 of the Flexspring replacement: the second destination on the same delivery runner. `src/shared/rosnet/` (`client`,
pure `mapper`, `connector`, `discover`), wired in `src/shared/connectors.ts`, functions in `src/functions/rosnetConnector.ts`.
Rosnet's Employee Data Transfer (EDT) API relays to NCR HR Bridge and Aloha CFC for company `SWN1U` (Wendy's, stores
`W0####`, location number = the digits). Vendor guides: `Employee Data Transfer API Guide V3.0` in the parent folder.

**What differs from Clearview**

| Topic | Rosnet |
|---|---|
| Environments | Sandbox (`wfmt-api.rosnetqa.com`, `iam.rosnetqa.com`) and production (`wfmt-api.rosnet.com`, `iam.rosnet.com`). The sandbox only ever sees one synthetic employee; the deployed app never calls it |
| Transport | Plain node `https` with a descriptive `User-Agent` on every request. Rosnet's Cloudflare zone challenges requests without one and challenges `fetch` even with it. `Accept: application/json` always (two endpoints answer 406 otherwise) |
| Ids | We supply both: `posProvider_EmployeeUID` = UKG employee id, `payrollProvider_EmployeeUID` = UKG employee number (numeric, 9 digits at most). Aloha assigns the POS number, a different one at every location. `xref.employees` keeps all three (`external_id`, `payroll_id`, `pos_id`) |
| Scope of a call | One location. Every operation starts with `GET /Employee/getEmployee/{uid}/{location}` (the Aloha record) and that state picks the call |
| New hire | No staging: `addEmployee` creates the profile. No `waiting`, no `resolveCreated` |
| SIN | Not sent (`ssn` null) unless `ROSNET_SEND_SIN` = `true` |
| Timing | HR Bridge applies writes asynchronously (seconds to a minute; a profile appears before its jobs). Nothing is verified by reading back; a job or pay change for a profile that has not landed yet is retried |

**Operations**

| Hub action (event types) | Rosnet call, decided at send time |
|---|---|
| create (New hire, Rehire, Cross-company transfer in, Return from leave) | active at the location: nothing. Terminated profile there: `rehireEmployee` (same location). No profile there: `addEmployee`, also when a terminated profile exists at another store (`rehireEmployee` into a different location is never sent: see below) |
| terminate (Termination, Hired but never worked, Administrative termination, Leave of absence, Cross-company transfer out) | `terminateEmployee` with the termination code of the category (`ref.destination_codes`, then the `Default` row, then `ROSNET_TERM_CODE`). Already terminated: nothing |
| store (Store transfer, Temporary transfer) | `transferEmployee` (adds at the new location, terminates at the old one with the Transfer code), then the email at the new location once Aloha shows the profile there (`updateEmployeeInfo` answers 400 before that). Terminated profile at the new location: rehire there and terminate the old one. `borrowEmployee` is not used |
| job (Promotion, Demotion, Job change) | `addJob` for the new code when it is missing, then `removeJob` for the old one when it is still on file. Two UKG jobs with the same Aloha code: only the rate is brought in line (`modifyJob`) |
| pay (Pay change) | `modifyJob` with the hourly rate, unless `POST /PayRate` already shows it |
| update (Name change, Email change) | `updateEmployeeInfo` at the employee's store with the first name, last name and email as UKG holds them now. Found by UID only; terminated there: nothing; no profile yet: retried. Clearview gets the same two events as one `PATCH /employee/{id}` (first, last and preferred name, email) |

A repeat that Rosnet refuses as already existing (error 2500) or already active (2000) counts as sent. Failures: 401, 403 or
a Cloudflare challenge abort the run with the rows untouched; a 400 is dead with Rosnet's message (its body is a JSON string
holding `{"errorCode", "errorMessage"}`); network errors, timeouts, 429 and 5xx retry on the usual schedule.

No profile is a 200 with an empty list (`POST /PayRate`: 204 with no body), never an error, so a 400 on a lookup is a failure
and is never read as "no profile". A 200 on a write means accepted, not applied: in the sandbox `rehireEmployee` into a different
location was tried three times (2026-11-17, with and without a profile at the target): one refusal, two answers of 200, and
no change in Aloha. The connector therefore never sends it: a terminated profile at the target is rehired in place and a
store without a profile gets `addEmployee`. A write that does not land only shows when a later change for the employee
keeps retrying.

**Going live**

1. Run `provisioning/25` and `26` in the portal. Deploy with `ROSNET_ENABLED=true`, `ROSNET_LIVE_ENABLED=false` and no Rosnet
   credentials: shadow runs make no Rosnet call. Set W stores to `shadow` in the monitor and review the payloads with HR
   (job and termination code proposals in script 25).
2. Production credentials: check them read-only with `rosnet-smoke-test.ps1 -Environment Production` (parent folder), store
   the secret in `kv-hrint-prod-cc` as `rosnet-client-secret`, set the four settings, then
   `POST /api/hub/rosnet/discover?what=codes` and `?what=employees`.
3. One W store `live` with `ROSNET_LIVE_ENABLED=true`, then the rest when Flexspring's Rosnet feed is switched off.

Sandbox tools (synthetic employee only): `rosnet-smoke-test.ps1`, `rosnet-sandbox-probe.ps1`,
`rosnet-sandbox-write-test.ps1`, `rosnet-sandbox-followup-test.ps1` in the parent folder, and
`node tools/rosnet-sandbox-harness.js [--write]`, which drives this connector's own code against the sandbox.
Tests: `test/rosnet.test.js` (response shapes from the sandbox in `test/fixtures/rosnet/sandbox-shapes.json`).

## Entra sync

Keeps Entra ID in step with UKG for everyone with a `qsrgroup.ca` work email, **without pushing anything automatically**: the sync
(`src/shared/entra/`: `snapshot`, `link`, pure `compare`, `apply`, `store`, `sync`, `runner`; `src/shared/graph.ts`; `src/functions/entraSync.ts`,
`entraAdmin.ts`) only writes *proposals* to the hub database; an `Entra.Admin` accepts, rejects or applies them from the monitor, and every
Graph write happens through this Function App's managed identity, audited before it runs, and only while `ENTRA_WRITE_ENABLED` = `true`.

**Each run** (06:45 UTC timer, after each successful intraday sync, or `POST /api/hub/entra/sync`; locked through `entra.sync_runs` for 30 min):
1. **Snapshot**: Graph `GET /users` per `ENTRA_ACCOUNT_DOMAINS` (`endsWith` filter on UPN and mail, `ConsistencyLevel: eventual`, guests dropped) ->
   `entra.users` (users that drop out of the listing get `missing_since_utc`); `GET /groups` -> `entra.groups`; members of **managed** groups only ->
   `entra.group_members`. `onPremisesSyncEnabled` is snapshotted even though accounts are cloud-only: such users get `blocked` proposals.
2. **Link**: `lower(work_email)` from `rpt.v_directory` = `lower(upn)` or `lower(mail)` -> `entra.links` (`matched_email`). Links persist: the hub
   purges work emails at termination, so the link is the only key afterwards. Manual links (`POST /api/hub/entra/links`) always win. Problems go to
   `entra.link_issues`, rebuilt each run: `duplicate_email` (two employees one email, one email two users, or the user already linked elsewhere),
   `email_not_in_entra`, `email_changed` (linked account no longer carries the work email: relink), `user_missing`, `user_without_employee` (orphans).
3. **Compare** (pure, `compare.ts`): desired = `jobTitle` from `ref.job_codes`, `department` = store name from `ref.stores` or `Head Office`,
   `officeLocation` = store city (head office: `ENTRA_HEAD_OFFICE_CITY`, or left alone), `accountEnabled` = status A / L. Differences become
   proposals: `attribute` per field (active / on-leave staff only), `disable` for a termination with `due_date` = `date_last_worked` (else
   `termination_date`), `enable` for a rehire, `group_add` / `group_remove` from `entra.rules` (managed, non-dynamic, non-role-assignable groups;
   `add_only` never removes; predicates job codes / districts / stores / companies / statuses are csv, NULL = any, all must match). The latest
   `rpt.workforce_events` row is attached as `event_id` for context (refreshed every run; it is not a stable key). Open proposals are keyed by
   `dedupe_hash` = sha256(employee | kind | field | group | value) (filtered unique index), so a repeat run refreshes `last_seen_utc` instead of
   duplicating; a difference that disappeared stales the open row; a `rejected` hash is suppressed until the difference disappears, then the rejection
   is deleted so a later recurrence is proposed again.

**Changing a decision**: **Withdraw** (`accepted` -> `proposed`) only undoes the acceptance and records nothing, so the change stays in the queue;
**Reject** records the hash in `entra.rejections` and suppresses the change until the facts behind it change; **Reconsider** (`rejected` -> `proposed`)
undoes a rejection by deleting that row (409 `open_twin` when a newer open proposal already carries the same change).

**Statuses**: `proposed` -> `accepted` -> `applying` -> `applied` | `failed` | `stale`; `rejected`; `blocked` (on-prem synced account). A termination
proposal stays `accepted` until its due date (Toronto); the monitor shows it as due from that day and an admin applies it (never the timer).
Apply claims the row with a status-guarded `UPDATE ... OUTPUT` (two admins: the loser gets 409), re-reads the user from Graph, gives up as `stale`
when Entra no longer holds `current_value`, then writes one field (`PATCH /users/{id}`), `{accountEnabled}`, `POST /groups/{id}/members/$ref` (already a
member = no-op) or `DELETE .../members/{uid}/$ref` (404 = no-op) and refreshes the snapshot row. Graph errors (`Graph 403: Authorization_RequestDenied`
for a user holding a directory role, say) end as `failed` with status + code only; there is no retry loop.

**Graph access**: application permissions on the Function App's system-assigned identity, granted all at once by `deploy/01-entra-graph-permissions.sh`
(`User.Read.All`, `GroupMember.Read.All`, `User.ReadWrite.All`, `User.EnableDisableAccount.All`, `GroupMember.ReadWrite.All`; nothing wider). The client
(`graph.ts`, no SDK) caches the token until expiry minus 60 s, times out after 20 s, retries 429 / 503 / 504 honouring `Retry-After` (max 3), follows
`@odata.nextLink`; its errors carry the HTTP status and Graph `error.code` only, never a body, a token or a query string. `deploy/02-entra-admin-role.sh`
adds the `Entra.Admin` app role to the hrint-api registration (existing roles kept) and assigns it to `ENTRA_ADMINS`.

**Order of operations**: scripts 18 (with the store CSV), 19, 20 on `sqldb-hrint` -> `01-entra-graph-permissions.sh` -> `ENTRA_SYNC_ENABLED=true` ->
`POST /api/hub/entra/sync` and check the `entra` row of `GET /api/hub/diagnostics` (token + `GET /users?$top=1` probe, its own objects + grants check, last run age, counts: users,
linked, unlinked with email, orphans, proposed, due, failed, blocked) -> `02-entra-admin-role.sh` -> review proposals -> `ENTRA_WRITE_ENABLED=true`.

Tests: `test/compare.test.js`, `test/link.test.js`, `test/graph.test.js` (stubbed fetch), `test/entraSync.test.js`, `test/entraAdmin.test.js`; mocks only.

## Deploy

VS Code → Azure → `func-hrint-prod-cc` → **Deploy to Function App**.

### Letting the monitor call the admin endpoints

The read-only monitor UI (`ukg-ee-changes-monitor`) calls `PUT /api/hub/stores/…/mode` and `POST /api/hub/deliveries/{id}/retry|resolve`
with the signed-in user's token. After deploying, in the portal:

1. Function App `func-hrint-prod-cc` → **Authentication** → Microsoft identity provider → **Allowed client applications** →
   add the monitor's client ID (printed by the monitor's `deploy/01-entra-app.sh`). If `ALLOWED_CLIENT_IDS` is set, add it there too.
2. Function App → **CORS** → **Allowed Origins** → add the monitor's URL (e.g. `https://<monitor web app>.azurewebsites.net`);
   leave *Enable Access-Control-Allow-Credentials* off (the monitor sends a bearer token, not cookies).
3. `provisioning/15-admin-endpoint-grants.sql` on `sqldb-hrint`: the admin endpoints write `ref.store_modes` and `out.deliveries`
   directly, which the Function App user is not otherwise allowed to do.

The monitor's users still need role `Summary.Admin` on this API's enterprise app and the monitor app needs the delegated
`Employees.Summary.Write` scope with admin consent (both set up by `01-entra-app.sh`).
Monitor readers who are not admins need at least `Summary.Read` on this API to see the components on the Diagnostics tab
(`GET /api/hub/diagnostics`); only `Summary.Admin` sees which settings or grants are missing by name.
