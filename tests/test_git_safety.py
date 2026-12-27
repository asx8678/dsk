"""Regression checks for worktree transfers and in-place drops using disposable repositories."""
from pathlib import Path
import subprocess

if __package__:
    from .test_dsk import Cli, dsk, script
else:
    from test_dsk import Cli, dsk, script


class GitSafety(Cli):
    def test_seed_and_late_patches_preserve_paths_and_bytes_with_custom_git_settings(self):
        repo = self.repo({"f.txt": "old\n", "src/f.txt": "old\n", "src/note.md": "old\n"})
        self.git(repo, "config", "diff.noprefix", "true")
        self.git(repo, "config", "color.diff", "always")
        self.git(repo, "config", "apply.whitespace", "fix")
        self.put(repo, {"src/f.txt": "seed  \n"})
        self.api.replies = [script('edit("src/f.txt", "seed", "new")\ndone("edited")')]
        _, sid = self.run_ok("--worktree", "--allow", "src/*.txt", "change src", cwd=repo)
        session = dsk.Session(sid)
        work = Path(session.head["workdir"])
        self.assertEqual((self.cat(work, "f.txt"), self.cat(work, "src/f.txt")), ("old\n", "new  \n"))
        late = "src/late\tedit.txt"
        self.put(work, {late: "mine\n"})
        (work / "src/note.md").write_bytes(b"late \xff\n")
        code, out, err = self.dsk("accept", sid, cwd=repo)
        self.assertEqual(code, 0, out + err)
        self.assertEqual((self.cat(repo, "f.txt"), self.cat(repo, "src/f.txt")), ("old\n", "new  \n"))
        self.assertEqual(self.cat(repo, late), "mine\n")
        self.assertIn(["1", "0", late], dsk.Session(sid).last("state")["changed"])
        self.assertEqual(self.cat(repo, "src/note.md"), "old\n")
        subprocess.run(["git", "apply", "-p1", Path(session.dir, "late.patch")], cwd=repo, env=self.env, check=True)
        self.assertEqual(Path(repo, "src/note.md").read_bytes(), b"late \xff\n")

    def test_drop_uses_the_nested_file_when_git_omits_prefixes(self):
        repo = self.repo({"f.txt": "new\n", "src/f.txt": "old\n"})
        self.git(repo, "config", "diff.noprefix", "true")
        self.api.replies = [script('edit("src/f.txt", "old", "new")\ndone("changed src")')]
        _, sid = self.run_ok("--allow", "src/f.txt", "change src", cwd=repo)
        code, out, err = self.dsk("reject", sid, "--drop", cwd=repo)
        self.assertEqual(code, 0, out + err)
        self.assertEqual((self.cat(repo, "f.txt"), self.cat(repo, "src/f.txt")), ("new\n", "old\n"))

    def test_accept_keeps_the_worktree_when_a_pathspec_would_include_an_unselected_child(self):
        repo = self.repo({"f.txt": "old\n", "item": "file\n"})
        self.api.replies = [script('edit("f.txt", "old", "new")\ndone("edited")')]
        _, sid = self.run_ok("--worktree", "--allow", "f.txt", "--allow", "item", "edit", cwd=repo)
        work = Path(dsk.Session(sid).head["workdir"])
        (work / "item").unlink()
        self.put(work, {"item/child.md": "outside\n"})
        code, out, err = self.dsk("accept", sid, cwd=repo)
        self.assertEqual(code, 1, out + err)
        self.assertIn("different paths", out)
        self.assertEqual((self.cat(repo, "f.txt"), self.cat(repo, "item")), ("old\n", "file\n"))
        self.assertEqual(self.cat(work, "item/child.md"), "outside\n")
        self.assertEqual(dsk.Session(sid).status(), "review")

    def test_drop_refuses_all_changes_if_the_lead_edited_a_shared_file_before_the_first_script(self):
        repo = self.repo({"f.txt": "a=1\nb=1\n"})
        self.api.between_turns[1] = lambda: self.put(repo, {"f.txt": "a=1\nb=3\n"})
        self.api.replies = [script('edit("f.txt", "a=1", "a=2")\nwrite("new.txt", "new")\ndone("done")')]
        _, sid = self.run_ok("--allow", "*.txt", "edit", cwd=repo)
        code, out, err = self.dsk("reject", sid, "--drop", cwd=repo)
        self.assertEqual(code, 1, out + err)
        self.assertIn("f.txt", out)
        self.assertEqual(dsk.Session(sid).status(), "review")
        self.assertEqual((self.cat(repo, "f.txt"), self.cat(repo, "new.txt")), ("a=2\nb=3\n", "new"))

    def test_drop_preserves_edits_while_the_reviewer_reads_the_final_change(self):
        repo = self.repo({"f.txt": "a=1\nb=1\n"})
        self.api.replies = [script('edit("f.txt", "a=1", "a=2")\ndone("done")'), '{"findings":[]}']
        self.api.between_turns[2] = lambda: self.put(repo, {"f.txt": "a=2\nb=3\n"})
        _, sid = self.run_ok("--allow", "*.txt", "--reviewer", "edit", cwd=repo)
        self.assertEqual(dsk.Session(sid).last("state")["mixed"], ["f.txt"])
        self.assertEqual(self.dsk("reject", sid, "--drop", cwd=repo)[0], 1)
        self.assertEqual(self.cat(repo, "f.txt"), "a=2\nb=3\n")
