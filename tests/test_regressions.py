"""End-to-end regressions using temporary repositories and a loopback provider."""
import json
from pathlib import Path
import shutil
import subprocess
import threading
import time
import unittest

if __package__:
    from .test_dsk import Cli, dsk, script
else:
    from test_dsk import Cli, dsk, script

ROOT = Path(__file__).resolve().parents[1]


class ReviewRegressions(Cli):
    def command(self, *args, cwd=None, expected=0, stdin=None):
        code, out, err = self.dsk(*args, cwd=cwd, stdin=stdin)
        self.assertEqual(code, expected, out + err)
        return out

    def test_01_accept_uses_the_reviewed_path_with_diff_noprefix(self):
        repo = self.repo({"f.txt": "old\n", "src/f.txt": "old\n"})
        subprocess.run(["git", "config", "--local", "diff.noprefix", "true"],
                       check=True, cwd=repo, env=self.env)
        self.api.replies = [script('edit("src/f.txt", "old", "new")\ndone("changed src")')]
        _, sid = self.run_ok("--worktree", "--allow", "src/f.txt", "change src", cwd=repo)
        self.command("accept", sid, cwd=repo)
        self.assertEqual((self.cat(repo, "f.txt"), self.cat(repo, "src/f.txt")), ("old\n", "new\n"))

    def test_02_drop_preserves_an_edit_between_turns_to_the_same_file(self):
        repo = self.repo({"f.txt": "a=1\nb=1\n"})
        self.api.replies = [script('edit("f.txt", "a=1", "a=2")'), script('done("changed a")')]
        self.api.between_turns[2] = lambda: self.put(repo, {"f.txt": "a=2\nb=3\n"})
        _, sid = self.run_ok("--allow", "f.txt", "update a", cwd=repo)
        code, out, err = self.dsk("reject", sid, "--drop", cwd=repo)
        # Both conservative conflict refusal and a worker-only reversal are safe.
        self.assertIn(code, (0, 1), out + err)
        self.assertEqual(self.cat(repo, "f.txt"), "a=1\nb=3\n" if code == 0 else "a=2\nb=3\n")

    def test_03_worktree_keeps_lead_edits_when_the_worker_undoes_its_only_change(self):
        repo = self.repo({"f.txt": "old\n"})
        self.api.replies = [script('edit("f.txt", "old", "new")\ndone("new")'),
                            script('edit("f.txt", "new", "old")\ndone("restored")')]
        _, sid = self.run_ok("--worktree", "--allow", "*.txt", "edit f", cwd=repo)
        tree = Path(dsk.Session(sid).head["workdir"])
        self.put(tree, {"late.txt": "lead in scope\n", "late.md": "lead out of scope\n"})
        out = self.command("reject", sid, "restore f", cwd=repo)
        self.assertTrue((tree / "late.txt").exists() and (tree / "late.md").exists(), out)
        self.assertEqual(dsk.Session(sid).status(), "review")
        self.command("accept", sid, cwd=repo)
        self.assertEqual(self.cat(repo, "late.txt"), "lead in scope\n")
        self.assertIn("lead out of scope", self.cat(dsk.Session(sid).dir, "late.patch"))

    def test_04_a_confirmed_reply_cannot_reuse_checks_after_the_tree_changes(self):
        repo = self.repo({"f.txt": "a=1\n"})
        handin = script('write("f.txt", "a=2\\n")\ndone("two")')
        self.api.replies = [handin, handin]
        self.api.between_turns[2] = lambda: self.put(repo, {"f.txt": "a=3\n"})
        code, out, err = self.dsk("run", "--allow", "f.txt", "--effort", "high", "--recheck",
                                  "--max-turns", "2", "--check", "grep -qx a=2 f.txt", "set two", cwd=repo)
        self.assertIn(code, (0, 1, 3), out + err)
        self.assertEqual(self.cat(repo, "f.txt"), "a=3\n", "The writer must not be replayed.")
        self.assertNotIn("grep -qx a=2 f.txt → 0", out, out)

    def test_05_incomplete_custom_setup_never_reports_ready_on_official(self):
        Path(self.tmp, "config/dsk/config.json").unlink()
        self.env.update(DEEPSEEK_API_KEY="", DSK_CUSTOM_API_KEY="",
                        CLAUDE_PLUGIN_OPTION_PROVIDER="custom",
                        CLAUDE_PLUGIN_OPTION_CUSTOM_API_KEY="demo-custom",
                        CLAUDE_PLUGIN_OPTION_DEEPSEEK_API_KEY="demo-search-only")
        for missing in ("MODEL", "BASE_URL"):
            with self.subTest(missing=missing):
                self.env.update(CLAUDE_PLUGIN_OPTION_CUSTOM_BASE_URL=self.api.url + "/custom",
                                CLAUDE_PLUGIN_OPTION_CUSTOM_MODEL="custom-demo")
                self.env["CLAUDE_PLUGIN_OPTION_CUSTOM_" + missing] = ""
                self.dsk("configure", "--hook", "--announce", "--data", self.tmp + "/data/dsk-demo",
                         stdin='{"hook_event_name":"SessionStart"}')
                _, out, err = self.dsk("configure")
                self.assertNotIn("ready · official", out + err)
                self.assertIn("custom", (out + err).lower())

    def test_06_rename_preserves_a_paused_sessions_original_provider(self):
        self.api.replies = [script('ask("What next?")'), script('done("answered")')]
        _, sid = self.run_ok("ask first", code=2)
        self.command("provider", "rename", "a", "green")
        # Rejecting reuse of the alias is also fine.
        self.dsk("provider", "rename", "b", "a")
        self.command("answer", sid, "finish")
        self.assertEqual(self.api.bodies()[-1]["model"], "model-a")

    def test_07_review_packet_shows_a_file_reverted_since_the_previous_review(self):
        repo = self.repo({"a.txt": "base-a\n", "b.txt": "base-b\n"})
        self.api.replies = [script('edit("a.txt","base-a","new-a")\nedit("b.txt","base-b","new-b")\ndone("both")'),
                            script('edit("a.txt","new-a","base-a")\ndone("restored A")')]
        _, sid = self.run_ok("--allow", "*.txt", "edit both", cwd=repo)
        self.command("reject", sid, "restore A only", cwd=repo)
        packet = self.command("show", sid, "--review", cwd=repo)
        full = self.command("show", sid, "--diff", cwd=repo)
        self.assertIn("+new-b", full)
        self.assertNotIn("+base-a", full)
        self.assertTrue({"-new-a", "+base-a"} <= set(packet.splitlines()), packet)

    def test_08_a_question_in_a_new_round_does_not_claim_previous_checks(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('edit("f.txt","one","two")\ndone("done")'),
                            script('edit("f.txt","two","three")\nask("Next?")')]
        _, sid = self.run_ok("--allow", "f.txt", "--check", "grep -qx two f.txt", "set two", cwd=repo)
        self.command("accept", sid, cwd=repo)
        self.command("continue", sid, "--check", "grep -qx three f.txt", "set three", expected=2, cwd=repo)
        self.assertEqual(json.loads(self.command("show", sid, "--json", cwd=repo))["checks"], [])

    def test_09_torn_final_record_does_not_corrupt_the_next_write(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('edit("f.txt","one","two")\ndone("two")')]
        _, sid = self.run_ok("--allow", "f.txt", "set two", cwd=repo)
        path = Path(dsk.Session(sid).path)
        fragment = b'{"t":"sta' + bytes([0xe2, 0x80])  # a split UTF-8 character
        with path.open("ab") as log:
            log.write(fragment)
        self.command("show", sid, cwd=repo)
        self.assertTrue(path.read_bytes().endswith(fragment))
        self.command("accept", sid, cwd=repo)
        self.assertEqual([file.read_bytes() for file in path.parent.glob("log.jsonl.partial-*")], [fragment])
        self.assertEqual(json.loads(self.command("show", sid, "--json", cwd=repo))["status"], "accepted")

    def test_10_fresh_status_prints_empty_jobs(self):
        self.assertEqual(json.loads(self.command("status", "--json")), {"jobs": []})

    def test_11_a_recent_round_is_visible_on_an_old_session(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('done("read")'), script('edit("f.txt","one","two")\ndone("two")')]
        _, sid = self.run_ok("inspect", cwd=repo)
        saved = dsk.Session(sid)
        saved.head["created"] = time.time() - 25 * 3600
        Path(saved.path).write_text("".join(json.dumps(rec) + "\n" for rec in saved.recs), encoding="utf-8")
        self.command("continue", sid, "--allow", "f.txt", "edit now", cwd=repo)
        jobs = json.loads(self.command("status", "--json", cwd=repo))["jobs"]
        self.assertIn((sid, "review", "edit now"), [(j["id"], j["status"], j["brief"]) for j in jobs])

    def test_12_session_cost_accounts_for_the_independent_reviewer(self):
        self.config["profiles"]["a"]["price"] = {"in": 1, "out": 1, "cached": 1}
        self.write_config()
        usage = {"prompt_tokens": 1000, "completion_tokens": 1000, "prompt_cache_hit_tokens": 0}
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [dict(script('edit("f.txt","one","two")\ndone("two")'), usage=usage),
                            {"content": '{"findings":[]}', "usage": usage}]
        _, sid = self.run_ok("--allow", "f.txt", "--reviewer", "set two", cwd=repo)
        self.assertEqual(len(self.api.chats()), 2)
        for data in (json.loads(self.command("show", sid, "--json", cwd=repo)),
                     json.loads(self.command("stats", sid, "--json", cwd=repo))["sessions"][0]):
            self.assertAlmostEqual(data["worker_cost"], 0.002)
            self.assertAlmostEqual(data["reviewer_cost"], 0.002)
            self.assertAlmostEqual(data["cost"], 0.004)

    def test_13_json_response_cannot_exceed_the_reply_deadline(self):
        self.config["limits"] = {"reply_seconds": 0.05, "idle_seconds": 3}
        self.write_config()
        self.api.delays["a"] = 0.25
        self.api.replies = [dict(script('done("late result")'), json=True)]
        code, out, err = self.dsk("run", "--max-turns", "1", "--profile", "a", "answer quickly")
        self.assertNotIn("answer:  late result", out, out + err)
        self.assertNotEqual(code, 0, out + err)

    def test_14_bench_respects_one_slot_shared_by_two_profiles(self):
        self.config["profiles"]["a"]["max_sessions"] = 1
        self.config["profiles"]["b"].update(base_url=self.api.url + "/a", key_env="KEY_A", max_sessions=1)
        self.write_config()
        original = self.api.answer
        guard = threading.Lock()
        active = peak = 0

        def observed(*args):
            nonlocal active, peak
            with guard:
                active += 1
                peak = max(active, peak)
            try:
                time.sleep(0.15)
                return original(*args)
            finally:
                with guard:
                    active -= 1

        self.api.answer = observed
        self.api.replies = ["ok"] * 4
        self.command("bench")
        self.assertEqual(peak, 1)

    def test_15_tab_in_a_filename_survives_the_git_numstat_parser(self):
        name = "a\tb.txt"
        repo = self.repo({name: "old\n"})
        self.api.replies = [script(f'edit({name!r}, "old", "new")\ndone("edited")')]
        out, sid = self.run_ok("--worktree", "--allow", "*.txt", "edit the file", cwd=repo)
        self.assertEqual(dsk.Session(sid).status(), "review", out)
        self.command("accept", sid, cwd=repo)
        self.assertEqual(self.cat(repo, name), "new\n")

    def test_16_distinct_provider_names_have_distinct_settings(self):
        def add(name):
            return self.dsk("provider", "add", name, "--url", self.api.url + "/" + name,
                            "--model", "model", "--key-stdin", stdin="placeholder-" + name)

        self.assertEqual(add("east-us")[0], 0)
        code, _, _ = add("east_us")
        if code == 0:
            profiles = json.loads(self.cat(self.tmp, "config/dsk/config.json"))["profiles"]
            self.assertNotEqual(profiles["east-us"]["key_env"], profiles["east_us"]["key_env"])
        self.assertIn("placeholder-east-us", self.cat(self.tmp, "config/dsk/env"))

    def test_17_editing_a_shared_env_line_preserves_other_settings(self):
        self.put(self.tmp, {"config/dsk/env": "export KEY_A=demo-one KEY_B=demo-two\n"})
        self.dsk("provider", "set", "a", "--key-stdin", stdin="demo-replacement")
        self.assertIn("demo-two", self.cat(self.tmp, "config/dsk/env"))

    def test_18_empty_search_results_do_not_verify_the_query_as_a_source(self):
        self.api.search_results = []
        url = "https://example.invalid/no-results"
        self.api.replies = [script(f'search("{url}")\ndone("See {url}")')]
        out, _ = self.run_ok("--web", "look for a source")
        self.assertIn("1 unverified", out, out)

    @unittest.skipUnless(shutil.which("claude"), "optional test requires claude plugin test")
    def test_19_display_shows_the_final_check_and_reviewer_finding(self):
        repo = self.repo({"f.txt": "one\n"})
        finding = {"severity": "major", "path": "f.txt", "quote": "two", "input": "a demo",
                   "actual": "two", "expected": "two with a note", "fix": "add a note"}
        self.api.replies = [script('edit("f.txt","one","two")\ndone("first")'),
                            json.dumps({"findings": [finding]}),
                            script('edit("f.txt","two","three")\ndone("second")')]
        _, sid = self.run_ok("--allow", "f.txt", "--check", "grep -qx two f.txt", "--reviewer",
                             "--max-turns", "2", "change one to two", cwd=repo, code=3)
        packet = self.command("show", sid, "--review", cwd=repo)
        self.assertIn("grep -qx two f.txt → 1", packet)
        self.assertIn("R1-F1", packet)
        # Use the existing render harness in a disposable copy, with a real CLI packet.
        plugin = Path(self.tmp, "plugin")
        shutil.copytree(ROOT / "skill", plugin, ignore=shutil.ignore_patterns("node_modules", "__pycache__"))
        with (plugin / "tests/jobs.test.tsx").open("a", encoding="utf-8") as file:
            file.write("""
test('CLI evidence is visible in the review card', async ($, on) => {
  await start($, on, [])
  const ui = await $.ui.mount({ ...result('review-fixture', %s), surface: 'terminal' })
  const rows = (await rowsOf(ui)).join('\\n')
  await ui.unmount()
  expect(rows).toContain('grep -qx two f.txt')
  expect(rows).toContain('R1-F1')
})
""" % json.dumps(packet))
        proc = subprocess.run(["claude", "plugin", "test", str(plugin)], cwd=self.tmp,
                              env={**self.env, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"},
                              text=True, capture_output=True, timeout=90)
        self.assertEqual(proc.returncode, 0, (proc.stdout + proc.stderr)[-1400:])


class ReviewEvidence(Cli):
    def test_pre_upgrade_stop_anchors_the_next_correction(self):
        repo = self.repo({"f.txt": "a=1\nb=1\n"})
        self.api.replies = [script('edit("f.txt","a=1","a=2")\ndone("first")'),
                            script('edit("f.txt","a=2","a=3")\ndone("corrected")')]
        _, sid = self.run_ok("--allow", "f.txt", "change a", cwd=repo)
        saved = dsk.Session(sid)
        for rec in saved.of("gate"):
            rec.pop("before", None)
            rec.pop("after", None)
        Path(saved.path).write_text("".join(json.dumps(r) + "\n" for r in saved.recs), encoding="utf-8")
        self.put(repo, {"f.txt": "a=2\nb=3\n"})
        self.assertEqual(self.dsk("reject", sid, "set a to 3", cwd=repo)[0], 0)
        self.assertEqual(self.dsk("reject", sid, "--drop", cwd=repo)[0], 1)
        self.assertEqual(self.cat(repo, "f.txt"), "a=3\nb=3\n")

    def test_an_edit_in_a_later_check_invalidates_an_earlier_pass(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('edit("f.txt","one","two")\ndone("first")')]
        out, sid = self.run_ok("--allow", "f.txt", "--check", "grep -qx two f.txt", "--check",
                               "echo three > f.txt", "change file", cwd=repo)
        self.assertNotIn("grep -qx two f.txt → 0", out)
        data = json.loads(self.dsk("show", sid, "--json", cwd=repo)[1])
        self.assertTrue(data["checks_stale"])
        self.assertEqual(data["checks"], [])

    def test_a_failed_second_check_cannot_be_promoted_to_a_pass(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('edit("f.txt","one","two")\ndone("first")'), script('done("confirmed")')]
        marker = Path(self.tmp, "ran")
        out, sid = self.run_ok("--allow", "f.txt", "--recheck", "--effort", "high", "--max-turns", "2",
                               "--check", f"test ! -f '{marker}' && touch '{marker}'", "change file", cwd=repo, code=3)
        self.assertEqual(dsk.Session(sid).status(), "limit", out)
        self.assertIn("→ 1", out)

    def test_file_change_during_independent_review_invalidates_the_verdict(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('edit("f.txt","one","two")\ndone("first")'), '{"findings":[]}']
        self.api.between_turns[2] = lambda: self.put(repo, {"f.txt": "three\n"})
        out, sid = self.run_ok("--allow", "f.txt", "--check", "test -s f.txt", "--reviewer", "change file", cwd=repo)
        self.assertEqual(len(dsk.Session(sid).of("checks")), 2)
        self.assertIn("files changed since the last review", out)
        data = json.loads(self.dsk("show", sid, "--json", cwd=repo)[1])
        self.assertTrue(data["reviewer"]["stale"])
        self.assertFalse(data["checks_stale"])

    def test_continue_leaves_notes_and_reverted_paths_with_the_original_task(self):
        repo = self.repo({"f.txt": "one\n", "g.txt": "other\n"})
        self.api.replies = [script('note("old task")\nsh("echo changed > g.txt")\nedit("f.txt","one","two")\ndone("first")'),
                            script('edit("f.txt","two","three")\ndone("second")')]
        _, sid = self.run_ok("--allow", "f.txt", "change file", cwd=repo)
        self.assertEqual(dsk.Session(sid).last("gate")["reverted"], ["g.txt"])
        self.assertEqual(self.dsk("accept", sid, cwd=repo)[0], 0)
        self.assertEqual(self.dsk("continue", sid, "change it again", cwd=repo)[0], 0)
        data = json.loads(self.dsk("show", sid, "--json", cwd=repo)[1])
        self.assertEqual((data["notes"], data["reverted"]), ([], []))

    def test_corrupt_complete_record_is_reported_without_hiding_other_jobs(self):
        repo = self.repo({"f.txt": "one\n"})
        self.api.replies = [script('done("first")'), script('edit("f.txt","one","two")\ndone("second")')]
        _, broken = self.run_ok("--owner", "lead", "inspect", cwd=repo)
        _, pending = self.run_ok("--owner", "lead", "--allow", "f.txt", "change", cwd=repo)
        log = Path(dsk.Session(broken).path)
        damaged = log.read_bytes() + b'{"t":\n'
        log.write_bytes(damaged)
        code, out, err = self.dsk("continue", broken, "next", cwd=repo)
        self.assertEqual(code, 1)
        self.assertIn("malformed record", out + err)
        self.assertEqual(log.read_bytes(), damaged)
        code, _, err = self.dsk("status", "--hook", stdin='{"session_id":"lead"}')
        self.assertEqual(code, 2)
        self.assertIn(pending, err)
        self.assertEqual([j["id"] for j in json.loads(self.dsk("status", "--json")[1])["jobs"]], [pending])

    def test_a_search_result_is_distinguished_from_an_opened_page(self):
        url = "https://example.invalid/found"
        self.api.search_results = [{"title": "T", "url": url, "date": None, "summary": "a result"}]
        self.api.replies = [script(f'search("find")\ndone("See {url}")')]
        out, sid = self.run_ok("--web", "look for a source")
        self.assertIn("1 from search results only, 0 opened", out)
        data = json.loads(self.dsk("show", sid, "--json")[1])
        self.assertEqual((data["search_only"], data["unverified"]), ([url], []))


if __name__ == "__main__":
    unittest.main()
