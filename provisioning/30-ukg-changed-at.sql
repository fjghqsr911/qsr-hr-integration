-- 30-ukg-changed-at.sql: adds stage.employment_current.ukg_changed_at, the time UKG last changed the employee
-- record (dateTimeChanged on employment details, Eastern local time exactly as UKG gives it).
-- Why: the employee changes feed leaves some changes out, mostly pay changes with nothing else changed (measured
-- 2026-12-02). The nightly job reads this stamp for every active and on leave employee anyway. When it differs from
-- the value stored here, the employee gets a full refresh (employment, job history, events, deliveries).
-- An empty value means not seen yet: the next write stores it and nothing is refreshed because of it.
-- Run in the Azure portal Query editor on sqldb-hrint. Safe to run more than once. The app works with or without the
-- column: it starts storing and comparing the stamp at its next run after this script.
-- Comments contain no apostrophes and no dashes other than the comment marker.

SET NOCOUNT ON;

IF COL_LENGTH('stage.employment_current', 'ukg_changed_at') IS NULL
    ALTER TABLE stage.employment_current ADD ukg_changed_at datetime2(0) NULL;

EXEC sp_executesql N'
SELECT CASE WHEN COL_LENGTH(''stage.employment_current'', ''ukg_changed_at'') IS NULL THEN ''column is MISSING'' ELSE ''column is present'' END AS result,
       COUNT(*) AS employment_rows,
       SUM(CASE WHEN ukg_changed_at IS NOT NULL THEN 1 ELSE 0 END) AS rows_with_a_stamp,
       SUM(CASE WHEN ukg_changed_at = ''2000-01-01'' THEN 1 ELSE 0 END) AS rows_marked_for_refresh
FROM stage.employment_current;';
