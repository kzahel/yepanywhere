#!/usr/bin/env python3
"""Move a provider's storage directory to another disk without orphaning
the sessions YA has saved against it.

YA identifies a native session by its store's physical directory, resolved
through symlinks, so a store moved behind a same-path symlink counts as a
different store: saved sessions stop resuming and may be listed twice. This
tool moves the directory, leaves the symlink, and rewrites every reference
to the old physical path that YA holds.

Nothing here names a table. References are found by scanning every text
column of every SQLite database, and every JSON file, under the YA data
directory. A value is rewritten only when the old directory is the start of
a path: the whole column value, or a whole string inside a JSON value.
Prose that merely mentions the path (transcript text, excerpts) is left
alone and reported.

    relocate-provider-store.py plan  --from ~/.gemini --to /local/me/.gemini
    relocate-provider-store.py apply --from ~/.gemini --to /local/me/.gemini
    relocate-provider-store.py undo  <backup directory printed by apply>

Run `apply` and `undo` only with the YA server stopped and the provider
quiet; both refuse while any process holds a file open under the store or
has one of YA's databases open. `plan` changes nothing and is safe any time.

    relocate-provider-store.py kill --from ~/.gemini

`kill` ends every process that would make `apply` refuse: SIGTERM, then
SIGKILL, and again with its parent for anything that is restarted. Stop
things in an orderly way first; this is for what remains.

`apply` backs up every file it will rewrite, copies the store, renames the
original aside (it is not deleted), links the old path to the copy, then
rewrites references. `undo` restores the backed-up files and puts the
original directory back. The copy is left in place for inspection; whatever
the provider wrote into it after the move is not carried back.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

# Not YA's own references: earlier backups, logs, and frozen copies of
# project content that a public share publishes as it was.
SKIP_DIRS = {"backups", "logs", "public-shares"}
MAX_JSON_FILE_BYTES = 64 * 1024 * 1024
MANIFEST = "relocation.json"


def fail(message: str) -> None:
    sys.exit(f"relocate-provider-store: {message}")


class Rewriter:
    """Rewrites path references from one directory to another."""

    def __init__(self, old: str, new: str) -> None:
        for path in (old, new):
            if json.dumps(path)[1:-1] != path:
                fail(f"path needs JSON escaping, which is not handled: {path}")
        self.old, self.new = old, new
        # A JSON string that starts with the directory: an opening quote that
        # is not itself escaped, then the directory, then a path boundary.
        self.json_leaf = re.compile(r'(?<!\\)"' + re.escape(old) + r'(?=[/"])')
        # The directory as a whole path inside a composite key such as
        # `0:<scope>|1:<scope>`: not the tail of a longer path or name, and
        # followed by a deeper path or by the end of the path.
        self.key_part = re.compile(
            r"(?<![\w.~/-])" + re.escape(old) + r"(?=/|[^\w.~-]|$)"
        )

    def rewrite(self, value: str) -> str:
        """The value with references rewritten; unchanged when it has none."""
        if value[:1] in "{[":
            try:
                json.loads(value)
            except ValueError:
                return value
            return self.json_leaf.sub('"' + self.new, value)
        # A key or path has no whitespace; text that has some is prose that
        # mentions the path, which still reaches the store through the link.
        if any(character.isspace() for character in value):
            return value
        return self.key_part.sub(self.new, value)


@dataclass
class ColumnFinding:
    database: Path
    table: str
    column: str
    rewrites: dict[str, str] = field(default_factory=dict)
    rows: int = 0
    mentions: int = 0


@dataclass
class Scan:
    columns: list[ColumnFinding] = field(default_factory=list)
    json_files: dict[Path, int] = field(default_factory=dict)
    json_mentions: list[Path] = field(default_factory=list)
    blobs: list[str] = field(default_factory=list)
    unreadable: list[str] = field(default_factory=list)

    def databases(self) -> list[Path]:
        return sorted({c.database for c in self.columns if c.rewrites})

    def total_rows(self) -> int:
        return sum(c.rows for c in self.columns)


def quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def data_files(data_dir: Path, suffix: str) -> list[Path]:
    found = []
    for root, dirs, files in os.walk(data_dir):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        found += [Path(root) / f for f in files if f.endswith(suffix)]
    return sorted(found)


def scan_database(path: Path, rewriter: Rewriter, scan: Scan) -> None:
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
    try:
        tables = [
            r[0]
            for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
                " AND name NOT LIKE 'sqlite_%'"
            )
        ]
        for table in tables:
            try:
                columns = [
                    r[1] for r in db.execute(f"PRAGMA table_info({quote(table)})")
                ]
            except sqlite3.Error:
                continue
            for column in columns:
                finding = ColumnFinding(path, table, column)
                query = (
                    f"SELECT {quote(column)}, count(*) FROM {quote(table)}"
                    f" WHERE instr({quote(column)}, ?) > 0 GROUP BY 1"
                )
                try:
                    rows = db.execute(query, (rewriter.old,)).fetchall()
                except sqlite3.Error:
                    # Virtual tables and their shadow storage do not all
                    # answer ordinary queries.
                    continue
                for value, count in rows:
                    if isinstance(value, bytes):
                        scan.blobs.append(f"{path.name} {table}.{column}")
                        continue
                    if not isinstance(value, str):
                        continue
                    rewritten = rewriter.rewrite(value)
                    if rewritten == value:
                        finding.mentions += count
                    else:
                        finding.rewrites[value] = rewritten
                        finding.rows += count
                if finding.rewrites or finding.mentions:
                    scan.columns.append(finding)
    finally:
        db.close()


def scan_data_dir(data_dir: Path, rewriter: Rewriter) -> Scan:
    scan = Scan()
    for path in data_files(data_dir, ".sqlite"):
        try:
            scan_database(path, rewriter, scan)
        except sqlite3.Error as error:
            scan.unreadable.append(f"{path}: {error}")
    for path in data_files(data_dir, ".json"):
        try:
            if path.stat().st_size > MAX_JSON_FILE_BYTES:
                continue
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if rewriter.old not in text:
            continue
        count = len(rewriter.json_leaf.findall(text))
        if count:
            scan.json_files[path] = count
        else:
            scan.json_mentions.append(path)
    return scan


def report(scan: Scan, data_dir: Path) -> None:
    print(
        f"references to rewrite: {scan.total_rows()} rows in "
        f"{len(scan.databases())} databases, {len(scan.json_files)} JSON files"
    )
    for c in scan.columns:
        if c.rewrites:
            print(
                f"  rewrite  {c.database.relative_to(data_dir)} "
                f"{c.table}.{c.column}: {c.rows} rows, "
                f"{len(c.rewrites)} distinct values"
            )
    for path, count in scan.json_files.items():
        print(f"  rewrite  {path.relative_to(data_dir)}: {count} strings")
    for c in scan.columns:
        if c.mentions:
            print(
                f"  leave    {c.database.relative_to(data_dir)} "
                f"{c.table}.{c.column}: {c.mentions} rows mention the path in prose"
            )
    for path in scan.json_mentions:
        print(f"  leave    {path.relative_to(data_dir)}: mentions the path in prose")
    for blob in sorted(set(scan.blobs)):
        print(f"  leave    {blob}: binary value contains the path")
    for line in scan.unreadable:
        print(f"  UNREAD   {line}")


def holders(paths: list[Path]) -> list[str]:
    """Other processes with a working directory or open file under a path."""
    prefixes = [str(p) for p in paths]

    def under(target: str) -> bool:
        return any(target == p or target.startswith(p + "/") for p in prefixes)

    found = []
    me = os.getpid()
    for entry in os.scandir("/proc"):
        if not entry.name.isdigit() or int(entry.name) == me:
            continue
        links = [f"/proc/{entry.name}/cwd"]
        try:
            links += [f.path for f in os.scandir(f"/proc/{entry.name}/fd")]
        except OSError:
            continue
        for link in links:
            try:
                target = os.readlink(link)
            except OSError:
                continue
            if under(target):
                try:
                    cmd = Path(f"/proc/{entry.name}/cmdline").read_bytes()
                    cmd = cmd.replace(b"\0", b" ").decode(errors="replace")[:100]
                except OSError:
                    cmd = "?"
                found.append(f"pid {entry.name} holds {target}: {cmd}")
                break
    return found


def require_quiet(store_paths: list[Path], data_dir: Path) -> None:
    databases = data_files(data_dir, ".sqlite")
    busy = holders(store_paths + databases)
    if busy:
        print("\n".join(busy[:20]), file=sys.stderr)
        fail(
            "processes above still use the store or YA's databases; "
            "stop the YA server and the provider first"
        )


def sidecars(database: Path) -> list[Path]:
    return [
        p
        for p in (database, Path(f"{database}-wal"), Path(f"{database}-shm"))
        if p.exists()
    ]


def rewrite_database(path: Path, columns: list[ColumnFinding]) -> None:
    db = sqlite3.connect(path, timeout=30, isolation_level=None)
    try:
        db.execute("PRAGMA foreign_keys = OFF")
        db.execute("BEGIN IMMEDIATE")
        try:
            for c in columns:
                statement = (
                    f"UPDATE {quote(c.table)} SET {quote(c.column)} = ?"
                    f" WHERE {quote(c.column)} = ?"
                )
                for old_value, new_value in c.rewrites.items():
                    db.execute(statement, (new_value, old_value))
            broken = db.execute("PRAGMA foreign_key_check").fetchall()
            if broken:
                raise RuntimeError(f"foreign keys broken in {path.name}: {broken[:3]}")
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        verdict = db.execute("PRAGMA integrity_check").fetchone()[0]
        if verdict != "ok":
            raise RuntimeError(f"integrity check failed in {path.name}: {verdict}")
    finally:
        db.close()


def rewrite_references(scan: Scan, rewriter: Rewriter) -> None:
    for database in scan.databases():
        rewrite_database(
            database, [c for c in scan.columns if c.database == database and c.rewrites]
        )
    for path in scan.json_files:
        text = path.read_text(encoding="utf-8")
        temporary = path.with_name(path.name + ".relocating")
        temporary.write_text(
            rewriter.json_leaf.sub('"' + rewriter.new, text), encoding="utf-8"
        )
        shutil.copymode(path, temporary)
        os.replace(temporary, path)


def back_up(scan: Scan, data_dir: Path, backup: Path) -> list[str]:
    saved = []
    files = [s for d in scan.databases() for s in sidecars(d)] + list(scan.json_files)
    for source in files:
        relative = source.relative_to(data_dir)
        target = backup / "files" / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        saved.append(str(relative))
    return saved


def restore(backup: Path, data_dir: Path, saved: list[str]) -> None:
    # A database restored without its original WAL must not meet a newer one.
    for relative in saved:
        if relative.endswith(".sqlite"):
            for suffix in ("-wal", "-shm"):
                stale = data_dir / (relative + suffix)
                if stale.exists():
                    stale.unlink()
    for relative in saved:
        shutil.copy2(backup / "files" / relative, data_dir / relative)


COPY_PASSES = 3


def copy_store(source: Path, target: Path) -> None:
    """Make `target` an exact copy, or fail with nothing switched."""
    if shutil.which("rsync") is None:
        fail("rsync is required to copy the store")
    sync = ["rsync", "-aH", "--numeric-ids", "--delete"]
    ends = [f"{source}/", f"{target}/"]
    target.mkdir(parents=True, exist_ok=True)
    differences = ""
    for attempt in range(1, COPY_PASSES + 1):
        started = time.monotonic()
        subprocess.run([*sync, *ends], check=True)
        print(f"  pass {attempt}: {time.monotonic() - started:.0f} s", flush=True)
        # A pass that would still transfer something means the original
        # changed while it was being copied.
        differences = subprocess.run(
            [*sync, "-n", "--itemize-changes", *ends],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        if not differences:
            return
    print(differences[:2000], file=sys.stderr)
    fail(
        f"{source} keeps changing while it is copied; nothing was switched. "
        f"Something is still writing to it. The partial copy at {target} is "
        "kept: stop the writer and run apply again with --resume"
    )


def resolve_store(args: argparse.Namespace) -> tuple[Path, Path, Path]:
    link = Path(os.path.abspath(os.path.expanduser(args.source)))
    target = Path(os.path.abspath(os.path.expanduser(args.to)))
    data_dir = Path(os.path.realpath(os.path.expanduser(args.data_dir)))
    if not data_dir.is_dir():
        fail(f"YA data directory not found: {data_dir}")
    return link, target, data_dir


def command_plan(args: argparse.Namespace) -> None:
    link, target, data_dir = resolve_store(args)
    old = os.path.realpath(link)
    new = os.path.realpath(target.parent) + "/" + target.name
    print(f"store:    {link}" + ("" if old == str(link) else f" (physically {old})"))
    print(f"move to:  {new}")
    print(f"YA data:  {data_dir}")
    report(scan_data_dir(data_dir, Rewriter(old, new)), data_dir)
    busy = holders([Path(old), *data_files(data_dir, ".sqlite")])
    print(f"processes that would block apply now: {len(busy)}")
    for line in busy[:12]:
        print(f"  {line}")


def command_apply(args: argparse.Namespace) -> None:
    link, target, data_dir = resolve_store(args)
    if link.is_symlink() or not link.is_dir():
        fail(f"{link} must be a real directory (already moved?)")
    if target.is_symlink() or (target.exists() and not args.resume):
        fail(
            f"{target} already exists. If an earlier apply left it without "
            "switching, run again with --resume to bring it up to date; "
            "--resume deletes whatever in it is not in the store"
        )
    if not target.parent.is_dir():
        fail(f"{target.parent} does not exist")
    old = os.path.realpath(link)
    new = os.path.realpath(target.parent) + "/" + target.name
    if new == old or new.startswith(old + "/"):
        fail("the new location is inside the store")
    require_quiet([Path(old)], data_dir)

    # The copy takes minutes and changes nothing YA can see, so it goes
    # first; everything after it is quick and happens only if the store and
    # the databases are still unused once it finishes.
    print(f"copying {old} -> {new} ...", flush=True)
    copy_store(Path(old), Path(new))
    require_quiet([Path(old), Path(new)], data_dir)

    rewriter = Rewriter(old, new)
    scan = scan_data_dir(data_dir, rewriter)
    if scan.unreadable:
        report(scan, data_dir)
        fail("a database could not be scanned; nothing was switched")
    report(scan, data_dir)

    stamp = time.strftime("%Y%m%dT%H%M%S")
    backup = data_dir / "backups" / f"store-relocation-{stamp}"
    aside = link.with_name(f"{link.name}.relocated-{stamp}")
    backup.mkdir(parents=True)
    manifest = {
        "link": str(link),
        "old": old,
        "new": new,
        "aside": str(aside),
        "dataDir": str(data_dir),
        "saved": back_up(scan, data_dir, backup),
        "switched": False,
    }
    (backup / MANIFEST).write_text(json.dumps(manifest, indent=2))
    print(f"backup:   {backup}")

    os.rename(link, aside)
    os.symlink(new, link)
    manifest["switched"] = True
    (backup / MANIFEST).write_text(json.dumps(manifest, indent=2))
    try:
        rewrite_references(scan, rewriter)
    except BaseException:
        print("rewrite failed; restoring", file=sys.stderr)
        undo(backup)
        raise
    left = scan_data_dir(data_dir, rewriter).total_rows()
    if left:
        undo(backup)
        fail(f"{left} references remained after rewriting; restored")
    print(f"done. The original is kept at {aside}; delete it once YA is healthy.")
    print(f"to undo: {sys.argv[0]} undo {backup}")


def undo(backup: Path) -> None:
    manifest = json.loads((backup / MANIFEST).read_text())
    link, aside = Path(manifest["link"]), Path(manifest["aside"])
    data_dir = Path(manifest["dataDir"])
    restore(backup, data_dir, manifest["saved"])
    if manifest["switched"] and aside.is_dir():
        if link.is_symlink():
            link.unlink()
        if link.exists():
            fail(
                f"{link} exists and is not the relocation symlink; "
                f"the original is at {aside}"
            )
        os.rename(aside, link)
    print(f"restored {len(manifest['saved'])} files and {link}")
    print(f"the copy remains at {manifest['new']}; remove it when no longer needed")


def command_undo(args: argparse.Namespace) -> None:
    backup = Path(os.path.abspath(os.path.expanduser(args.backup)))
    if not (backup / MANIFEST).is_file():
        fail(f"no {MANIFEST} in {backup}")
    manifest = json.loads((backup / MANIFEST).read_text())
    require_quiet(
        [Path(manifest["old"]), Path(manifest["new"])], Path(manifest["dataDir"])
    )
    undo(backup)


# Killing a supervisor is how a restarted process is stopped for good, but
# these own far more than YA or the provider.
NEVER_KILL = {"systemd", "init", "tmux: server", "tmux", "sshd", "login", "screen"}
KILL_ROUNDS = 5
TERM_GRACE_SECONDS = 10.0
# A supervisor may wait before restarting, and what it restarts counts only
# once it has opened a database: the YA backend takes about ten seconds.
RESPAWN_WATCH_SECONDS = 30.0


def alive(pid: int) -> bool:
    try:
        state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except (OSError, IndexError):
        return False
    return state != "Z"


def parent_of(pid: int) -> tuple[int, str] | None:
    """A process's parent, unless that parent must never be killed."""
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        parent = int(fields[1])
        name = Path(f"/proc/{parent}/comm").read_text().strip()
    except (OSError, IndexError, ValueError):
        return None
    try:
        terminal = os.readlink(f"/proc/{parent}/fd/0").startswith(
            ("/dev/pts", "/dev/tty")
        )
    except OSError:
        terminal = False
    # A shell reading a terminal is someone's session, not a supervisor.
    shell = name in {"bash", "zsh", "fish", "sh", "dash"}
    if parent <= 1 or name in NEVER_KILL or (shell and terminal):
        return None
    return parent, name


def signal_all(pids: set[int], signal_number: int) -> None:
    for pid in pids:
        try:
            os.kill(pid, signal_number)
        except (ProcessLookupError, PermissionError):
            pass


def wait_gone(pids: set[int], seconds: float) -> set[int]:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and any(alive(p) for p in pids):
        time.sleep(0.2)
    return {p for p in pids if alive(p)}


def command_kill(args: argparse.Namespace) -> None:
    link = Path(os.path.abspath(os.path.expanduser(args.source)))
    data_dir = Path(os.path.realpath(os.path.expanduser(args.data_dir)))
    paths = [Path(os.path.realpath(link)), *data_files(data_dir, ".sqlite")]

    # The shell this runs from, and whatever started it, are not targets even
    # when their working directory is under the store.
    own: set[int] = set()
    ancestor = os.getpid()
    while ancestor > 1 and ancestor not in own:
        own.add(ancestor)
        try:
            stat = Path(f"/proc/{ancestor}/stat").read_text()
            ancestor = int(stat.rsplit(")", 1)[1].split()[1])
        except (OSError, IndexError, ValueError):
            break

    def spared(pid: int) -> bool:
        # The rest of this command's own pipeline (`... kill | tee log`).
        try:
            return pid in own or os.getpgid(pid) == os.getpgrp()
        except OSError:
            return False

    def current() -> dict[int, str]:
        lines = {int(line.split()[1]): line for line in holders(paths)}
        return {pid: line for pid, line in lines.items() if not spared(pid)}

    found = current()
    if not found:
        print("nothing holds the store or YA's databases")
        return
    print("\n".join(found.values()))
    print(
        f"\nTHIS ENDS ALL {len(found)} PROCESSES ABOVE: the YA server, every"
        " session it hosts, every provider process, and any job whose working"
        f" directory or open file is under {paths[0]}. Unsaved work in them is"
        " LOST. A process that is restarted is killed again together with"
        " whatever restarted it. Each gets SIGTERM, then SIGKILL after"
        f" {TERM_GRACE_SECONDS:.0f} s.\n"
    )
    if not args.yes and input('type "kill" to proceed: ').strip() != "kill":
        fail("not confirmed; nothing was signalled")

    targets = set(found)
    for round_number in range(1, KILL_ROUNDS + 1):
        signal_all(targets, signal.SIGTERM)
        stubborn = wait_gone(targets, TERM_GRACE_SECONDS)
        if stubborn:
            print(f"round {round_number}: SIGKILL {sorted(stubborn)}")
            signal_all(stubborn, signal.SIGKILL)
            wait_gone(stubborn, 5.0)
        # Give a supervisor time to restart what it lost before trusting quiet.
        print(
            f"round {round_number}: watching {RESPAWN_WATCH_SECONDS:.0f} s for restarts",
            flush=True,
        )
        deadline = time.monotonic() + RESPAWN_WATCH_SECONDS
        returned: dict[int, str] = {}
        while time.monotonic() < deadline and not returned:
            time.sleep(0.5)
            returned = current()
        if not returned:
            print(f"quiet after round {round_number}")
            return
        targets = set(returned)
        for pid, line in returned.items():
            print(f"round {round_number}: still held or restarted: {line}")
            # Whatever restarted it may sit several launchers up (a wrapper
            # under a package runner under a shell), so the whole chain goes,
            # up to the first process that must be spared.
            child = pid
            while (parent := parent_of(child)) and not spared(parent[0]):
                print(f"  also ending its ancestor: pid {parent[0]} ({parent[1]})")
                targets.add(parent[0])
                child = parent[0]
    fail(f"processes keep returning after {KILL_ROUNDS} rounds; stop their supervisor")


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    for name, handler in (("plan", command_plan), ("apply", command_apply)):
        sub = commands.add_parser(name)
        sub.add_argument(
            "--from",
            dest="source",
            required=True,
            help="the store directory as the provider names it",
        )
        sub.add_argument("--to", required=True, help="new location; must not exist")
        sub.add_argument(
            "--resume",
            action="store_true",
            help="reuse the copy an earlier apply left at --to without switching",
        )
        sub.add_argument("--data-dir", default="~/.yep-anywhere")
        sub.set_defaults(handler=handler)
    sub = commands.add_parser("kill")
    sub.add_argument("--from", dest="source", required=True)
    sub.add_argument("--data-dir", default="~/.yep-anywhere")
    sub.add_argument("--yes", action="store_true", help="do not ask to confirm")
    sub.set_defaults(handler=command_kill)
    sub = commands.add_parser("undo")
    sub.add_argument("backup", help="backup directory printed by apply")
    sub.set_defaults(handler=command_undo)
    args = parser.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
