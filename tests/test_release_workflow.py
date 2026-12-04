import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import ANY, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from release_workflow import RECEIPT, asset_paths, fingerprint, plan, publish, tag_commit, verify_target


SOURCE = "a" * 40
LATER = "b" * 40
TAG = "v0.1.54"
VERSION = TAG[1:]
DIGEST = "c" * 64


def draft(source=SOURCE, assets=()):
    return {"isDraft": True, "tagName": TAG, "targetCommitish": source, "assets": list(assets)}


def build(mode):
    return {"source": SOURCE, "tag": TAG, "version": VERSION, "mode": mode}


class ReleaseWorkflowTests(unittest.TestCase):
    @patch("release_workflow.release_notes", return_value="Release notes\n")
    @patch("release_workflow.source_version", return_value=VERSION)
    @patch("release_workflow.release", return_value=None)
    @patch("release_workflow.tag_commit", return_value=SOURCE)
    def test_existing_tag_dispatch_and_tag_push_use_the_checked_out_commit(self, tagged, current, version, notes):
        self.assertEqual(plan(SOURCE, TAG, "", "build", ""), build("build"))
        self.assertEqual(plan(SOURCE, "", TAG, "build", ""), build("build"))
        with self.assertRaisesRegex(ValueError, "differs from the pushed tag"):
            plan(SOURCE, TAG, "v0.1.53", "build", "")
        with self.assertRaisesRegex(ValueError, "does not match package version"):
            plan(SOURCE, "", "v0.1.53", "build", "")
        with self.assertRaisesRegex(ValueError, "points to"):
            plan(LATER, TAG, "", "stage", "")

    @patch("release_workflow.source_version", return_value=VERSION)
    @patch("release_workflow.release")
    @patch("release_workflow.tag_commit")
    def test_verify_only_can_build_a_commit_after_a_same_version_release(self, tagged, current, version):
        self.assertEqual(plan(LATER, "", "", "verify", "")["source"], LATER)
        current.assert_not_called()
        tagged.assert_not_called()

    def test_publish_and_extra_platform_rebuilds_require_the_right_source(self):
        public = {**draft(), "isDraft": False, "targetCommitish": "main"}
        verify_target(TAG, SOURCE, "extras", public, SOURCE)
        with self.assertRaisesRegex(ValueError, "already public"):
            verify_target(TAG, SOURCE, "build", public, SOURCE)
        with self.assertRaisesRegex(ValueError, "points to"):
            verify_target(TAG, LATER, "extras", public, SOURCE)
        with self.assertRaisesRegex(ValueError, "requires an existing release"):
            verify_target(TAG, SOURCE, "extras", None, SOURCE)
        with self.assertRaisesRegex(ValueError, "must target"):
            verify_target(TAG, SOURCE, "stage", draft(LATER), None)
        with self.assertRaisesRegex(ValueError, "already public"):
            verify_target(TAG, SOURCE, "tested", public, SOURCE)

    @patch("release_workflow.command")
    def test_annotated_tag_is_peeled_to_its_commit(self, invoke):
        invoke.return_value = f"{LATER}\trefs/tags/{TAG}\n{SOURCE}\trefs/tags/{TAG}^{{}}\n"
        self.assertEqual(tag_commit(TAG), SOURCE)
        invoke.return_value = ""
        self.assertIsNone(tag_commit(TAG))

    @patch("release_workflow.release_notes", return_value="Release notes\n")
    @patch("release_workflow.source_version", return_value=VERSION)
    @patch("release_workflow.tag_commit", return_value=None)
    @patch("release_workflow.release", return_value=draft())
    @patch("release_workflow.command", return_value="")
    def test_tested_promotion_preserves_a_staged_ancestor(self, invoke, current, tagged, version, notes):
        self.assertEqual(plan(LATER, "", TAG, "tested", DIGEST), build("tested"))
        invoke.assert_called_once_with("git", "merge-base", "--is-ancestor", SOURCE, LATER,
                                       missing=ANY)
        invoke.return_value = None
        with self.assertRaisesRegex(ValueError, "outside the selected commit"):
            plan(LATER, "", TAG, "tested", DIGEST)
        with self.assertRaisesRegex(ValueError, "64-character"):
            plan(LATER, "", TAG, "tested", "abcde")

    @patch("release_workflow.source_version", return_value=VERSION)
    @patch("release_workflow.tag_commit", side_effect=[None, None, SOURCE])
    @patch("release_workflow.release")
    @patch("release_workflow.command")
    def test_tested_promoter_checks_all_staged_assets(self, invoke, current, tagged, version):
        names = [path.name for path in asset_paths(VERSION, "build")]
        expected = {name: {"size": 1, "digest": f"sha256:{DIGEST}"} for name in names}
        receipt = json.dumps({"source": SOURCE, "tag": TAG, "assets": expected})
        actual = [{"name": name, **item} for name, item in expected.items()]
        current.return_value = draft(assets=actual)
        invoke.side_effect = [receipt, "", ""]
        publish(build("tested"), Path("."), DIGEST.upper())
        self.assertEqual(invoke.call_args_list[0].args,
                         ("gh", "release", "download", TAG, "--pattern", RECEIPT, "--output", "-"))
        self.assertIn("SHA256SUMS.txt", invoke.call_args_list[1].args[4])
        self.assertEqual(invoke.call_args_list[2].args, ("gh", "release", "edit", TAG, "--draft=false", "--latest"))

        for changed in ("latest-mac.yml", f"Fern-{VERSION}-x86_64.AppImage"):
            with self.subTest(changed=changed):
                tagged.side_effect = [None]
                invoke.reset_mock(side_effect=True)
                invoke.return_value = receipt
                current.return_value = draft(assets=[
                    {**asset, "size": 2} if asset["name"] == changed else asset for asset in actual
                ])
                with self.assertRaisesRegex(ValueError, "differs from its verified build"):
                    publish(build("tested"), Path("."), DIGEST)
                self.assertEqual(invoke.call_count, 1)

    @patch.dict("os.environ", {"GITHUB_RUN_ID": "42"})
    @patch("release_workflow.release_notes", return_value="Release notes\n")
    @patch("release_workflow.source_version", return_value=VERSION)
    @patch("release_workflow.tag_commit", return_value=None)
    @patch("release_workflow.release")
    @patch("release_workflow.command")
    def test_staged_files_and_checksums_come_from_the_same_verified_build(self, invoke, current, tagged, version, notes):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            expected = {}
            for relative in asset_paths(VERSION, "build"):
                file = root / relative
                file.parent.mkdir(exist_ok=True)
                file.write_bytes(relative.name.encode())
                expected[file.name] = fingerprint(file)
            actual = draft()
            current.side_effect = [None, actual]
            written = {}

            def record(*args):
                if args[2] == "upload":
                    for value in args[4:-1]:
                        file = Path(value)
                        actual["assets"].append({"name": file.name, **fingerprint(file)})
                        if file.name in {RECEIPT, "SHA256SUMS.txt"}:
                            written[file.name] = file.read_text()
                return ""

            invoke.side_effect = record
            publish(build("stage"), root, "")
            self.assertEqual([call.args[2] for call in invoke.call_args_list], ["create", "upload", "upload"])
            self.assertIn("--draft", invoke.call_args_list[0].args)
            self.assertEqual(json.loads(written[RECEIPT]),
                             {"tag": TAG, "source": SOURCE, "runId": "42", "assets": expected})
            for filename, data in expected.items():
                self.assertIn(f"{data['digest'][7:]}  {filename}\n", written["SHA256SUMS.txt"])

    @patch("release_workflow.source_version", return_value=VERSION)
    @patch("release_workflow.tag_commit", return_value=None)
    @patch("release_workflow.release", return_value=None)
    @patch("release_workflow.command")
    def test_missing_package_stops_before_any_release_mutation(self, invoke, current, tagged, version):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(FileNotFoundError):
                publish(build("stage"), Path(directory), "")
        invoke.assert_not_called()
