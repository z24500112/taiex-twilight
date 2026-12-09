-- The accepted R4 workbook (暮盤_R4_崩盤破底反轉判讀.xlsx): the template of
-- the R4 Excel export. Like the R4 handoff package it stays out of the
-- repository and is loaded with `twstock r4-workbook`.
CREATE TABLE r4_workbook (
    id integer PRIMARY KEY CHECK (id = 1),
    workbook bytea NOT NULL,
    sha256 text NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT now()
);
