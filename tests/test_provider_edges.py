"""Provider selection, aliases and response clocks, using the local scripted server only."""
import json
import time
from pathlib import Path

if __package__:
    from .test_dsk import Cli, dsk, script
else:
    from test_dsk import Cli, dsk, script


class ProviderEdges(Cli):
    def custom(self, model):
        """Point every endpoint, including the search-only account, at this test's server."""
        self.config.pop("route", None)
        self.config["profiles"]["official"] = dict(self.config["profiles"]["b"], key_env="DEEPSEEK_API_KEY")
        self.config["search"]["key_env"] = "DEEPSEEK_API_KEY"
        self.write_config()
        self.env.update(DEEPSEEK_API_KEY="", DSK_CUSTOM_API_KEY="", CLAUDE_PLUGIN_OPTION_PROVIDER="custom",
                        CLAUDE_PLUGIN_OPTION_CUSTOM_API_KEY="demo", CLAUDE_PLUGIN_OPTION_DEEPSEEK_API_KEY="demo-search",
                        CLAUDE_PLUGIN_OPTION_CUSTOM_BASE_URL=self.api.url + "/custom", CLAUDE_PLUGIN_OPTION_CUSTOM_MODEL=model)
        code, out, err = self.dsk("configure", "--hook", "--data", self.tmp + "/data/dsk-demo", stdin="{}")
        self.assertEqual(code, 0, out + err)

    def test_incomplete_custom_keeps_search_and_explicit_routes_available(self):
        self.custom("")
        for args in (("run", "inspect"), ("bench",), ("configure",)):
            code, out, err = self.dsk(*args)
            self.assertEqual(code, 1, out + err)
            self.assertIn("model name", out + err)
        self.assertFalse(self.api.requests)
        self.assertEqual(self.dsk("search", "docs")[0], 0)
        self.assertEqual(self.api.requests[0]["path"], "/v1/tools/search")
        self.config["route"] = ["a"]
        self.write_config()
        self.api.replies = [script('done("ok")')]
        self.run_ok("inspect")
        self.assertEqual([r["model"] for r in self.api.bodies()], ["model-a"])

    def test_missing_custom_model_leaves_a_question_for_a_later_answer(self):
        self.custom("custom-model")
        self.api.replies = [script('ask("What next?")'), script('done("ok")')]
        _, sid = self.run_ok("ask", code=2)
        self.custom("")
        code, out, err = self.dsk("answer", sid, "finish")
        self.assertEqual(code, 1, out + err)
        self.assertIn("model name", out + err)
        self.assertEqual(dsk.Session(sid).status(), "question")
        self.custom("custom-model")
        self.assertEqual(self.dsk("answer", sid, "finish")[0], 0)
        self.assertEqual([r["model"] for r in self.api.bodies()], ["custom-model"] * 2)

    def test_continue_keeps_its_model_through_a_chain_of_renames_and_back(self):
        self.api.replies = [script('done("first")'), script('done("second")'), script('done("third")')]
        _, sid = self.run_ok("inspect")
        for old, new in (("a", "green"), ("green", "lime")):
            self.assertEqual(self.dsk("provider", "rename", old, new)[0], 0)
        self.assertEqual(self.dsk("provider", "rename", "b", "a")[0], 1)
        self.assertEqual(self.dsk("continue", sid, "inspect again")[0], 0)
        self.assertEqual(self.dsk("provider", "rename", "lime", "a")[0], 0)
        self.assertEqual(self.dsk("continue", sid, "inspect once more")[0], 0)
        self.assertEqual([r["model"] for r in self.api.bodies()], ["model-a"] * 3)

    def test_an_old_route_with_two_aliases_of_one_profile_fails_over_once(self):
        self.api.replies = [script('ask("What next?")'), {"status": 502}, script('done("ok")')]
        _, sid = self.run_ok("ask", code=2)
        session = dsk.Session(sid)
        session.head["route"] = ["a", "old", "b"]
        Path(session.path).write_text("".join(json.dumps(r) + "\n" for r in session.recs))
        self.config["renamed"] = {"old": "a"}
        self.config["backoff"] = []
        self.write_config()
        self.assertEqual(self.dsk("answer", sid, "finish")[0], 0)
        self.assertEqual([r["model"] for r in self.api.bodies()], ["model-a", "model-a", "model-b"])

    def test_a_mixed_line_blocks_add_and_edit_without_rewriting_either_file(self):
        self.put(self.tmp, {"config/dsk/env": "export DSK_Z_API_KEY=demo KEY_A='demo too'\n"})
        files = [Path(self.tmp, "config/dsk", name) for name in ("config.json", "env")]
        before = [f.read_bytes() for f in files]
        for args in (("add", "z", "--url", self.api.url + "/z"), ("set", "a")):
            code, out, err = self.dsk("provider", *args, "--model", "new", "--key-stdin", stdin="demo-new")
            self.assertEqual(code, 1, out + err)
            self.assertIn("own line", out + err)
            self.assertEqual([f.read_bytes() for f in files], before)


class ProviderClocks(Cli):
    def test_the_review_deadline_keeps_findings_that_arrived_before_a_stall(self):
        self.config["limits"] = {"reviewer_seconds": 0.25, "idle_seconds": 2}
        self.write_config()
        repo = self.repo({"f.txt": "old\n"})
        finding = {"severity": "minor", "path": "f.txt", "quote": "new", "input": "demo",
                   "actual": "new", "expected": "upper case", "fix": "capitalize"}
        self.api.replies = [script('edit("f.txt", "old", "new")\ndone("ok")'),
                            {"content": json.dumps({"findings": [finding]})[:-2], "stall": 0.6}]
        _, sid = self.run_ok("--allow", "f.txt", "--reviewer", "edit", cwd=repo)
        review = dsk.Session(sid).last("reviewer")
        self.assertTrue(review["cut"])
        self.assertEqual([f["quote"] for f in review["findings"]], ["new"])

    def test_an_idle_timeout_still_retries_the_same_turn(self):
        self.config["limits"] = {"reply_seconds": 3, "idle_seconds": 0.2}
        self.write_config()
        self.api.replies = [dict(script('done("late")'), stall=0.5), script('done("retry")')]
        out, sid = self.run_ok("--profile", "a", "inspect")
        self.assertIn("answer:  retry", out)
        self.assertEqual(len(dsk.Session(sid).of("result")), 1)
        first, second = self.api.chats()
        self.assertEqual(first["raw"], second["raw"])

    def test_heartbeats_do_not_extend_a_reply_or_allow_the_late_script_to_run(self):
        self.config["limits"] = {"reply_seconds": 0.2, "idle_seconds": 2}
        self.write_config()
        original = self.api.stream_reply

        def with_heartbeats(reply, *args):
            if reply.get("heartbeat"):
                for line in original(reply, *args):
                    if '"finish_reason": "tool_calls"' in line:
                        break
                    yield line
                for _ in range(12):
                    time.sleep(0.04)
                    yield ": waiting"
                yield "data: [DONE]"
            else:
                yield from original(reply, *args)

        self.api.stream_reply = with_heartbeats
        self.api.replies = [dict(script('done("late")'), heartbeat=True), script('done("on time")')]
        out, sid = self.run_ok("--profile", "a", "--effort", "high", "inspect")
        self.assertIn("answer:  on time", out)
        self.assertTrue(dsk.Session(sid).of("result")[0]["slow"])
        self.assertEqual([r["reasoning_effort"] for r in self.api.bodies()], ["high", "low"])
        self.assertEqual(self.api.bodies()[1]["messages"][2], dsk.TIMED_OUT_REPLY)

    def test_a_json_body_after_the_deadline_is_a_cut_turn_even_with_stream_off(self):
        self.config["limits"] = {"reply_seconds": 0.15, "idle_seconds": 2}
        self.config["profiles"]["a"]["extra"] = {"stream": False}
        self.write_config()
        handler = self.api.httpd.RequestHandlerClass
        original = handler.end_headers

        def slow_body(request):
            original(request)
            time.sleep(0.4)

        handler.end_headers = slow_body
        self.api.replies = [script('done("late")')]
        _, sid = self.run_ok("--profile", "a", "--max-turns", "1", "inspect", code=3)
        self.assertTrue(dsk.Session(sid).last("result")["slow"])
        self.assertEqual(len(self.api.chats()), 1)
