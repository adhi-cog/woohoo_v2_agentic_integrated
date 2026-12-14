# turn-watch

Prints every agentic turn as it happens, whoever sent it — including turns the Android hub
sent to the public edge.

`trace-capture` next door sends a turn and renders the reply. That is the wrong tool for a
turn you did not send: by the time you could run it, the thing you wanted to see has gone.
This subscribes to the gateway's live feed instead and renders whatever arrives.

**The feed is live only.** Nothing is stored server-side, so a turn that happens while this
is not running cannot be recovered afterwards. Start it before you speak to the hub.

## Use

```bash
# the pilot, over ssh - the gateway is bound to the box's loopback, so this is the way in
python watch.py --host 3.110.223.9 --key C:/path/woohoo-dev.pem

# only the turns from one hub
python watch.py --host 3.110.223.9 --key C:/path/woohoo-dev.pem --device 44ghafraa7fg6745

# a gateway you are running yourself
python watch.py --local http://127.0.0.1:8443

# add the whole JSON payload under each turn
python watch.py --local http://127.0.0.1:8443 --raw
```

Ctrl-C to stop. `--no-colour` for a terminal that does not do ANSI.

## What a turn looks like

```
17:21:08  44ghafraa7fg6745  http
  heard     "turn on the bedroom lights"
  lane      agentic   4.6s   $0.00226   turn_mxd7lxmmi
  speech    "I have turned on the bedroom lights for you."
  tool      T1  ALLOW  lighting.set                     ok  285ms
  vendor    honeywell-inncom  PUT .../rooms/INN-0413/objects/0x10  obj=0x10  lighting.on_off
            zone=bedroom  ask=true  saw=true  200 ok 128ms
  vendor    honeywell-inncom  GET .../rooms/INN-0413/objects  read.state  200 ok 157ms
  round     0  gemini-flash-latest  finish=tool_calls  in=4524 cached=0 out=20  2717ms
  round     1  gemini-flash-latest  finish=stop  in=4644 cached=2524 out=10  1612ms
  stages    orchestrator.turn 4615ms redactor 0ms context.prefetch 0ms router.classify 0ms
            llm.generate 2717ms policy.decide 0ms mcp.call 285ms llm.generate 1612ms
  reason    (model returned no reasoning summary)
```

Rows appear only when they have something to say:

| Row | What it is |
|---|---|
| `heard` | The transcript, after redaction. Raw audio is never written anywhere. |
| `lane` | fast / agentic / clarify / confirm, then wall time, cost and turn id. |
| `tool` | Risk tier, policy verdict, tool, outcome. A `DENY` never reached the room. |
| `vendor` | The actual head-end traffic — object addressed, value asked for, value observed back. This is the layer that fails in a real hotel. |
| `to-hub` | Work the hub must still do itself. Unlike `tool`, these have *not* happened yet. |
| `round` | One line per model round, with the token split. `cached` is prompt-cache reuse. |
| `stages` | Per-stage timings. Where the seconds went. |
| `guard` | Only controls that blocked or modified something; `passed` is the quiet majority and is not printed. |
| `reason` | The model's own summary, when it returns one. Gemini often does not. |
