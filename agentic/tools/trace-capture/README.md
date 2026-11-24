# trace-capture

Records agentic turns from a **running** gateway as a readable transcript.

`npm run turn` (the device simulator) builds the app in-process. That is the right tool for
developing behaviour, and it tells you nothing about a deployment: a different host, a
different model, a different adapter, an edge in front. This one speaks HTTP to a real
gateway, so what it records is what the hub would actually have received.

Nothing here reconstructs the agent's thinking. `/v1/turn` already returns the whole trace —
reasoning, pipeline spans, the policy verdict per call, the head-end traffic behind those
calls, and the device commands the hub still has to run. This renders it, and writes the raw
JSON beside the text so nothing is lost to formatting.

## Use

```bash
# from the repository root, so the default output lands in ./logs
npm run trace --prefix agentic -- \
  --base http://127.0.0.1:8443 --key-file ./pilot-key.txt --device d_412a \
  "turn on the lights" "i am going to sleep"

# or a scripted run
npm run trace --prefix agentic -- --script agentic/tools/trace-capture/scripts/pilot.txt
```

| flag | meaning |
| --- | --- |
| `--base` | gateway base URL (env `WOOHOO_BASE`) |
| `--key-file` / `--key` | value for `x-pilot-key` (env `WOOHOO_PILOT_KEY`) |
| `--device` | device id the turns are attributed to |
| `--script` | file of utterances; blank lines and `#` comments ignored |
| `--out` | output path; default `logs/agentic-trace-<timestamp>.txt` |
| `--label` | free text recorded in the header |

Exit status is non-zero if any turn did not return 200, so it can gate a pilot check.

## Reading the output

**TOOL CALLS** have already run on the server. **DEVICE COMMANDS** have not: they are work
only the hub can do, and it executes and acknowledges them separately. Keeping the two apart
is what stops a client replaying a vendor command that already happened.

**AGENTIC REASONING** is empty on a normal run, and that is deliberate — extended reasoning is
a latency cost a guest pays for, so `LOOP_LIMITS.thinkingBudget` is 0 (§25). For a debugging
run set `WOOHOO_THINKING_BUDGET` on the gateway to a token budget and the model's own summary
is recorded. It never reaches the guest: thought parts are kept out of the spoken reply.

## Watch the turn budget

`R9.turn_rate` allows 30 turns per device per hour. A script longer than that gets later turns
denied rather than answered, and the run tells you nothing. Spread a long script across
devices, or wait the hour out.
