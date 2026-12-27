// The gates around a turn and a hand-in: git snapshots of the tree, the scope that undoes changes outside --allow,
// the checks, and the stops they lead to.
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
import { Fail, cpHead, get, has, now, runSync, shell, realPath, relPath } from './base.js';
import { matcher } from './glob.js';
import { sandboxed } from './sandbox.js';
import { verdict } from './revert.js';
/** Python's os.path.join for the two parts here: absolute `b` replaces `a`. */
function pyJoin(a, b) {
    return path.isAbsolute(b) ? b : path.join(a, b);
}
/** shutil.copy2 for a file: contents, mode and both times, so git sees the index's own mtime. */
function copy2(src, dst) {
    fs.copyFileSync(src, dst);
    const st = fs.statSync(src);
    fs.chmodSync(dst, st.mode);
    fs.utimesSync(dst, st.atime, st.mtime);
}
/** shutil.move: a rename, or a copy and unlink when the destination is on another file system. */
function move(src, dst) {
    try {
        fs.renameSync(src, dst);
        return;
    }
    catch (e) {
        if (e?.code !== 'EXDEV')
            throw e;
    }
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
    }
    else if (st.isDirectory()) {
        fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true });
    }
    else {
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, st.mode);
        fs.utimesSync(dst, st.atime, st.mtime);
    }
    fs.rmSync(src, { recursive: st.isDirectory(), force: true });
}
/** Run git in `cwd` and return what it printed. A failure is a Fail that names the subcommand and gives git's own words. */
export function git(cwd, args = [], options = {}) {
    // errors="surrogateescape" in dsk.py: a diff of a file that is not UTF-8 goes back to `git apply` byte for byte.
    const done = runSync('git', args, { cwd, env: options.env ?? undefined, input: options.stdin ?? undefined, escape: true });
    if (done.code) {
        const words = done.err.trim() ? done.err.trim().split(/\s+/) : [];
        const reason = words.join(' ');
        throw new Fail(`git ${args[0]}: ${cpHead(reason, 300)}`);
    }
    return done.out;
}
/** Git --numstat --no-renames -z: only the first two tabs separate fields. The path may contain any others. */
export function numstat(text) {
    return text.split('\0').filter(Boolean).map((entry) => {
        const first = entry.indexOf('\t'), second = entry.indexOf('\t', first + 1);
        if (first < 1 || second <= first + 1 || second === entry.length - 1)
            throw new Fail('invalid git numstat record');
        return [entry.slice(0, first), entry.slice(first + 1, second), entry.slice(second + 1)];
    });
}
/** The full paths that differ between two snapshots, including both sides of a rename. */
export function changedPaths(root, before, after) {
    if (before === after)
        return [];
    return git(root, ['diff', '--name-only', '--no-renames', '-z', before, after]).split('\0').filter(Boolean);
}
/**
 * The working tree as a tree object, built in the session's own index so mine is untouched. The index is
 * kept between snapshots, so only files that changed are hashed again.
 */
export function snapshot(cwd, index) {
    const mine = pyJoin(cwd, git(cwd, ['rev-parse', '--git-path', 'index']).trim());
    if (!fs.existsSync(index) && fs.existsSync(mine)) {
        copy2(mine, index); // the index's own mtime, which git needs to spot same-second edits
    }
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(cwd, ['add', '-A'], { env });
    return git(cwd, ['write-tree'], { env }).trim();
}
/** The session's working tree as it is now, as a tree object. */
export function tree(s) {
    return snapshot(s.head['workdir'], path.join(s.dir, 'index'));
}
/** The terms of the round in flight: the last `base` record's, or the head's when the lead sent no next task. */
export function scope(s) {
    return s.last('base') || s.head;
}
/** The turn limit of the round in flight: a `reject` may set one, and then it holds for that round alone. */
export function roundLimit(recs) {
    const start = recs.findLast((r) => r['t'] === 'base' || r['t'] === 'reject');
    if (start && start['t'] === 'reject' && get(start, 'max_turns')) {
        return start['max_turns'];
    }
    return (recs.findLast((r) => r['t'] === 'base') || recs[0])['max_turns'];
}
/**
 * Attribute to the worker what changed since the tree `before`, taken just before a script or the checks
 * ran: edits anyone else makes between turns are never the worker's. Changes outside --allow are undone, and a
 * copy of what is undone stays in the session directory. Logs the result and returns the reverted paths.
 */
export function settle(s, before, turn = null) {
    if (!before) {
        return [];
    }
    const workdir = s.head['workdir'];
    const allowed = matcher(scope(s)['allow']);
    const observed = tree(s);
    const listing = git(workdir, ['diff', '--name-status', '--no-renames', '-z', before, observed]).split('\0');
    const pairs = [];
    for (let i = 0; i + 1 < listing.length; i += 2) {
        pairs.push([listing[i], listing[i + 1]]);
    }
    const calls = s.of('ledger').filter((r) => (r['turn'] ?? null) === (turn ?? null));
    const wrote = new Set();
    if (turn && !s.shelled) {
        // write() and edit() are checked when they are called, so a script that started no shell command changed
        // exactly the files it wrote: whatever else moved meanwhile is someone else's and is left alone (verdict())
        const here = realPath(workdir);
        for (const r of calls) {
            if (r['fn'] === 'write' || r['fn'] === 'edit') {
                wrote.add(relPath(realPath(pyJoin(here, r['path'] ?? r['arg'])), here)); // `path`: the whole of one the ledger cut
            }
        }
    }
    // What happens to each path is verdict()'s to say, whose laws gdp-wired proves (lib/revert.ts).
    const judged = pairs.map(([kind, p]) => ({ kind, p, verdict: verdict({ inside: allowed(p), wrote: wrote.has(p),
            script: Boolean(turn), shelled: Boolean(s.shelled) }) }));
    const outside = judged.filter((j) => j.verdict === 'undo').map((j) => [j.kind, j.p]);
    for (const [kind, p] of outside) {
        const current = pyJoin(workdir, p);
        const kept = pyJoin(path.join(s.dir, 'reverted'), p);
        let undone = 0;
        if (kind !== 'D') {
            undone = fs.lstatSync(current).mtimeMs / 1000;
            fs.mkdirSync(path.dirname(kept), { recursive: true });
            move(current, kept);
        }
        if (kind !== 'A') {
            // The path as it is, not as a pattern: restoring `src/[ab].txt` as one also restored src/a.txt, the worker's own edit.
            git(workdir, ['restore', `--source=${before}`, '--worktree', '--', ':(literal)' + p]);
        }
        if (kind === 'M') { // caches keyed on mtime and size (Python bytecode) must not mistake it for the undone edit
            const t = Math.max(now(), undone + 1);
            fs.lutimesSync(current, t, t);
        }
    }
    const reverted = outside.map(([, p]) => p);
    const touched = judged.filter((j) => j.verdict === 'worker').map((j) => j.p);
    const theirs = judged.filter((j) => j.verdict === 'theirs').map((j) => j.p);
    s.add('gate', { before, after: reverted.length ? tree(s) : observed, reverted, touched, ...(theirs.length ? { theirs } : {}) });
    return reverted;
}
/**
 * Open a window in which changes are the worker's. It is logged before anything runs, so that a run which
 * dies in the middle can still be settled by the next command on the session.
 */
export function span(s) {
    const before = scope(s)['start'] && tree(s);
    if (before) {
        s.add('span', { before });
    }
    return before;
}
/** After done(): the checks, run by dsk itself. Returns what failed, for the worker, or ''. */
export async function gates(s, cfg, env) {
    const checks = scope(s)['checks'];
    if (!checks || (Array.isArray(checks) && !checks.length)) {
        return '';
    }
    const before = span(s);
    const results = [];
    let problem = '';
    try {
        for (const cmd of checks) {
            s.add('doing', { arg: cmd });
            // In the sandbox too: a check runs what the worker wrote, such as its tests.
            // Only the end of what it printed is read back: a check may print for ten minutes, and 2,000 characters are kept.
            const [code, out] = await shell(cmd, cfg['limits']['turn_seconds'], env, s.head['workdir'], undefined, sandboxed(s, cfg), 8192);
            results.push([cmd, code]);
            if (code) {
                problem = `check failed: ${cmd} → ${code}\n${[...out].slice(-2000).join('').trim()}`;
                break;
            }
        }
    }
    finally { // also when the run is interrupted: what the checks left behind still has to be settled
        settle(s, before);
    }
    // A later check may itself edit what the first one tested. Only certify the input snapshot.
    s.add('checks', { results, tree: before });
    return problem;
}
/** The windows of this task, including corrections but excluding tasks before a continue. */
function windows(s) {
    return s.last('base') ? s.since('base', 'gate') : s.of('gate');
}
/** Snapshot the working tree. Separate the worker's files from changes only someone else made. */
export function changes(s) {
    const head = s.head;
    if (!scope(s)['start']) {
        return [null, [], []];
    }
    const end = tree(s);
    const touched = new Set(windows(s).flatMap((g) => g.touched ?? []));
    const stat = git(head['workdir'], ['diff', '--numstat', '--no-renames', '-z', scope(s)['start'], end]);
    const rows = numstat(stat);
    return [end, rows.filter(([, , p]) => touched.has(p)), rows.map((row) => row[2]).filter((p) => !touched.has(p))];
}
/** A reverse patch would undo the lead's edits too if a worker path changed outside its editing windows.
 * Compare every gap, including the time waiting for the first reply and the time before the final stop. */
function mixedPaths(s, end, changed) {
    const others = new Set();
    let previous = scope(s).start;
    const records = s.last('base') ? s.since('base', 'gate', 'state') : s.of('gate', 'state');
    for (const record of records) {
        if (record.t === 'state' && !record.end)
            continue;
        // A pre-upgrade gate has no snapshots, but its stop still anchors the next correction.
        const before = record.t === 'gate' ? record.before : record.end;
        if (previous && before) {
            for (const p of changedPaths(s.head.root, previous, before))
                others.add(p);
        }
        for (const p of record.theirs ?? [])
            others.add(p);
        previous = record.t === 'gate' ? record.after : record.end;
    }
    if (previous) {
        for (const p of changedPaths(s.head.root, previous, end))
            others.add(p);
    }
    return changed.map((row) => row[2]).filter((p) => others.has(p));
}
/** The long answer written to @answer, or else the done() summary. */
export function answerText(s, summary = "") {
    const file = path.join(s.dir, 'answer');
    if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8'); // Python's text mode translates \r\n and \r to \n
        return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    }
    return summary || (get(s.last('state') || {}, 'summary', '') ?? '');
}
/**
 * The paths the worker wrote with write() or edit() in the round in flight, sorted and relative to the working
 * directory, that are not in `changed`, still exist and that git ignores: in no diff, and gone with a worktree.
 */
export function ignoredWrites(s, changed) {
    if (!scope(s)['start']) {
        return [];
    }
    const base = s.recs.findLastIndex((r) => r['t'] === 'base');
    const tracked = new Set(changed.map((row) => row[2]));
    const workdir = realPath(s.head['workdir']);
    const paths = new Set();
    for (const r of s.recs.slice(base + 1)) {
        if (r['t'] !== 'ledger' || (r['fn'] !== 'write' && r['fn'] !== 'edit') || has(r, 'err')
            || String(r['arg']).startsWith('@')) {
            continue;
        }
        const full = realPath(pyJoin(workdir, r['path'] ?? r['arg']));
        if (full !== workdir && !full.startsWith(workdir + path.sep)) {
            continue; // outside the working directory: not the worker's to report here, and git cannot say
        }
        const rel = relPath(full, workdir);
        if (!tracked.has(rel) && fs.existsSync(full)) {
            paths.add(rel);
        }
    }
    if (!paths.size) { // one git call for the round, and none when there are no candidates
        return [];
    }
    const input = [...paths].sort().join('\0') + '\0';
    const done = runSync('git', ['check-ignore', '-z', '--stdin'], { cwd: workdir, input, escape: true });
    return done.code === 0 ? done.out.split('\0').filter((p) => p).sort() : [];
}
/** Record a stop: snapshot the tree, measure what the worker changed, log the state. */
export function halt(s, status = null, info = {}) {
    info = { ...info }; // Python's **info is a fresh dict: neither the caller's nor the previous stop's fields
    const [end, changed, other] = changes(s);
    const mixed = end && changed.length ? mixedPaths(s, end, changed) : [];
    if (mixed.length)
        info.mixed = mixed;
    if (s.head.worktree && other.length)
        info.late = other;
    const ignored = ignoredWrites(s, changed); // a hand-in of nothing but ignored files still changed the worktree
    if (ignored.length) {
        info['ignored'] = ignored;
    }
    if (s.head['web'] && has(info, 'summary')) { // research gate: a cited URL must come from search() or fetch() here
        const foundBySearch = new Set(), opened = new Set();
        for (const r of s.of('ledger')) {
            if (has(r, 'err'))
                continue;
            if (r.fn === 'fetch' && typeof r.arg === 'string')
                opened.add(r.arg.replace(/\/+$/, ''));
            // A query can itself be a URL. Only a result returned by search is evidence.
            if (r.fn === 'search' && Array.isArray(r.urls)) {
                for (const url of r.urls)
                    if (typeof url === 'string')
                        foundBySearch.add(url.replace(/\/+$/, ''));
            }
        }
        const text = answerText(s, info['summary']);
        const found = text.match(/https?:\/\/[^\s<>"'`)\]]+/g) || [];
        const cited = [...new Set(found.map((u) => u.replace(/[.,;:!?\/]+$/, '')))].sort();
        info['cited'] = cited.length;
        info['search_only'] = cited.filter((u) => foundBySearch.has(u) && !opened.has(u));
        info['unverified'] = cited.filter((u) => !opened.has(u) && !foundBySearch.has(u));
    }
    // A worktree with edits by the lead still needs accept's late-edit handling even if the worker undid its own work.
    const keep = s.head.worktree && end !== scope(s).start;
    status = status || ((changed.length || ignored.length || keep) ? 'review' : 'done');
    s.add('state', { status, end, changed, ...info });
    return status;
}
