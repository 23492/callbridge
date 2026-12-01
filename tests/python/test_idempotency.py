"""FND-05: the call pipeline never creates a second call Task for the same session.

Every test runs against FakeSalesforce with a fresh CALLBRIDGE_STATE_DIR, so the
ledger starts empty and no real org or real state directory is touched.
"""

import asyncio
import hashlib
import os
import tempfile
import unittest
from unittest import mock

from tests.python import support
from tests.python.fake_sf import FakeSalesforce

main = support.import_main()
from services import ledger  # noqa: E402  (after import_main installs stubs)

PHONE = "+31612345678"
CONTACT_ID = "003000000000001AAA"
CONTACT2_ID = "003000000000002AAA"
ACCOUNT_ID = "001000000000001AAA"

REF1 = "c0ffee00-0000-4000-8000-000000000001"
REF2 = "c0ffee00-0000-4000-8000-000000000002"
REF3 = "c0ffee00-0000-4000-8000-000000000003"

QUERIES = {
    f"WHERE Id = '{CONTACT_ID}'": {
        "records": [{"Id": CONTACT_ID, "Name": "Jan Jansen", "AccountId": ACCOUNT_ID}],
    },
    f"WHERE Id = '{CONTACT2_ID}'": {
        "records": [{"Id": CONTACT2_ID, "Name": "Piet Pietersen", "AccountId": ACCOUNT_ID}],
    },
}


def _temp_audio() -> str:
    fd, path = tempfile.mkstemp(suffix=".m4a", prefix="test_calllog_")
    with os.fdopen(fd, "wb") as f:
        f.write(b"audio-1")
    return path


def _call_task_creates(fake):
    return [w for w in fake.writes()
            if w[:2] == ("create", "Task") and w[2].get("Log_Type__c") == "Sales Call"]


def _creates(fake, sobject):
    return [w for w in fake.writes() if w[:2] == ("create", sobject)]


def _action_task_creates(fake):
    return [w for w in fake.writes()
            if w[:2] == ("create", "Task") and w[2].get("Status") == "Not Started"]


class LedgerTestCase(unittest.TestCase):
    """Fresh state dir, real mode, FakeSalesforce. Since 3.0.1 only /log-nno uses the ledger here;
    the call pipeline (/process) moved to the CallBridge-Worker."""

    actions = None

    def setUp(self):
        self.state_dir = tempfile.mkdtemp(prefix="callbridge-ledger-test-")
        env = {k: v for k, v in os.environ.items() if k != "CALLBRIDGE_DRY_RUN"}
        env["CALLBRIDGE_STATE_DIR"] = self.state_dir
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        ledger._inflight.clear()
        self.addCleanup(ledger._inflight.clear)
        self.fake = FakeSalesforce(query_results=QUERIES)
        self.mocks = support.patch_backend(self, self.fake, actions=self.actions)


def _task_creates_by_subject(fake, subject):
    return [w for w in fake.writes()
            if w[:2] == ("create", "Task") and w[2].get("Subject") == subject]


class NnoIdempotencyTest(LedgerTestCase):
    """D-10: /log-nno keyed by the same session id as /process."""

    def log_nno(self, ref=REF1, sf_id=CONTACT_ID, sf_type="Contact"):
        kwargs = {"salesforce_id": sf_id, "salesforce_type": sf_type, "client_ref": ref}
        support.assert_no_param_defaults(self, kwargs)
        return main.log_nno(**kwargs)

    def test_same_ref_twice_creates_one_nno_and_one_callback(self):
        first = self.log_nno()
        second = self.log_nno()
        task_creates = [w for w in self.fake.writes() if w[:2] == ("create", "Task")]
        self.assertEqual(len(task_creates), 2, self.fake.writes())
        self.assertEqual(len(_task_creates_by_subject(self.fake, "NNO")), 1)
        self.assertEqual(len(_task_creates_by_subject(self.fake, "Call back")), 1)
        self.assertEqual(second, {
            "status": "ok",
            "nno_task_id": first["nno_task_id"],
            "follow_up_task_id": first["follow_up_task_id"],
            "contact_name": "Jan Jansen",
        })
        entry = ledger.lookup(REF1)
        self.assertEqual((entry["kind"], entry["status"]), ("nno", "done"))
        self.assertEqual(entry["target_id"], CONTACT_ID)

    def test_callback_failure_then_resend_creates_only_the_callback(self):
        original = self.fake.Task.create
        state = {"failed": False}

        def create(payload):
            if payload.get("Subject") == "Call back" and not state["failed"]:
                state["failed"] = True
                raise RuntimeError("injected failure on the call-back Task")
            return original(payload)

        with mock.patch.object(self.fake.Task, "create", side_effect=create):
            with self.assertRaises(main.HTTPException) as cm:
                self.log_nno()
            self.assertEqual(cm.exception.status_code, 502)
            entry = ledger.lookup(REF1)
            self.assertEqual(entry["status"], "failed")
            self.assertTrue(entry.get("nno_task_id"))
            self.assertFalse(ledger.in_flight(REF1))
            response = self.log_nno()
        self.assertEqual(response["status"], "ok")
        self.assertEqual(response["nno_task_id"], entry["nno_task_id"])
        self.assertEqual(len(_task_creates_by_subject(self.fake, "NNO")), 1, self.fake.writes())
        self.assertEqual(len(_task_creates_by_subject(self.fake, "Call back")), 1, self.fake.writes())
        self.assertEqual(ledger.lookup(REF1)["status"], "done")

    def test_without_client_ref_behaves_as_before(self):
        self.log_nno(ref=None)
        self.log_nno(ref=None)
        self.assertEqual(len(_task_creates_by_subject(self.fake, "NNO")), 2, self.fake.writes())
        self.assertEqual(len(_task_creates_by_subject(self.fake, "Call back")), 2, self.fake.writes())

    def test_traversal_client_ref_is_rejected_with_400(self):
        with self.assertRaises(main.HTTPException) as cm:
            self.log_nno(ref="../x")
        self.assertEqual(cm.exception.status_code, 400)
        self.assertEqual(self.fake.writes(), [])

    def test_call_kind_entry_is_rejected_with_409(self):
        ledger.checkpoint(REF1, kind="call", status="done", call_task_id="FAKETas000000000001")
        with self.assertRaises(main.HTTPException) as cm:
            self.log_nno()
        self.assertEqual(cm.exception.status_code, 409)
        self.assertEqual(self.fake.writes(), [])

    def test_in_flight_ref_is_rejected_with_409(self):
        self.assertTrue(ledger.claim(REF1))
        with self.assertRaises(main.HTTPException) as cm:
            self.log_nno()
        self.assertEqual(cm.exception.status_code, 409)
        self.assertEqual(cm.exception.detail, "NNO wordt al verwerkt")
        self.assertEqual(self.fake.writes(), [])


if __name__ == "__main__":
    unittest.main()
