-- 33-resend-skipped-hires.sql: queues again the new hire deliveries that were marked sent although nothing was sent.
-- Why: until the fix of 2026-12-09 the Clearview connector asked Clearview for the import status of the employee
-- number and took the answer Approved as proof that the hire was already imported. Clearview gives that answer for
-- most numbers nobody ever imported, so the hire was marked sent with the note
-- "already in Clearview staging (Approved)" and never reached Clearview.
-- What it does: lists those deliveries (sent, an import, that note, finished on or after @since, no Clearview id
-- learned since, no newer version of the same event), sets them back to pending and removes the record that the
-- import was sent, so the next Clearview run builds and sends them again.
-- Safe to rerun, and safe when someone has entered the hire in Clearview by hand in the meantime: the connector
-- looks the employee up by UKG id and by employee number first and sends nothing when it finds them.
-- ORDER: deploy the Function App with the fix FIRST. Run by the old code, these deliveries would only be marked
-- sent again. Run in the Azure portal Query editor on sqldb-hrint, away from :10 to :35 past the sync hours.
-- It stops and changes nothing when it finds more than @max deliveries.
-- Comments contain no apostrophes and no dashes other than the comment marker.

SET NOCOUNT ON;
SET XACT_ABORT ON;
DECLARE @since date = '2026-12-07';    -- the day every Clearview store went live
DECLARE @max int = 15;                 -- six were found on 2026-12-09

DECLARE @rows TABLE (delivery_id bigint PRIMARY KEY, employee_id varchar(20) NOT NULL);
INSERT INTO @rows (delivery_id, employee_id)
SELECT d.delivery_id, d.employee_id
FROM [out].deliveries d
WHERE d.destination = 'clearview' AND d.action = 'create' AND d.status = 'sent'
  AND d.response_ref LIKE 'import:%'
  AND d.last_error LIKE 'already in Clearview staging (Approved)%'
  AND d.finished_utc >= @since
  AND NOT EXISTS (SELECT 1 FROM xref.employees x WHERE x.destination = d.destination AND x.employee_id = d.employee_id)
  AND NOT EXISTS (SELECT 1 FROM [out].deliveries n WHERE n.destination = d.destination AND n.event_key = d.event_key AND n.version > d.version);

DECLARE @found int = (SELECT COUNT(*) FROM @rows);

SELECT d.delivery_id, n.employee_number, d.event_type, d.store, d.effective_date AS start_date,
       CONVERT(varchar(16), d.finished_utc, 120) AS marked_sent_utc,
       CASE WHEN @found > @max THEN 'NOT queued: more than the maximum, nothing changed' ELSE 'queued again' END AS outcome
FROM @rows r
JOIN [out].deliveries d ON d.delivery_id = r.delivery_id
OUTER APPLY (SELECT TOP 1 e.employee_number FROM stage.employment_current e WHERE e.employee_id = d.employee_id
             ORDER BY CASE WHEN e.is_home_company = 1 THEN 0 ELSE 1 END) n
ORDER BY d.effective_date, d.delivery_id;

IF @found > @max
    THROW 50000, 'More deliveries match than the maximum. Nothing was changed. Check the list, then raise @max if it is right.', 1;

BEGIN TRANSACTION;
    DELETE l
    FROM [out].last_sent l
    WHERE l.destination = 'clearview' AND l.operation = 'import'
      AND EXISTS (SELECT 1 FROM @rows r WHERE r.employee_id = l.employee_id);

    UPDATE d SET status = 'pending', next_attempt_utc = NULL, finished_utc = NULL, response_ref = NULL, last_error = NULL
    FROM [out].deliveries d
    JOIN @rows r ON r.delivery_id = d.delivery_id
    WHERE d.status = 'sent';
COMMIT TRANSACTION;

SELECT @found AS deliveries_queued_again;
