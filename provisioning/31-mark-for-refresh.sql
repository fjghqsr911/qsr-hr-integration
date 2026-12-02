-- 31-mark-for-refresh.sql: makes the next nightly job fully refresh chosen employees from UKG (employment, job
-- history, events, and deliveries for any change that is new). Run 30-ukg-changed-at.sql first.
-- How: it sets the stored UKG stamp of their active and on leave records to 2000-01-01. The nightly sees that UKG
-- holds a different stamp and refreshes them, then stores the real stamp. If a refresh fails the mark stays and the
-- next night tries again.
-- Use: put the employee numbers in @employee_numbers, separated by commas. As written the list is empty and nothing
-- is marked. Deliveries follow the usual rules: store mode (shadow or live) and the 60 day history rule.
-- Run in the Azure portal Query editor on sqldb-hrint, away from the sync times.
-- Comments contain no apostrophes and no dashes other than the comment marker.

SET NOCOUNT ON;
DECLARE @employee_numbers varchar(max) = '';

IF COL_LENGTH('stage.employment_current', 'ukg_changed_at') IS NULL
    THROW 50000, 'stage.employment_current has no ukg_changed_at column. Run 30-ukg-changed-at.sql first.', 1;

EXEC sp_executesql N'
DECLARE @wanted TABLE (employee_number varchar(20) PRIMARY KEY);
INSERT INTO @wanted (employee_number)
SELECT DISTINCT LTRIM(RTRIM(value)) FROM STRING_SPLIT(@n, '','') WHERE LTRIM(RTRIM(value)) <> '''';

UPDATE e SET ukg_changed_at = ''2000-01-01''
FROM stage.employment_current e
JOIN @wanted w ON w.employee_number = e.employee_number
WHERE e.employee_status IN (''A'', ''L'');

SELECT w.employee_number, e.company_id, e.org_level2 AS store, e.employee_status AS status,
       CASE WHEN e.employee_id IS NULL THEN ''NOT marked: no active or on leave record with this number''
            ELSE ''marked: refreshed at the next nightly'' END AS outcome
FROM @wanted w
LEFT JOIN stage.employment_current e ON e.employee_number = w.employee_number AND e.employee_status IN (''A'', ''L'')
ORDER BY w.employee_number, e.company_id;

SELECT COUNT(*) AS records_marked_now_in_total FROM stage.employment_current WHERE ukg_changed_at = ''2000-01-01'';',
    N'@n varchar(max)', @n = @employee_numbers;
