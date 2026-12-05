"""Runner support code, imported once per worker before the student's program.

Not a security boundary: the student's code runs in the same interpreter and
can change anything here. It only has to make honest programs behave like
they would under CPython in a terminal.
"""
import builtins
import io
import json
import os
import runpy
import sys
import time
import traceback

from pyodide.ffi import can_run_sync, run_sync

import _drafttrace_runner as _bridge

WORKSPACE = "/workspace"
_batch = None  # list of remaining stdin lines in batch mode, None when interactive
_real_sleep = time.sleep


def _flush():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            pass
    _bridge.flush()


def _read_line():
    """Next line without its newline, or None at end of input."""
    _flush()
    if _batch is not None:
        if not _batch:
            return None
        line = _batch.pop(0)
        _bridge.echo(line)
        return line
    if not can_run_sync():
        # Interactive mode needs JSPI; the worker only picks it when JSPI works.
        return None
    line = run_sync(_bridge.requestLine())
    return None if line is None else str(line)


def _input(prompt=""):
    if prompt != "":
        sys.stdout.write(str(prompt))
    line = _read_line()
    if line is None:
        raise EOFError("EOF when reading a line")
    return line


class _Stdin(io.TextIOBase):
    """sys.stdin that reads lines the same way input() does."""

    def readable(self):
        return True

    def isatty(self):
        return _batch is None

    def readline(self, size=-1):
        line = _read_line()
        return "" if line is None else line + "\n"

    def read(self, size=-1):
        parts = []
        while True:
            line = self.readline()
            if not line:
                return "".join(parts)
            parts.append(line)


def _sleep(secs):
    secs = float(secs)
    if secs < 0:
        raise ValueError("sleep length must be non-negative")
    _flush()
    if can_run_sync():
        # Yield to the worker's event loop, so output and stop requests flow while sleeping.
        run_sync(_bridge.sleep(secs * 1000))
    else:
        _real_sleep(secs)


def _rel(path):
    prefix = WORKSPACE + "/"
    return path[len(prefix):] if isinstance(path, str) and path.startswith(prefix) else None


def _describe(exc, available_imports, workspace_modules):
    """Structured error info plus a CPython-style traceback limited to the student's files."""
    if isinstance(exc, SyntaxError):
        file = _rel(exc.filename)
        line = exc.lineno
        col = exc.offset
        lines = traceback.format_exception_only(type(exc), exc)
        text = "".join(lines).replace(WORKSPACE + "/", "")
        message = exc.msg
    else:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if _rel(f.filename) is not None]
        for f in frames:
            f.filename = _rel(f.filename)
        last = frames[-1] if frames else None
        file = last.filename if last else None
        line = last.lineno if last else None
        col = (last.colno + 1) if (last is not None and getattr(last, "colno", None) is not None) else None
        text = ""
        if frames:
            text += "Traceback (most recent call last):\n" + "".join(traceback.format_list(frames))
        text += "".join(traceback.format_exception_only(type(exc), exc))
        message = str(exc)
        if isinstance(exc, ModuleNotFoundError) and exc.name:
            top = exc.name.split(".")[0]
            if top not in workspace_modules and top not in available_imports:
                avail = ", ".join(sorted(available_imports)) or "none"
                hint = f"'{top}' is not available in this runner (packages it can load: {avail})"
                message = f"{message}: {hint}"
                text += f"Note: {hint}\n"
    limit = 20000  # protocol LIMITS.maxErrorTextChars
    if len(text) > limit:
        text = text[: limit // 2] + "\n[... traceback shortened ...]\n" + text[-(limit // 2) + 100 :]
    return {
        "type": type(exc).__name__[:200],
        "message": message if len(message) <= limit else message[: limit - 20] + " [... shortened]",
        "file": file,
        "line": line,
        "column": col,
        "traceback": text,
    }


def _exit_code(exc):
    code = exc.code
    if code is None:
        return 0
    if isinstance(code, bool):
        return int(code)
    if isinstance(code, int):
        return code & 0xFF  # what a POSIX shell would see
    sys.stderr.write(str(code) + "\n")
    return 1


def run(entry, batch_lines_json, available_imports_json):
    """Run the entry file as __main__ and return a JSON summary."""
    global _batch
    _batch = json.loads(batch_lines_json)
    available_imports = set(json.loads(available_imports_json))
    builtins.input = _input
    sys.stdin = _Stdin()
    time.sleep = _sleep
    sys.dont_write_bytecode = True
    os.chdir(WORKSPACE)
    entry_path = os.path.join(WORKSPACE, entry)
    sys.path.insert(0, os.path.dirname(entry_path))
    sys.argv = [entry]
    workspace_modules = set()
    for root, dirs, files in os.walk(WORKSPACE):
        for name in files + dirs:
            workspace_modules.add(name[:-3] if name.endswith(".py") else name)
    exit_code = 0
    error = None
    try:
        runpy.run_path(entry_path, run_name="__main__")
    except SystemExit as exc:
        exit_code = _exit_code(exc)
    except BaseException as exc:  # noqa: BLE001 - report everything the program raised
        exit_code = 1
        error = _describe(exc, available_imports, workspace_modules)
        _flush()
        sys.stderr.write(error["traceback"])
    finally:
        _flush()
    return json.dumps({"exitCode": exit_code, "error": error})
