-- A test call from the status page (proefgesprek.js) is marked for good: it never reaches Salesforce, in any mode.
-- sfWrite, stepWrite, retry and reprocess all refuse a real write for a row with test_call = 1.
ALTER TABLE calls ADD COLUMN test_call INTEGER NOT NULL DEFAULT 0;
