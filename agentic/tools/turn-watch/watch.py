#!/usr/bin/env python3
"""Watch agentic turns as they happen, whoever sent them.

trace-capture sends a turn and renders the reply. That is useless when the turn came
from a hub: by the time you can run it, the thing you wanted to see has already gone.
This subscribes to the gateway's live feed instead and prints every turn that arrives,
including ones the Android hub sent to the public edge.

The feed is live only. Nothing is stored server-side, so a turn that happens while this
is not running is not recoverable.

  python watch.py --host 3.110.223.9 --key C:/path/woohoo-dev.pem
  python watch.py --local http://127.0.0.1:8443
  python watch.py --host ... --key ... --device 44ghafraa7fg6745    # filter
"""
import argparse, json, subprocess, sys, datetime

def out(s=""):
    sys.stdout.write(s + "\n")
    sys.stdout.flush()

C = {"dim": "\033[2m", "b": "\033[1m", "g": "\033[32m", "r": "\033[31m",
     "y": "\033[33m", "c": "\033[36m", "0": "\033[0m"}

def paint(on):
    if not on:
        for k in C: C[k] = ""

def clock(iso):
    try:
        return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%H:%M:%S")
    except Exception:
        return "--:--:--"

def row(label, value):
    out("  %s%-9s%s %s" % (C["dim"], label, C["0"], value))

def received(e):
    out()
    out("%s%s  %s%s  %s%s%s" % (
        C["b"], clock(e.get("at", "")), e.get("deviceId", "?"), C["0"],
        C["dim"], e.get("transport", "?"), C["0"]))
    out('  %sheard%s     "%s"' % (C["dim"], C["0"], e.get("transcript", "")))

def completed(e):
    lane = e.get("lane", "?")
    flags = [lane]
    if e.get("escalated"): flags.append(C["r"] + "escalated" + C["0"])
    if e.get("awaitingConfirmation"): flags.append(C["y"] + "awaiting-confirmation" + C["0"])
    if e.get("degradationLevel"): flags.append(C["y"] + "degraded L%s" % e["degradationLevel"] + C["0"])
    row("lane", "%s   %s%.1fs   $%.5f%s   %s" % (
        " ".join(flags), C["dim"], (e.get("totalMs") or 0) / 1000.0,
        e.get("costUsd") or 0.0, C["0"], e.get("turnId", "")))

    if e.get("speech"):
        row("speech", C["c"] + '"' + e["speech"] + '"' + C["0"])
    media = e.get("media") or {}
    if media.get("imageUrl"):
        row("image", "%s  %s%s%s" % (media.get("caption") or "", C["dim"], media["imageUrl"], C["0"]))

    for c in e.get("calls") or []:
        mark = C["g"] + "ok" + C["0"] if c.get("ok") else C["r"] + (c.get("error") or "FAILED") + C["0"]
        verdict = c.get("verdict", "")
        vc = C["g"] if verdict == "ALLOW" else C["r"]
        row("tool", "%-3s %s%-6s%s %-32s %s  %sms" % (
            c.get("tier", ""), vc, verdict, C["0"], c.get("tool", ""), mark,
            c.get("latencyMs", "-")))

    for v in e.get("vendorCalls") or []:
        bits = [v.get("vendor", "?"), ("%s %s" % (v.get("method", ""), v.get("url", ""))).strip()]
        for key, label in (("objectId", "obj"), ("capability", ""), ("zone", "zone")):
            if v.get(key):
                bits.append(("%s=%s" % (label, v[key])) if label else str(v[key]))
        for key, label in (("requested", "ask"), ("observed", "saw")):
            if v.get(key) is not None:
                bits.append("%s=%s" % (label, json.dumps(v[key])))
        bits.append("%s %s %sms" % (v.get("status", ""),
                                    C["g"] + "ok" + C["0"] if v.get("ok") else C["r"] + "FAIL" + C["0"],
                                    v.get("ms", "")))
        if v.get("note"):
            bits.append(C["y"] + "note=" + str(v["note"]) + C["0"])
        row("vendor", "  ".join(bits))

    for cmd in e.get("deviceCommands") or []:
        row("to-hub", "%s %s" % (cmd.get("intent", "?"), json.dumps(cmd.get("slots") or {})))

    pipeline = e.get("pipeline") or []
    for s in [x for x in pipeline if x.get("name") == "llm.generate"]:
        a = s.get("attrs") or {}
        row("round", "%s  %s  finish=%s  in=%s cached=%s out=%s  %sms" % (
            a.get("round", "?"), a.get("model", "?"), a.get("finish_reason", "?"),
            a.get("tokens_in"), a.get("tokens_cached"), a.get("tokens_out"), s.get("ms")))

    if pipeline:
        row("stages", C["dim"] + " ".join(
            "%s %sms" % (s.get("name"), s.get("ms")) for s in pipeline) + C["0"])

    # Only the controls that did something. "passed" and "not_applicable" are the quiet
    # majority on every turn and burying the one that acted under them defeats the point.
    for g in e.get("guardrails") or []:
        outcome = g.get("outcome")
        if outcome in (None, "passed", "not_applicable"):
            continue
        tint = C["r"] if outcome == "blocked" else C["y"]
        row("guard", "%s%s %s%s  %s  %s%s%s" % (
            tint, g.get("stage", ""), g.get("control", ""), C["0"],
            outcome, C["dim"], g.get("detail", ""), C["0"]))

    row("reason", e.get("reasoning") or C["dim"] + "(model returned no reasoning summary)" + C["0"])

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--host", help="pilot host; streams over ssh")
    p.add_argument("--key", help="ssh private key for --host")
    p.add_argument("--user", default="ubuntu")
    p.add_argument("--port", default="8080", help="gateway port on the host's loopback")
    p.add_argument("--local", help="stream straight from this base URL instead of ssh")
    p.add_argument("--device", help="only show turns from this deviceId")
    p.add_argument("--raw", action="store_true", help="also dump the raw JSON of each turn")
    p.add_argument("--no-colour", action="store_true")
    a = p.parse_args()
    paint(not a.no_colour)

    if a.local:
        cmd = ["curl", "-sN", a.local.rstrip("/") + "/v1/events"]
        where = a.local
    elif a.host and a.key:
        remote = "curl -sN http://127.0.0.1:%s/v1/events" % a.port
        cmd = ["ssh", "-i", a.key, "-o", "BatchMode=yes", "-o", "ServerAliveInterval=30",
               "%s@%s" % (a.user, a.host), remote]
        where = "%s (via ssh, loopback :%s)" % (a.host, a.port)
    else:
        p.error("give --local URL, or --host and --key")

    out("%swatching %s%s" % (C["dim"], where, C["0"]))
    if a.device:
        out("%sonly deviceId %s%s" % (C["dim"], a.device, C["0"]))
    out("%slive feed - turns that happen while this is not running are not recoverable%s"
        % (C["dim"], C["0"]))

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            encoding="utf-8", errors="replace", bufsize=1)
    show = True
    try:
        for line in proc.stdout:
            line = line.rstrip("\r\n")
            if not line.startswith("data: "):
                continue
            try:
                e = json.loads(line[6:])
            except Exception:
                continue
            kind = e.get("kind")
            if kind == "turn.received":
                show = (not a.device) or e.get("deviceId") == a.device
                if show: received(e)
            elif kind == "turn.completed" and show:
                completed(e)
                if a.raw:
                    out(C["dim"] + json.dumps(e, indent=2) + C["0"])
    except KeyboardInterrupt:
        pass
    finally:
        proc.terminate()
        err = (proc.stderr.read() or "").strip()
        if err:
            out(C["r"] + err + C["0"])

if __name__ == "__main__":
    main()
