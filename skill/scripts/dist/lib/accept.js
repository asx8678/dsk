// Settling a session's work: dsk accept and dsk reject, the worktrees a run works in, and the lock that keeps one
// in-place run per tree.
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
import { Fail, G, STATE, dumps, encodeEscaped, flock, get, print, runSync, sha256 } from './base.js';
import { chooseProfile, close, drive, resume, slurp } from './commands.js';
import { changedPaths, git, numstat, scope, snapshot, tree } from './gates.js';
import { matcher } from './glob.js';
/** Remove a session's worktree and branch. Best effort: either may already be gone. */
export function removeWorktree(head) {
    for (const args of [['worktree', 'remove', '--force', head.workdir], ['branch', '-D', `dsk/${head.id}`]])
        runSync('git', args, { cwd: head.root });
}
/** One dsk process at a time may change a tree in place: a run undoes what leaves its scope while its scripts
 * execute, and that must never be another run's work. A worktree run needs this only when `accept` applies it. */
export function treeLock(root) {
    fs.mkdirSync(STATE, { recursive: true });
    const name = 'tree-' + sha256(String(root)).slice(0, 12);
    return flock(path.join(STATE, name), 'another dsk run is working in this tree: wait for it, or use --worktree');
}
/** The --allow patterns that name paths git ignores. Each is tried on a sample path, the pattern with an `x` in
 * place of every wildcard, so `docs/*.md` is asked as `docs/x.md`: a rule may ignore a folder and spare some of its
 * files. The sample need not exist. */
export function ignoredPatterns(root, globs) {
    const found = [];
    for (const pattern of globs) {
        const sample = String(pattern).replace(/\*+|\?|\[[^\]]*\]/g, 'x');
        if (runSync('git', ['check-ignore', '-q', '--', sample], { cwd: root }).code === 0)
            found.push(pattern);
    }
    return found;
}
/** A worktree hands in only what git tracks or would track: accept applies a git diff and the worktree is then
 * deleted, so a file written to an ignored path there is lost without a word. Such a task has to run in place. */
export function refuseIgnored(root, globs) {
    const found = ignoredPatterns(root, globs);
    if (found.length)
        throw new Fail(`--allow ${found.join(', ')} names paths git ignores, and a worktree run cannot hand those in: dsk accept applies only what git tracks, and the worktree is then deleted. Run this task without --worktree`);
}
const APPLY = ['apply', '-p1', '--whitespace=nowarn'];
/** Generate a patch with fixed prefixes independent of git's display settings. Ask apply which paths it
 * parsed before changing anything: for example, stripping a component from src/f.txt could change f.txt. */
function patchFor(root, before, after, files) {
    const expected = new Set(files ?? changedPaths(root, before, after));
    if (!expected.size)
        return { patch: '', rows: [] };
    const paths = files ? files.map((p) => ':(literal)' + p) : [];
    const patch = git(root, ['diff', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
        '--src-prefix=a/', '--dst-prefix=b/', before, after, '--', ...paths]);
    const rows = numstat(git(root, [...APPLY, '--numstat', '-z'], { stdin: patch }));
    const actual = new Set(rows.map((row) => row[2]));
    if (actual.size !== expected.size || [...actual].some((p) => !expected.has(p)))
        throw new Fail('the git patch targets different paths from the selected changes, nothing was applied');
    return { patch, rows };
}
/** A worktree at `workdir`, on branch dsk/<id>, holding the main tree as it is now, uncommitted state and all. */
export function makeWorktree(s, root, workdir) {
    if (runSync('git', ['-C', root, 'rev-parse', '--verify', '-q', 'HEAD']).code)
        throw new Fail('--worktree needs a commit to start from, and this repository has none: '
            + 'make a first commit (git add -A && git commit -m start), or run without --worktree');
    const { patch } = patchFor(root, 'HEAD', snapshot(root, path.join(s.dir, 'index.main')));
    git(root, ['worktree', 'add', '-q', '-b', `dsk/${s.id}`, workdir, 'HEAD']);
    if (patch)
        git(workdir, APPLY, { stdin: patch });
}
/**
 * `dsk accept`: mark the work as reviewed. A worktree session's change is applied to the main tree as the worktree
 * stands, the lead's own edits inside --allow included, and the worktree goes; a change made in place is there already.
 */
export function cmdAccept(args, cfg) {
    const s = resume(args.id, 'accept');
    const st = s.last('state');
    const head = s.head;
    let saved = '';
    const late = [];
    if (head.worktree) {
        s.treeLock = treeLock(head.root);
        const start = scope(s).start;
        let now = st.end;
        let files = st.changed.map((entry) => entry[2]);
        if (fs.existsSync(head.workdir) && fs.statSync(head.workdir).isDirectory() && get(st, 'end')) {
            // The lead can edit the worktree, with a gofmt or a one-line fix: apply the worktree as it stands.
            const allowed = matcher(scope(s).allow);
            now = tree(s);
            const worker = new Set(files);
            const current = changedPaths(head.root, start, now);
            // The lead's edits are what moved after the last stop, and what differs from the start without being the
            // worker's: an edit made between two rounds is already in the tree of the last stop.
            const after = [...new Set([...changedPaths(head.root, st.end, now), ...current.filter((p) => !worker.has(p))])];
            const inside = after.filter((p) => allowed(p));
            const outside = current.filter((p) => !allowed(p));
            files = current.filter((p) => allowed(p));
            if (outside.length) { // not mine to apply, but it must not die with the worktree either
                saved = patchFor(head.root, start, now, outside).patch;
                late.push(`late:    not applied, outside --allow: ${outside.join(', ')} (kept as ${path.join(s.dir, 'late.patch')})`);
            }
            if (inside.length) {
                late.unshift(`late:    included your edits in the worktree: ${inside.join(', ')}`);
            }
        }
        const { patch, rows } = patchFor(head.root, start, now, files);
        try {
            if (patch)
                git(head.root, APPLY, { stdin: patch });
        }
        catch (e) { // git apply is all-or-nothing, so the main tree is untouched
            if (e instanceof Fail)
                throw new Fail(`conflict, nothing was applied and the session is still open (${e.message})`);
            throw e;
        }
        if (saved) { // written only once nothing can fail any more, just before the worktree goes
            fs.writeFileSync(path.join(s.dir, 'late.patch'), encodeEscaped(saved));
        }
        removeWorktree(head);
        // close() copies the last state, which must say what was applied, including the lead's late edits.
        st.end = now;
        st.changed = rows;
        delete st.late;
    }
    close(s, 'accepted');
    const count = st.changed.length;
    const where = head.worktree ? 'applied to your working tree, uncommitted' : 'already in your working tree';
    print(`dsk ${s.id} · accepted · ${count} file${count === 1 ? '' : 's'} ${where}`);
    for (const line of late)
        print(line);
    return 0;
}
/**
 * `dsk reject`: send the lead's defects back into the session, which starts a new round, or with --drop discard the
 * work: the worktree goes, or a change made in place is taken out of the tree again.
 */
export async function cmdReject(args, cfg) {
    if ((Number(Boolean(args.text)) + Number(Boolean(args.brief)) + Number(Boolean(args.drop))) !== 1)
        throw new Fail('give the defects as "text" or with --brief FILE, or --drop to discard the work, not two of them');
    const text = args.text || (args.brief ? slurp(args.brief) : '');
    if (args.drop && args.profile)
        throw new Fail('--profile chooses the provider of the next round, and --drop has none');
    if (args.drop && args.max_turns)
        throw new Fail('--max-turns sets the turn limit of the next round, and --drop has none');
    if (!args.drop) {
        const s = resume(args.id, 'reject');
        chooseProfile(s, cfg, args.profile);
        s.add('reject', { text, max_turns: args.max_turns ?? null });
        s.add('round');
        let extra = '\n\nthe lead reviewed this and rejected it. Fix these defects:\n' + text;
        if (args.max_turns)
            extra += `\n\nturn limit for this round: ${args.max_turns}`;
        return await drive(s, cfg, extra);
    }
    const s = resume(args.id, 'drop');
    const head = s.head;
    if (head.worktree)
        removeWorktree(head);
    else if (head.start) {
        const st = s.last('state');
        if (st.mixed?.length)
            throw new Fail(`edits outside the worker's turns also changed ${st.mixed.join(', ')}, nothing was reverted. Review the changes by hand`);
        const files = (st.changed ?? []).map((row) => row[2]);
        const { patch } = patchFor(head.root, scope(s).start, st.end, files);
        try {
            if (patch)
                git(head.root, [...APPLY, '-R'], { stdin: patch });
        }
        catch (e) {
            if (e instanceof Fail)
                throw new Fail(`the tree has moved since the run, nothing was reverted (${e.message})`);
            throw e;
        }
    }
    close(s, 'dropped');
    print(G.json ? dumps({ id: s.id, status: 'dropped' })
        : `dsk ${s.id} · dropped · the worker's changes were discarded`);
    return 0;
}
