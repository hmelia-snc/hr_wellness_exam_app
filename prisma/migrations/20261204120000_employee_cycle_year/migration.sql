BEGIN TRY

BEGIN TRAN;

-- Each cycle now has its own census: an Employee row belongs to exactly one
-- cycle year (the same person is a separate row in each cycle). That makes
-- deactivate / delete per-cycle without touching any other cycle.
--
-- Existing data: an employee that already has records in several cycle years
-- is split into one row per year. It keeps its original row (and id) for the
-- earliest year; each later year gets a copy that takes over that year's
-- record(s). A spouse row is split the same way and re-linked to its
-- employee's row for the same year. An employee with no records at all takes
-- the year it was created.

-- AlterTable
ALTER TABLE [dbo].[employees] ADD [cycleYear] INT NULL;

-- The old filtered unique index (email alone) must go before copies of an
-- employee, which share its email, can be inserted.
-- DropIndex
DROP INDEX [employees_email_key] ON [dbo].[employees];

-- Everything below references the new column, so it runs as one dynamic SQL
-- batch: SQL Server compiles a whole batch up front and would reject it as
-- "Invalid column name" before the ALTER above has run. (It is one batch so
-- the temp table survives across the steps.)
EXEC('
-- One row per (employee, year that has a record). newId is the employee''s
-- own id for its earliest year, a fresh id for each later year.
SELECT
  r.[employeeId] AS oldId,
  r.[cycleYear]  AS yr,
  m.[minYear]    AS minYear,
  CASE WHEN r.[cycleYear] = m.[minYear] THEN r.[employeeId]
       ELSE LOWER(CONVERT(NVARCHAR(36), NEWID())) END AS newId
INTO #pairs
FROM (SELECT DISTINCT [employeeId], [cycleYear] FROM [dbo].[physical_records]) r
JOIN (SELECT [employeeId], MIN([cycleYear]) AS minYear FROM [dbo].[physical_records] GROUP BY [employeeId]) m
  ON m.[employeeId] = r.[employeeId];

-- Originals take their earliest year; employees with no records fall back to
-- the year they were created.
UPDATE e
SET e.[cycleYear] = COALESCE(
  (SELECT MIN(p.[yr]) FROM #pairs p WHERE p.oldId = e.[id]),
  YEAR(e.[createdAt])
)
FROM [dbo].[employees] e;

-- A copy of the employee for each later year (links are fixed up below).
INSERT INTO [dbo].[employees]
  ([id], [fullName], [email], [employeeIdExternal], [active], [createdAt], [recordType], [linkedEmployeeId], [cycleYear])
SELECT p.newId, e.[fullName], e.[email], e.[employeeIdExternal], e.[active], e.[createdAt], e.[recordType], NULL, p.yr
FROM #pairs p
JOIN [dbo].[employees] e ON e.[id] = p.oldId
WHERE p.newId <> p.oldId;

-- Each year''s record moves to that year''s row.
UPDATE r
SET r.[employeeId] = p.newId
FROM [dbo].[physical_records] r
JOIN #pairs p ON p.oldId = r.[employeeId] AND p.yr = r.[cycleYear]
WHERE p.newId <> p.oldId;

-- Spouse rows: point each at its employee''s row for the same year. Copies
-- first, while the original spouse row still holds the employee''s original
-- id to look up by; then the originals themselves (their earliest year may
-- differ from their employee''s). If the employee has no row for that year,
-- leave the link as it was.
UPDATE c
SET c.[linkedEmployeeId] = (
  SELECT pp.newId FROM #pairs pp
  WHERE pp.oldId = o.[linkedEmployeeId] AND pp.yr = p.yr
)
FROM #pairs p
JOIN [dbo].[employees] c ON c.[id] = p.newId
JOIN [dbo].[employees] o ON o.[id] = p.oldId
WHERE p.newId <> p.oldId AND o.[recordType] = ''spouse'';

UPDATE s
SET s.[linkedEmployeeId] = COALESCE(
  (SELECT pp.newId FROM #pairs pp WHERE pp.oldId = s.[linkedEmployeeId] AND pp.yr = s.[cycleYear]),
  s.[linkedEmployeeId]
)
FROM [dbo].[employees] s
WHERE s.[recordType] = ''spouse'' AND s.[linkedEmployeeId] IS NOT NULL
  AND s.[id] IN (SELECT oldId FROM #pairs);

DROP TABLE #pairs;

ALTER TABLE [dbo].[employees] ALTER COLUMN [cycleYear] INT NOT NULL;

-- Email uniqueness is now per cycle (and still only among real employee rows;
-- a spouse may share its employee''s email). Same hand-written filtered-index
-- approach as before, with cycleYear added to the key.
CREATE UNIQUE NONCLUSTERED INDEX [employees_email_cycleYear_key]
ON [dbo].[employees]([email], [cycleYear])
WHERE [email] IS NOT NULL AND [recordType] = ''employee'';
');

COMMIT TRAN;

END TRY
BEGIN CATCH

IF @@TRANCOUNT > 0
BEGIN
    ROLLBACK TRAN;
END;
THROW

END CATCH
