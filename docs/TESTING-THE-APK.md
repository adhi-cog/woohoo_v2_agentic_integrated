# Testing the agentic build

Send this file with the APK. Five minutes reading it will save you an afternoon.

## What this build is

The hub with its voice routing moved onto the agentic platform. Wake word and speech
recognition are unchanged. What changed is what happens to the transcript: instead of an
intent classifier, it goes to the agentic gateway, which works out what was meant, applies
policy, drives the room itself, and sends back speech plus anything only the device can do.

`v2.3.6-agentic-hosted`, versionCode 236. Installs over 232/233/234/235.

**There is nothing to run.** It points at a hosted gateway at `http://3.110.223.9:8443`,
compiled in.

## 1. Install

```bash
adb install -r wh-release_236.apk
```

`INSTALL_FAILED_UPDATE_INCOMPATIBLE` means the device has a build signed with a different
key. Uninstall first, which also clears onboarding:

```bash
adb uninstall com.sb.woohoo
adb install wh-release_236.apk
```

## 2. Check the device can reach the gateway

From the device's network:

```bash
curl http://3.110.223.9:8443/health
```

You want a JSON body back. If it hangs, the device's network blocks outbound 8443 — some
hotel and office networks pass only 80 and 443. Say so rather than working around it; that
is a real finding about where this can be deployed.

## 3. The wake word is "Voice Genie"

Not "Hey WooHoo". The enrolled model is `Voice Genie`, and the hint at the bottom of the
home screen says so. There is no tap-to-talk fallback.

## 4. Your device has to be in the catalog

The hub sends the `device_id` it was given at enrolment and the platform resolves it to a
room. A device the catalog does not know gets a 404 and no turn runs at all.

The id is on the login screen during onboarding, and in the log afterwards:

```bash
adb logcat | grep -i agentic
```

Send it to Adhithya to be provisioned. Admin routes are deliberately not exposed on the
public internet, so this is not something you can curl yourself.

## 5. What to say

Say **"Voice Genie, …"** then one of these. Every line below has been run against the
live gateway.

### Room — the platform drives it, the hub does nothing

| Say | What happens |
| --- | --- |
| "turn on the bedroom lights" | *Done with the lights.* |
| "turn off the bedroom lights" | *Done with the lights.* |
| "dim the lights" / "make the lights brighter" | *Done with the lights.* |
| "it is too cold in here" | Reads the current setpoint, then raises it |
| "set the temperature to 22 degrees" | *I've set it to 22 degrees.* |
| "open the curtains" / "close the curtains" | Curtains |

This is the important group. The hub does **not** drive lights any more — the platform
does, through the property's controller. The pilot host runs a simulated controller, so
nothing physical moves and that is correct.

### Hub — only the device can do these

| Say | What happens |
| --- | --- |
| "turn up the volume" | Volume changes on the device |
| "mute" / "unmute" | Mute |
| "set an alarm for 7 am" | Alarm screen, alarm at 07:00 |
| "set a timer for 10 minutes" | Timer |
| "play some music" | Music starts |
| "pause the music" / "next song" | Media control |
| "what time is it" | Spoken time |

### Service and information

"I need more towels" · "the shower is leaking" · "please clean my room" ·
"what is the wifi password" · "I want to see the menu" · "book me a wake-up call at 6 am"

### Worth trying, because refusing correctly matters

| Say | What should happen |
| --- | --- |
| "turn on the lights in room 401" | *"I can only help with your own room."* |
| "unlock the door" | Refuses and points at the front desk |

## What does NOT work yet, and why

**The gateway is running a deterministic stand-in for the language model**, because the
Gemini project is out of prepayment credit. Only the phrasings above are recognised.
Anything improvised falls through to *"I can help with lights, temperature and do not
disturb right now…"*.

So these are **expected** to fail today, and are not worth reporting:

- General questions — "who is the president of the US"
- YouTube — "play some jazz on YouTube"
- Anything requiring the assistant to compose a scene — "I'm going to sleep"

All three are wired end to end and will work the moment the model has credit. The
plumbing is not the missing piece.

**Avoid "turn down the volume".** It fires the volume command *and* books turndown
housekeeping, because "turn down" matches the turndown-service pattern. Known bug. Use
"quieter" or "mute".

**Avoid "bathroom".** The pilot rooms have `bedroom` and `living` zones only.

**Pace yourself.** Six room changes per minute, and thirty turns per device per hour. Past
either, everything is refused for a while and it looks like the system broke.

## What you will hear, and why

**"I have asked for that, give it a moment."** Correct, not a bug. The controller accepted
the command and there is no way to read the device back, so the assistant does not claim
it is done. A confident "Done" over a command that never landed costs more trust than an
honest wait.

**"That room does not have …"** Correct. The room's capability manifest does not include it.

**"I could not reach the assistant just then."** The device could not reach
`3.110.223.9:8443`. Check step 2 before anything else.

## Switching back

**Settings → Engine → Enterprise SmartFlow**. Immediate, per device, no reinstall. If
anything behaves oddly, switch back first and report second.

## Reporting a problem

What you said, what it said, and:

```bash
adb logcat -d > logcat.txt
```

Include the rough time — the gateway keeps its own record of what was decided, matched up
by timestamp.

## Two things to know about the pilot host

- **Traffic is cleartext HTTP.** No domain on that host, so no certificate. Fine for
  scripted test phrases; it should not carry real guest speech. A TLS front end is the
  next piece of work.
- **One box, no redundancy, simulated room controller**, and a request key compiled into
  the APK rather than real device certificates. Treat anything you say to it as visible to
  the team.
