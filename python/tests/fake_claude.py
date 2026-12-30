"""Scripted Claude stream-json peer driven by the shared bidirectional fixture."""

import json
import os
import subprocess
import sys
from pathlib import Path

from support import fixture

gold = fixture("claude-stream")
permission, interrupt = gold["permission"], gold["interrupt"]
scenario = os.environ["SCENARIO"]
trace = Path(os.environ["TRACE"])
invalid = {case["name"]: case["frame"] for case in permission["invalid"]}
failures = {case["name"]: case for case in gold["postSubmissionFailures"]}


def send(*frames):
    for frame in frames:
        sys.stdout.buffer.write(json.dumps(frame).encode() + b"\r\n")
    sys.stdout.buffer.flush()


def first_turn():
    if scenario == "mismatch":
        send(gold["resume"]["wrongInit"])
        return
    if scenario == "before-init":
        send(permission["receive"])
        return
    if scenario == "withdraw":
        send(gold["init"], permission["receive"], permission["withdraw"], gold["steer"]["before"])
        return
    if scenario == "terminal-race":
        send(gold["init"], permission["receive"], *gold["stream"]["receive"])
        return
    send(gold["init"])
    if scenario in failures:
        case = failures[scenario]
        if "exitCode" in case:
            sys.exit(case["exitCode"])
        if "line" in case:
            print(case["line"], flush=True)
        if "frame" in case:
            send(case["frame"])
    elif scenario in invalid:
        send(invalid[scenario])
    elif scenario in ("steer", "interrupt-exit", "interrupt-eof", "reject-interrupt"):
        send(gold["steer"]["before"])
    elif scenario in ("permission", "pending", "duplicate"):
        send(permission["receive"])
        if scenario == "duplicate":
            send(permission["receive"])
    else:
        send(*gold["stream"]["receive"])


def acknowledge(request_id):
    ack = interrupt["ack"]
    response = {**ack["response"], "request_id": request_id}
    if scenario == "reject-interrupt":
        response["subtype"] = "error"
    send({**ack, "response": response})
    if scenario == "interrupt-eof":
        send(interrupt["result"])
    elif scenario == "interrupt-exit":
        # A trailing tool inherits both output pipes. EOF alone cannot tell the client the leader exited.
        if os.name == "posix":
            tool = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(12)"], stdin=subprocess.DEVNULL)
            trace.with_suffix(".pid").write_text(str(tool.pid), encoding="ascii")
        os._exit(interrupt["exitCode"])


interrupted = denied = replacement = False
for number, raw in enumerate(sys.stdin.buffer):
    with trace.open("ab") as log:
        log.write(raw)
    frame = json.loads(raw)
    if number == 0:
        first_turn()
    elif frame["type"] == "user":
        if scenario == "terminal-race":
            replacement = True
            send(permission["receive"])
        elif scenario in ("withdraw", "steer"):
            send(*gold["steer"]["after"])
        else:
            send(*gold["stream"]["receive"])
    elif frame["type"] == "control_response":
        if scenario in ("permission", "before-init") or scenario in invalid or replacement:
            send(*gold["stream"]["receive"])
        elif scenario == "pending":
            expected = interrupt["pendingPermission"]
            denied = (frame["response"]["request_id"] == expected["requestId"]
                      and frame["response"]["response"]["behavior"] == expected["expectedBehavior"])
    elif frame["type"] == "control_request":
        interrupted = True
        acknowledge(frame["request_id"])
    else:
        raise ValueError("Unexpected client frame")
    if interrupted and denied:
        send(interrupt["result"])
        interrupted = denied = False

if scenario == "interrupt-eof" and interrupted:
    sys.exit(interrupt["exitCode"])
