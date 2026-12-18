#!/usr/bin/env python3
"""Checks the CI scope rules and the gate. Run by the gate job and by scripts/verify-local.mjs."""

import importlib.util
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


classify = load("classify", "ci-classify.py")
PLAIN = ("100644", "100644")


def scope(*paths, modes=PLAIN):
    return classify.scope([(path, modes) for path in paths])


class Scope(unittest.TestCase):
    def test_narrow_paths(self):
        self.assertEqual(scope("services/customer-api/tests/a.test.mjs"), {"api": True, "web": False, "specs": "none", "deps": False})
        self.assertEqual(scope("services/customer-api/src/server.mjs"), {"api": True, "web": True, "specs": "customer", "deps": False})
        self.assertEqual(scope("apps/customer/main.mjs"), {"api": True, "web": True, "specs": "customer", "deps": False})
        self.assertEqual(scope("tests/customer-intake.spec.mjs"), {"api": False, "web": True, "specs": "customer", "deps": False})

    def test_everything_else_is_everything(self):
        full = {"api": True, "web": True, "specs": "all", "deps": True}
        for path in ["web.html", "dist/web.html", "scripts/build.mjs", "scripts/ci-classify.py", "package.json", "package-lock.json", "playwright.config.mjs",
                     ".github/workflows/ci.yml", "tests/browser.spec.mjs", "tests/http-v1.json", "tests/fixtures/rg1/a.json", "apps/other/x.mjs", "apps/x.mjs",
                     "Dockerfile", "README.txt", "new-top-level-file"]:
            self.assertEqual(scope(path), full, path)

    def test_one_broad_file_widens_the_whole_change(self):
        self.assertEqual(scope("services/customer-api/src/server.mjs", "web.html")["specs"], "all")
        self.assertTrue(scope("services/customer-api/tests/a.test.mjs", "package-lock.json")["deps"])

    def test_path_tricks_do_not_narrow(self):
        full = {"api": True, "web": True, "specs": "all", "deps": True}
        for path in ["services/customer-api/../../web.html", "apps/customer/../../web.html", "./web.html", "apps//customer/x.mjs", "/apps/customer/x.mjs",
                     "services/customer-api/..", "apps/customer/x\\..\\..\\web.html", "tests/customer-x.spec.mjs/../browser.spec.mjs", "tests/customer-.spec.mjs.bak",
                     "tests/Customer-intake.spec.mjs", "apps/customers/x.mjs"]:
            self.assertEqual(scope(path), full, path)

    def test_special_files_are_everything(self):
        full = {"api": True, "web": True, "specs": "all", "deps": True}
        for modes in [("100644", "100755"), ("100644", "120000"), ("160000", "160000")]:
            self.assertEqual(scope("apps/customer/main.mjs", modes=modes), full, modes)

    def test_service_markdown_is_an_input(self):
        # The service's route test reads contract.md, so it is not "documentation".
        self.assertFalse(classify.is_documentation("services/customer-api/contract.md", ("100644", "100644")))
        self.assertTrue(classify.is_documentation("docs/plan.md", ("100644", "100644")))

    def test_no_change_is_everything(self):
        self.assertEqual(classify.scope([]), classify.FULL_SCOPE)


def gate(outputs, results, mode="full"):
    needs = {"classify": {"result": "success", "outputs": {"mode": mode, **outputs}}}
    needs.update({name: {"result": result} for name, result in results.items()})
    env = {**os.environ, "NEEDS": json.dumps(needs), "REVIEWED_SHA": "x", "GITHUB_REPOSITORY": "x/y"}
    return subprocess.run([sys.executable, str(HERE / "ci-gate.py")], env=env, capture_output=True, text=True).returncode == 0


S, K = "success", "skipped"


def jobs(**changed):
    return {"verify": S, "firefox": S, "customer-api": S, "audit": S, **changed}


class Gate(unittest.TestCase):
    everything = {"api": "true", "web": "true", "specs": "all", "deps": "true", "snapshot": "false"}
    service = {"api": "true", "web": "false", "specs": "none", "deps": "false", "snapshot": "false"}

    def test_passes_when_everything_needed_ran(self):
        self.assertTrue(gate(self.everything, jobs()))
        self.assertTrue(gate(self.service, jobs(verify=K, firefox=K, audit=K)))
        self.assertTrue(gate({}, jobs(verify=K, firefox=K, audit=K, **{"customer-api": K}), mode="docs"))

    def test_a_needed_job_that_did_not_run_fails(self):
        self.assertFalse(gate(self.everything, jobs(verify=K)))
        self.assertFalse(gate(self.service, jobs(verify=K, firefox=K, audit=K, **{"customer-api": K})))

    def test_missing_or_odd_answers_keep_every_job_required(self):
        self.assertFalse(gate({"snapshot": "false"}, jobs(audit=K)))
        self.assertFalse(gate({"snapshot": "false", "api": "", "web": "no", "deps": "0"}, jobs(verify=K, firefox=K)))
        self.assertTrue(gate({"snapshot": "false"}, jobs()))

    def test_a_job_that_ran_must_pass_even_if_optional(self):
        self.assertFalse(gate(self.service, jobs(verify=K, firefox=K, audit="failure")))
        self.assertFalse(gate({}, jobs(verify="failure", firefox=K, audit=K, **{"customer-api": K}), mode="docs"))

    def test_no_browser_job_but_specs_named_is_refused(self):
        self.assertFalse(gate({"api": "true", "web": "false", "specs": "customer", "deps": "false"}, jobs(verify=K, firefox=K, audit=K)))


if __name__ == "__main__":
    unittest.main()
