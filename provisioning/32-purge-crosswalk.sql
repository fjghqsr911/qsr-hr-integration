-- 32-purge-crosswalk.sql: the monthly purge also removes the crosswalk rows (xref.employees) of the employees it
-- removes, and the rows the purge of 1 December 2026 left behind are cleared once.
-- Why: the purge removed employees terminated more than 24 months ago but kept their crosswalk rows, so the monitor
-- reported crosswalk rows with no employee in the hub (37, all terminated in November 2024, none with a delivery).
-- If one of them is rehired, the Clearview connector finds the Clearview record again by employee number.
-- Part 1 is the same procedure as in 23-leave-periods.sql plus one line. Part 2 deletes the leftover rows, but only
-- if their number is the one expected: change @expected if the monitor shows a different number, after checking why.
-- Run in the Azure portal Query editor on sqldb-hrint, away from the sync times. On a second run Part 1 changes
-- nothing and Part 2 stops with a message, because no leftover rows remain.
-- Comments contain no apostrophes and no dashes other than the comment marker.

CREATE OR ALTER PROCEDURE stage.usp_purge_out_of_scope @LookbackMonths int = 24
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @cutoff date = DATEADD(month, -@LookbackMonths, CAST(SYSDATETIME() AS date));

    /* Employees whose every company record is terminated before the cutoff */
    SELECT employee_id INTO #out
    FROM stage.employment_current
    GROUP BY employee_id
    HAVING SUM(CASE WHEN employee_status IN ('A','L') OR termination_date >= @cutoff OR termination_date IS NULL THEN 1 ELSE 0 END) = 0;

    DELETE e FROM rpt.workforce_events e      JOIN #out o ON o.employee_id = e.employee_id;
    DELETE d FROM rpt.data_quality_issues d   JOIN #out o ON o.employee_id = d.employee_id;
    DELETE j FROM stage.job_history j         JOIN #out o ON o.employee_id = j.employee_id;
    DELETE l FROM stage.leave_periods l       JOIN #out o ON o.employee_id = l.employee_id;
    DELETE x FROM xref.employees x            JOIN #out o ON o.employee_id = x.employee_id;
    DELETE c FROM stage.employment_current c  JOIN #out o ON o.employee_id = c.employee_id;
    DELETE b FROM stage.backfill_progress b   JOIN #out o ON o.employee_id = b.employee_id;

    /* Daily snapshots are kept for the same lookback period */
    DELETE FROM stage.employment_snapshot WHERE snapshot_date < @cutoff;

    SELECT COUNT(*) AS employees_purged FROM #out;
END
GO

SET NOCOUNT ON;
SET XACT_ABORT ON;
DECLARE @expected int = 37;

DECLARE @found int = (SELECT COUNT(*) FROM xref.employees x
                      WHERE NOT EXISTS (SELECT 1 FROM stage.employment_current e WHERE e.employee_id = x.employee_id));
DECLARE @with_deliveries int = (SELECT COUNT(DISTINCT x.employee_id) FROM xref.employees x
                      JOIN [out].deliveries d ON d.employee_id = x.employee_id
                      WHERE NOT EXISTS (SELECT 1 FROM stage.employment_current e WHERE e.employee_id = x.employee_id));
DECLARE @deleted int = 0;

IF @found <> @expected
BEGIN
    DECLARE @msg nvarchar(200) = CONCAT('Nothing deleted: expected ', @expected, ' crosswalk rows with no employee in the hub, found ', @found, '.');
    THROW 50000, @msg, 1;
END;
IF @with_deliveries > 0
    THROW 50000, 'Nothing deleted: some of these employees have deliveries. Check them first.', 1;

DELETE x FROM xref.employees x
WHERE NOT EXISTS (SELECT 1 FROM stage.employment_current e WHERE e.employee_id = x.employee_id);
SET @deleted = @@ROWCOUNT;

SELECT @deleted AS crosswalk_rows_deleted,
       (SELECT COUNT(*) FROM xref.employees x
        WHERE NOT EXISTS (SELECT 1 FROM stage.employment_current e WHERE e.employee_id = x.employee_id)) AS left_with_no_employee,
       (SELECT COUNT(*) FROM xref.employees) AS crosswalk_rows_now,
       CASE WHEN OBJECT_DEFINITION(OBJECT_ID('stage.usp_purge_out_of_scope')) LIKE '%xref.employees%'
            THEN 'purge removes crosswalk rows' ELSE 'purge NOT updated' END AS purge_procedure;
