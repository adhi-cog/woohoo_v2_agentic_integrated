#!/usr/bin/env node
/**
 * Capture agentic turns from a RUNNING gateway, as a readable transcript.
 *
 * The device simulator (`npm run turn`) builds the app in-process, which is the right tool
 * for developing behaviour but tells you nothing about a deployment: a different machine, a
 * different model, a different adapter, an edge in front. This one speaks to a real gateway
 * over HTTP, so what it records is what the hub would actually have received.
 *
 * Nothing here reconstructs the agent's thinking. /v1/turn already returns the whole trace
 * (reasoning, pipeline spans, per-call policy verdicts, head-end traffic, device commands);
 * this only renders it, and writes the raw JSON beside the text so nothing is lost to
 * formatting.
 *
 * Run it from the repository root so the default output lands in ./logs:
 *
 *   node agentic/tools/trace-capture/src/cli.mjs \
 *     --base http://3.110.223.9:8443 --key-file ./key.txt --device d_412a \
 *     "turn on the lights" "i am going to sleep"
 *
 *   node agentic/tools/trace-capture/src/cli.mjs --script agentic/tools/trace-capture/scripts/pilot.txt
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function parseArgs(argv) {
  const out = {
    base: process.env.WOOHOO_BASE ?? 'http://3.110.223.9:8443',
    key: process.env.WOOHOO_PILOT_KEY ?? '',
    device: 'd_412a',
    confidence: 0.95,
    out: null,
    script: null,
    label: '',
    utterances: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') out.base = argv[++i];
    else if (a === '--key') out.key = argv[++i];
    else if (a === '--key-file') out.key = readFileSync(argv[++i], 'utf8').trim();
    else if (a === '--device' || a === '-d') out.device = argv[++i];
    else if (a === '--confidence' || a === '-c') out.confidence = Number(argv[++i]);
    else if (a === '--out' || a === '-o') out.out = argv[++i];
    else if (a === '--script' || a === '-s') out.script = argv[++i];
    else if (a === '--label') out.label = argv[++i];
    else out.utterances.push(a);
  }
  return out;
}

/** Blank lines and lines starting with # are skipped, so a script can explain itself. */
function readScript(path) {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

const pad = (s, n) => String(s).padEnd(n);
const RULE = '='.repeat(78);
const THIN = '-'.repeat(78);

/** Span attributes are hints, not payload: keep them on one line. */
function renderAttrs(attrs) {
  const entries = Object.entries(attrs ?? {}).filter(([, v]) => v !== undefined && v !== null);
  if (!entries.length) return '';
  return entries
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' ')
    .slice(0, 160);
}

function renderTurn(index, utterance, body, httpStatus, wallMs) {
  const L = [];
  L.push(RULE);
  L.push(`TURN ${index}   ${new Date().toISOString()}   HTTP ${httpStatus}   ${wallMs}ms round trip`);
  L.push(RULE);

  L.push('');
  L.push('USER SAID');
  L.push(`  "${utterance}"`);

  if (httpStatus !== 200) {
    L.push('');
    L.push('REQUEST FAILED - no trace to show');
    L.push('  ' + JSON.stringify(body).slice(0, 600));
    L.push('');
    return L.join('\n');
  }

  L.push('');
  L.push('FINAL ANSWER (spoken back to the guest)');
  L.push(`  "${body.speech ?? ''}"`);
  if (body.screen) L.push('  screen: ' + JSON.stringify(body.screen).slice(0, 400));

  L.push('');
  L.push("AGENTIC REASONING (the model's own summary)");
  const reasoning = (body.reasoning ?? '').toString().trim();
  L.push(reasoning ? reasoning.split('\n').map((l) => '  ' + l).join('\n') : '  (none recorded)');

  L.push('');
  L.push('PIPELINE - the flow this turn actually took');
  for (const s of body.pipeline ?? []) {
    const indent = '  ' + '  '.repeat(s.depth ?? 0);
    const attrs = renderAttrs(s.attrs);
    const mark = s.status === 'error' ? 'ERROR' : 'ok';
    L.push(`${indent}${pad(s.name, Math.max(2, 40 - indent.length))} ${pad(s.ms + 'ms', 8)} ${pad(mark, 6)}${attrs}`);
    if (s.error) L.push(`${indent}  !! ${s.error}`);
  }
  if (!(body.pipeline ?? []).length) L.push('  (no spans)');

  L.push('');
  L.push('TOOL CALLS - executed server side, already done');
  if ((body.calls ?? []).length) {
    L.push(`  ${pad('tool', 32)}${pad('tier', 6)}${pad('verdict', 10)}${pad('ok', 5)}${pad('ms', 7)}rule / reason`);
    for (const c of body.calls) {
      L.push(
        `  ${pad(c.tool, 32)}${pad(c.tier ?? '', 6)}${pad(c.verdict ?? '', 10)}` +
          `${pad(c.ok ? 'yes' : 'NO', 5)}${pad(c.latencyMs ?? '', 7)}` +
          `${c.ruleId ?? ''}${c.reason ? ' - ' + c.reason : ''}${c.error ? ' !! ' + c.error : ''}`,
      );
    }
  } else {
    L.push('  (none)');
  }

  L.push('');
  L.push('DEVICE COMMANDS - for the hub to run, NOT yet executed');
  const dcs = body.deviceCommands ?? [];
  if (dcs.length) for (const d of dcs) L.push('  ' + String(d.command ?? d.name ?? JSON.stringify(d)));
  else L.push('  (none)');

  L.push('');
  L.push('HEAD-END TRAFFIC - what the building controller was actually asked');
  const vcs = body.vendorCalls ?? [];
  if (vcs.length) for (const v of vcs) L.push('  ' + JSON.stringify(v).slice(0, 220));
  else L.push('  (none)');

  if (body.guardrails) {
    L.push('');
    L.push('GUARDRAILS');
    for (const [k, v] of Object.entries(body.guardrails)) {
      L.push(`  ${pad(k, 30)}${typeof v === 'object' ? JSON.stringify(v).slice(0, 160) : v}`);
    }
  }

  L.push('');
  L.push('META');
  L.push(
    `  turnId=${body.turnId}  lane=${body.lane}  degradation=${body.degradationLevel}` +
      `  escalated=${body.escalated}  awaitingConfirmation=${body.awaitingConfirmation}`,
  );
  L.push(`  costUsd=${body.costUsd}  serverMs=${body.totalMs}`);
  L.push('');
  return L.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const utterances = args.script ? readScript(args.script) : args.utterances;
  if (!utterances.length) {
    console.error('usage: cli.mjs [--base URL] [--key-file F] [--device D] [--script F] "utterance" ...');
    process.exit(2);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = resolve(args.out ?? `logs/agentic-trace-${stamp}.txt`);
  const jsonPath = outPath.replace(/\.txt$/, '') + '.jsonl';
  mkdirSync(dirname(outPath), { recursive: true });

  const header = [
    RULE,
    'WOOHOO AGENTIC TRACE',
    RULE,
    `captured    ${new Date().toISOString()}`,
    `gateway     ${args.base}`,
    `device      ${args.device}`,
    `asr conf    ${args.confidence}`,
    args.label ? `label       ${args.label}` : null,
    `turns       ${utterances.length}`,
    '',
    "Every section below comes from the gateway's own /v1/turn response - the reasoning, the",
    'pipeline spans, the policy verdict per call. Nothing is reconstructed by this tool.',
    '',
    'TOOL CALLS have already run on the server. DEVICE COMMANDS have not: they are work only',
    'the hub can do, and it executes and acknowledges them separately. Keeping the two apart is',
    'what stops a client replaying a vendor command that already happened.',
    '',
  ]
    .filter((l) => l !== null)
    .join('\n');

  writeFileSync(outPath, header + '\n', 'utf8');
  writeFileSync(jsonPath, '', 'utf8');

  let ok = 0;
  let failed = 0;
  for (const [i, utterance] of utterances.entries()) {
    const started = Date.now();
    let status = 0;
    let body = {};
    try {
      const res = await fetch(`${args.base}/v1/turn`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(args.key ? { 'x-pilot-key': args.key } : {}),
        },
        body: JSON.stringify({
          deviceId: args.device,
          transcript: utterance,
          asrConfidence: args.confidence,
        }),
      });
      status = res.status;
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: 'NON_JSON_RESPONSE', detail: text.slice(0, 400) };
      }
    } catch (err) {
      body = { error: 'REQUEST_FAILED', detail: String(err) };
    }
    const wallMs = Date.now() - started;

    appendFileSync(outPath, renderTurn(i + 1, utterance, body, status, wallMs) + '\n', 'utf8');
    appendFileSync(jsonPath, JSON.stringify({ i: i + 1, utterance, status, wallMs, body }) + '\n', 'utf8');

    if (status === 200) ok++;
    else failed++;
    const speech = status === 200 ? String(body.speech ?? '').slice(0, 68) : `HTTP ${status} ${body.error ?? ''}`;
    console.log(`  ${pad(i + 1 + '.', 4)}${pad(utterance.slice(0, 38), 40)} -> ${speech}`);
  }

  appendFileSync(outPath, [THIN, `SUMMARY  ${ok} ok, ${failed} failed, ${utterances.length} total`, THIN, ''].join('\n'), 'utf8');
  console.log(`\n  text  ${outPath}\n  json  ${jsonPath}\n  ${ok} ok, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main();
