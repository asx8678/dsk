#!/bin/sh
# Tests install.sh against a throwaway HOME. It installs this checkout, so it covers --local, --dev and
# --uninstall, and it uses no network.
#   sh tests/install_test.sh     prints install_test: ok, or FAIL: what on stderr
set -eu

checkout=$(cd "$(dirname "$0")/.." && pwd)
home=$(mktemp -d)
trap 'rm -rf "$home"' 0
mkdir -p "$home/.local/bin"
log="$home/install.log"

fail() {   # stop at the first thing that is wrong, showing what install.sh said
    echo "FAIL: $*" >&2
    if [ -s "$log" ]; then
        echo "--- install.sh said:" >&2
        sed 's/^/    /' "$log" >&2
    fi
    exit 1
}

status=0
install_status() {   # run install.sh in the throwaway HOME, keeping its output and its exit status
    status=0
    HOME="$home" "$checkout/install.sh" "$@" >"$log" 2>&1 || status=$?
    return 0
}

install_dsk() {   # run install.sh in the throwaway HOME, which must work, and keep its output for a failure
    install_status "$@"
    [ "$status" = 0 ] || fail "install.sh $* exited $status"
}

ids() {   # the plugin ids Claude Code lists
    HOME="$home" claude plugin list --json | grep '"id":' || true
}

count_ids() {   # how many dsk plugins Claude Code lists
    ids | grep -c 'dsk@' || true
}

no_dev_link() {   # ~/.claude/skills/dsk must not exist at all
    if [ -e "$home/.claude/skills/dsk" ] || [ -L "$home/.claude/skills/dsk" ]; then
        fail "$1 left ~/.claude/skills/dsk in place"
    fi
}

command_works() {   # the dsk command must run
    HOME="$home" "$home/.local/bin/dsk" --help >/dev/null 2>&1 || fail "$1: ~/.local/bin/dsk --help failed"
}

# 1. --local installs the plugin, not the link, and writes the dsk command.
install_dsk --local
ids | grep -q '"id": "dsk@asx8678"' || fail "--local did not install dsk@asx8678"
no_dev_link "--local"
command_works "--local"

# 2. A second --local does not install the plugin twice.
install_dsk --local
[ "$(count_ids)" = 1 ] || fail "the second --local left $(count_ids) dsk plugins, not one"

# 3. --dev links the checkout, and only that form of the plugin loads.
install_dsk --dev
ids | grep -q '"id": "dsk@skills-dir"' || fail "--dev did not install dsk@skills-dir"
if ids | grep -q 'dsk@asx8678'; then fail "--dev left dsk@asx8678 installed as well"; fi
[ "$(readlink "$home/.claude/skills/dsk")" = "$checkout/skill" ] || fail "the link does not point at $checkout/skill"
command_works "--dev"

# 4. --local after --dev removes the link and installs the plugin only.
install_dsk --local
no_dev_link "--local after --dev"
ids | grep -q '"id": "dsk@asx8678"' || fail "--local after --dev did not install dsk@asx8678"
if ids | grep -q 'dsk@skills-dir'; then fail "--local after --dev left dsk@skills-dir installed"; fi
[ "$(count_ids)" = 1 ] || fail "--local after --dev left $(count_ids) dsk plugins, not one"

# 5. --uninstall removes the plugin, the marketplace and the command.
install_dsk --uninstall
if ids | grep -q 'dsk@'; then fail "--uninstall left a dsk plugin: $(ids)"; fi
if HOME="$home" claude plugin marketplace list --json | grep -q 'asx8678'; then
    fail "--uninstall left the asx8678 marketplace"
fi
if [ -e "$home/.local/bin/dsk" ]; then fail "--uninstall left ~/.local/bin/dsk"; fi

# 6. --local leaves a ~/.local/bin/dsk alone when install.sh did not write it.
printf '#!/bin/sh\necho not dsk\n' >"$home/.local/bin/dsk"
chmod 755 "$home/.local/bin/dsk"
cp "$home/.local/bin/dsk" "$home/foreign"
install_dsk --local
cmp -s "$home/foreign" "$home/.local/bin/dsk" || fail "--local replaced ~/.local/bin/dsk, which install.sh did not write"

# 6b. Nor a link install.sh did not make: to the user's own dsk, or one that points nowhere. --uninstall leaves both too.
for aim in "$home/foreign" "$home/nowhere"; do
    ln -sf "$aim" "$home/.local/bin/dsk"
    install_dsk --local
    [ "$(readlink "$home/.local/bin/dsk")" = "$aim" ] || fail "--local replaced a link to $aim, which install.sh did not make"
    install_dsk --uninstall
    [ "$(readlink "$home/.local/bin/dsk")" = "$aim" ] || fail "--uninstall removed a link to $aim, which install.sh did not make"
done
[ ! -e "$home/nowhere" ] || fail "install.sh wrote through a link that pointed nowhere"
grep -q 'echo not dsk' "$home/foreign" || fail "install.sh wrote through a link to the user's own dsk"

# 7. An argument that is not a mode prints the usage and exits 2.
status=0
HOME="$home" "$checkout/install.sh" --nonsense >/dev/null 2>&1 || status=$?
[ "$status" = 2 ] || fail "install.sh --nonsense exited $status, not 2"

# 8. The dsk command skips a cache folder marked .orphaned_at, and tells the user when every folder is marked.
rm -f "$home/.local/bin/dsk"
install_dsk --local
cache="$home/.claude/plugins/cache/asx8678/dsk"
mkdir -p "$cache/0.0.1/bin"
printf '#!/bin/sh\necho orphan\n' >"$cache/0.0.1/bin/dsk"
chmod 755 "$cache/0.0.1/bin/dsk"
: >"$cache/0.0.1/.orphaned_at"   # written last, so that this folder is the newest one in the cache
HOME="$home" "$home/.local/bin/dsk" --help >"$home/out" 2>&1 || fail "the dsk command failed with an orphaned folder in the cache"
if grep -q orphan "$home/out"; then fail "the dsk command ran the folder marked .orphaned_at"; fi
grep -q 'usage: dsk' "$home/out" || fail "the dsk command did not print dsk's usage"
for folder in "$cache"/*/; do : >"$folder/.orphaned_at"; done
install_status_skip=0
HOME="$home" "$home/.local/bin/dsk" --help >"$home/out" 2>&1 || install_status_skip=$?
[ "$install_status_skip" = 1 ] || fail "the dsk command exited $install_status_skip, not 1, when every cache folder is orphaned"
grep -q 'the plugin is not installed' "$home/out" || fail "the dsk command did not say the plugin is not installed"
rm -rf "$cache/0.0.1"
rm -f "$cache"/*/.orphaned_at

# 9. --dev stops at a folder in ~/.claude/skills that is not dsk, and leaves it and the plugin alone.
mkdir -p "$home/.claude/skills/dsk"
printf 'not dsk\n' >"$home/.claude/skills/dsk/notes.txt"
install_status --dev
[ "$status" != 0 ] || fail "--dev exited 0 with a folder that is not dsk at ~/.claude/skills/dsk"
ids | grep -q '"id": "dsk@asx8678"' || fail "--dev uninstalled dsk@asx8678 before noticing the folder"
[ -f "$home/.claude/skills/dsk/notes.txt" ] || fail "--dev touched the folder that is not dsk"
rm -rf "$home/.claude/skills/dsk"

# 10. A failing `claude plugin install` says what state dsk is in, and keeps the --dev link.
install_dsk --dev
real=$(command -v claude)
mkdir -p "$home/fakebin"
printf '#!/bin/sh\nfor arg in "$@"; do\n    if [ "$arg" = install ]; then echo "fake claude: no" >&2; exit 1; fi\ndone\nexec "%s" "$@"\n' "$real" >"$home/fakebin/claude"
chmod 755 "$home/fakebin/claude"
saved_path=$PATH
PATH="$home/fakebin:$PATH"
install_status --local
PATH=$saved_path
[ "$status" != 0 ] || fail "--local exited 0 when claude plugin install failed"
grep -q 'is not installed; .* is still in place' "$log" || fail "--local did not say what state dsk is in after the failed install"
[ -L "$home/.claude/skills/dsk" ] || fail "--local removed the --dev link when its own install failed"

# 11. A copy in a project is not the user's install, so it neither blocks --local nor stops --dev.
project="$home/project"
mkdir -p "$project"
( cd "$project" && HOME="$home" claude plugin install dsk@asx8678 --scope project ) >"$log" 2>&1 || fail "could not install dsk@asx8678 at project scope for this test"
install_dsk --local
install_dsk --dev

# 12. dsk's hooks mend a dsk command an older install.sh wrote, which ran scripts/dsk.py, with the very one install.sh
#     writes now, and say so; a dsk command install.sh did not write is left alone.
cp "$home/.local/bin/dsk" "$home/current"   # the one the --dev above wrote
said="$home/said"
hook() {   # dsk's prompt hook, or with --announce its session start hook, in the throwaway HOME
    XDG_CONFIG_HOME="$home/.config" XDG_STATE_HOME="$home/.local/state" HOME="$home" \
        "$checkout/skill/bin/dsk" configure --hook --data "$home/data" "$@" >"$said" 2>&1 || fail "configure --hook $* exited non-zero"
}
mended() {   # the dsk command must be install.sh's again, and the hook must have said so in one JSON object
    cmp -s "$home/.local/bin/dsk" "$home/current" || fail "$1: the hook did not mend the dsk command into install.sh's"
    [ -x "$home/.local/bin/dsk" ] && [ ! -L "$home/.local/bin/dsk" ] || fail "$1: the mended dsk command is not an executable file"
    python3 -c 'import json, sys; assert "now runs this one" in json.load(open(sys.argv[1]))["systemMessage"]' "$said" \
        || fail "$1: the hook did not say it mended the dsk command: $(cat "$said")"
    command_works "$1"
}
cat >"$home/.local/bin/dsk" <<'OLD'
#!/bin/sh
# Written by dsk's install.sh: runs the dsk plugin that Claude Code has installed.
exec python3 "$HOME/.claude/plugins/cache/asx8678/dsk/0.10.6/scripts/dsk.py" "$@"
OLD
chmod 755 "$home/.local/bin/dsk"
hook --announce
mended "a 0.10 dsk command, at session start"
hook
cmp -s "$home/.local/bin/dsk" "$home/current" || fail "the hook changed a dsk command that was already install.sh's"
if grep -q 'now runs this one' "$said"; then fail "the hook said it mended a dsk command that needed nothing"; fi
ln -sf "$home/.claude/skills/dsk/scripts/dsk.py" "$home/.local/bin/dsk"
hook
mended "the link to scripts/dsk.py the first versions made, before a prompt"
printf '#!/bin/sh\nexec python3 "$HOME/src/dsk/skill/scripts/dsk.py" "$@"\n' >"$home/foreign"
cp "$home/foreign" "$home/.local/bin/dsk"
hook
cmp -s "$home/.local/bin/dsk" "$home/foreign" || fail "the hook rewrote a dsk command that install.sh did not write"
ln -sf "$home/foreign" "$home/.local/bin/dsk"
hook
[ "$(readlink "$home/.local/bin/dsk")" = "$home/foreign" ] || fail "the hook replaced a link to a dsk command that install.sh did not write"
rm "$home/.local/bin/dsk"
cp "$home/current" "$home/.local/bin/dsk"

# 13. Removing the development link needs neither Claude Code nor the runtimes.
mkdir "$home/offline"
for tool in dirname grep readlink rm; do ln -s "$(command -v "$tool")" "$home/offline/$tool"; done
PATH="$home/offline" install_dsk --uninstall
no_dev_link "--uninstall without claude"
[ ! -e "$home/.local/bin/dsk" ] || fail "--uninstall without claude left its launcher"
[ -f "$checkout/skill/.claude-plugin/plugin.json" ] || fail "--uninstall removed the checkout"

# 14. Neither installing nor uninstalling takes over another skill's link, including a broken one.
ln -s "$home/other/scripts/dsk.py" "$home/.local/bin/dsk"
for aim in "$home/project" "$home/nowhere"; do
    ln -s "$aim" "$home/.claude/skills/dsk"
    install_status --dev
    [ "$status" != 0 ] || fail "--dev accepted an unrelated skill link"
    install_dsk --uninstall
    [ "$(readlink "$home/.claude/skills/dsk")" = "$aim" ] || fail "--uninstall removed the unrelated skill link to $aim"
    [ -L "$home/.local/bin/dsk" ] || fail "--uninstall removed an unrelated scripts/dsk.py link"
    rm "$home/.claude/skills/dsk"
done
rm "$home/.local/bin/dsk"

# 15. If Claude fails to remove a registered plugin or marketplace, keep the launcher for a retry.
ids | grep -q '"id": "dsk@asx8678"' || fail "--uninstall removed the project installation"
( cd "$project" && HOME="$home" claude plugin uninstall dsk@asx8678 --scope project ) >"$log" 2>&1 || fail "could not remove the project's test installation"
install_dsk --local
for action in uninstall remove; do
    printf '#!/bin/sh\nfor arg in "$@"; do [ "$arg" != "%s" ] || exit 1; done\nexec "%s" "$@"\n' "$action" "$real" >"$home/fakebin/claude"
    PATH="$home/fakebin:$saved_path" install_status --uninstall
    [ "$status" != 0 ] || fail "--uninstall reported success when claude failed to $action"
    grep -q "could not $action" "$log" || fail "--uninstall did not report the failed $action"
    [ -x "$home/.local/bin/dsk" ] || fail "--uninstall removed the launcher after a failed $action"
done
install_dsk --uninstall
install_dsk --uninstall  # already gone is still success

echo "install_test: ok"
