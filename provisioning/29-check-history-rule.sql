-- 29-check-history-rule.sql: checks the history rule in rpt.usp_rebuild_events. Run the updated
-- 11-usp-rebuild-events.sql first. A new event entered in UKG more than 60 days ago is history and is not queued.
-- Part 1 is a dry run, rolled back: the events of one employee who came back to the hub with old history are deleted
-- and rebuilt, so that all of them are new. Only the changes entered in the last 60 days may be queued, and a second
-- rebuild must queue nothing. With the default employee the rehire is queued and the 2023 hire and termination are not.
-- Part 2 is read only: events the rule kept out of the queue since the procedure was last changed. These are events
-- built since then, entered more than 60 days before, at a store that is shadow or live, with no delivery.
-- Run in the Azure portal Query editor on sqldb-hrint, away from the sync times. Changes nothing.
-- Comments contain no apostrophes and no dashes other than the comment marker.

SET NOCOUNT ON;
SET XACT_ABORT ON;
DECLARE @employee_number varchar(20) = '107193';

DECLARE @id varchar(20) = (SELECT TOP 1 employee_id FROM stage.employment_current WHERE employee_number = @employee_number);
IF @id IS NULL THROW 50000, 'That employee number is not in the hub.', 1;
IF NOT EXISTS (SELECT 1 FROM sys.parameters WHERE object_id = OBJECT_ID('rpt.usp_rebuild_events') AND name = '@history_days')
    THROW 50000, 'rpt.usp_rebuild_events has no @history_days parameter. Run the updated 11-usp-rebuild-events.sql first.', 1;

DECLARE @ids nvarchar(max) = '["' + @id + '"]';
DECLARE @before bigint = (SELECT ISNULL(MAX(delivery_id), 0) FROM [out].deliveries);
DECLARE @since datetime2(0) = (SELECT modify_date FROM sys.objects WHERE object_id = OBJECT_ID('rpt.usp_rebuild_events'));
DECLARE @queued int, @queued_again int;
DECLARE @result TABLE (part varchar(20), employee_number varchar(20), destination varchar(20), event_type varchar(60),
                       effective_date date, entered_utc datetime2(0), store varchar(20), outcome varchar(40));

BEGIN TRAN;
    DELETE FROM rpt.workforce_events WHERE employee_id = @id;
    EXEC rpt.usp_rebuild_events @employee_ids = @ids;
    SET @queued = (SELECT COUNT(*) FROM [out].deliveries WHERE delivery_id > @before);

    INSERT INTO @result
    SELECT '1 dry run', @employee_number, ISNULL(d.destination, ''), e.event_type, e.effective_date, e.entered_utc,
           COALESCE(e.to_store, e.from_store), CASE WHEN d.delivery_id IS NULL THEN 'not queued' ELSE 'queued' END
    FROM rpt.workforce_events e
    LEFT JOIN [out].deliveries d ON d.event_key = e.event_key AND d.delivery_id > @before
    WHERE e.employee_id = @id;

    EXEC rpt.usp_rebuild_events @employee_ids = @ids;
    SET @queued_again = (SELECT COUNT(*) FROM [out].deliveries WHERE delivery_id > @before) - @queued;
ROLLBACK;

INSERT INTO @result
SELECT '2 held since change', n.employee_number, de.destination, e.event_type, e.effective_date, e.entered_utc, m.store, 'no delivery'
FROM rpt.workforce_events e
JOIN ref.destination_events de ON de.event_type = e.event_type
CROSS APPLY (SELECT TOP 1 sm.store FROM ref.store_modes sm
             WHERE sm.destination = de.destination AND sm.mode IN ('shadow', 'live') AND sm.store IN (e.to_store, e.from_store)
             ORDER BY CASE WHEN sm.store = e.to_store THEN 0 ELSE 1 END) m
OUTER APPLY (SELECT TOP 1 ec.employee_number FROM stage.employment_current ec
             WHERE ec.employee_id = e.employee_id ORDER BY ec.is_home_company DESC) n
WHERE e.built_utc >= @since
  AND e.entered_utc < DATEADD(day, -60, e.built_utc)
  AND NOT EXISTS (SELECT 1 FROM [out].deliveries d WHERE d.destination = de.destination AND d.event_key = e.event_key);

SELECT part, employee_number, destination, event_type, effective_date, entered_utc, store, outcome FROM @result
UNION ALL SELECT '1 dry run', '(check)', '', 'queued on the first rebuild', NULL, NULL, NULL, CAST(@queued AS varchar(10))
UNION ALL SELECT '1 dry run', '(check)', '', 'queued on the second rebuild (expect 0)', NULL, NULL, NULL, CAST(@queued_again AS varchar(10))
UNION ALL SELECT '2 held since change', '(check)', '', 'procedure last changed (UTC)', NULL, @since, NULL, ''
ORDER BY 1, 2, 5;
