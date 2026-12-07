-- CHU1 (T18-q4): the quarantine replay (worker) also deletes its unfinished copies from the fact-side OTel tables
-- (`DELETE FROM gitai.otel_*`), so the role that the worker user holds carries ALTER DELETE on them.
GRANT ALTER DELETE ON {{CH_DB}}.otel_* TO gitai_quarantine_admin;
GRANT ALTER UPDATE ON {{CH_QUARANTINE_DB}}.* TO gitai_quarantine_admin;
