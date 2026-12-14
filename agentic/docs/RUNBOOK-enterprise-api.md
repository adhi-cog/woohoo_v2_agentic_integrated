# Runbook: driving real room automation through the Woohoo enterprise API

Say **"run step N"**. Each step is one action with one visible result. Steps are ordered so
nothing touches hardware until you say so.

- Enterprise API: `https://enterprise.heywoohoo.com` (`/v1/ping` is the only unauthenticated route)
- Box: `ubuntu@ec2-34-223-89-1.us-west-2.compute.amazonaws.com`, key `woohoo_v2/smartbeings_aws.pem`
- Code: `C:\Users\adhit\Documents\GitHub\woohoo-enterprise-api`, branch `security/remediation-20260823`
- Agentic pilot: `3.110.223.9`, key `Downloads/woohoo-dev.pem`

## Before step 1

One thing is needed and cannot be worked around: **a normal user account bound to the test
hub.** Not a domain-admin account — `domainAuth` hands admins a hardcoded `deviceId
= "12345"`, so an admin token cannot address a real hub. The account decides which room gets
driven; nothing in the request body can override it.

Give me: email, password, and the hub/room it belongs to.

## Safety, in one line

`/v1/interel/*` on **domain 127** is simulated and safe. `/v1/honeywell/*` has **no simulator
guard at all** — every call moves real hardware. Steps 1-8 never touch honeywell.

---

| # | Step | Touches hardware |
|---|---|---|
| 1 | Log in, confirm the session, report what the account resolves to | no |
| 2 | Read the room's automation catalogue | no |
| 3 | Read current room state | no |
| 4 | One simulated write | no (domain 127) |
| 5 | Full simulated sequence | no (domain 127) |
| 6 | Add the demo guard to `honeywell.js` | no |
| 7 | Build the catalogue repository | no |
| 8 | Build the automation adapter | no |
| 9 | Point the pilot at it and run a live turn | simulated only |
| 10 | Real hardware, one command | **YES** |

---

### 1. Log in and see what the account owns
Authenticate against `/v1/user` (or `/v1/room/login`), hold the JWT, and report the `domainId`,
`propertyId`, `roomId` and `hubId` it resolves to. **Stop and show you** before anything else —
if the domain is not 127, steps 4 and 5 are not simulated and we change plan.

### 2. Read the room's automation catalogue
`GET /v1/roomAutomationService/:propertyId/:roomId`. Every operation the room supports, the
vendor behind each, and the literal HTTP stored per state. This is the same data
`adapter-masterdb` reads straight from Postgres — here it is over HTTP.

### 3. Read current room state
`GET /v1/interel/getRoomStatus/:hubId`. Current setpoint, lights, DND, curtains. Read-only.
Gives us a before-picture for step 5.

### 4. One simulated write
`POST /v1/interel/setDnd` with `{"data":"enable"}`. Expect `{"simulated":true,...}` in the
response. If `simulated` is absent, **the command went somewhere real** — stop immediately.

### 5. Full simulated sequence
DND on, setpoint 22, lights on, curtains open, DND off, then re-read state. Each request and
response shown. Confirms the whole vocabulary works before any code is written against it.

### 6. Port the demo guard into `honeywell.js`
`interel.js` has `simulateIfDemo`; `honeywell.js` does not. Same few lines, applied to the
honeywell operations, so a mistake on domain 127 is recoverable instead of physical.
Committed on a branch, not pushed to anything live.

### 7. Build the catalogue repository
`WoohooApiCatalogRepository` implementing the existing `CatalogRepository` interface against
`/v1/properties/:id`, `/v1/room/:id`, `/v1/room/all/:propertyId`. Read-only, with unit tests.
Handles the JWT-plus-Redis session properly, including refresh. Not deployed.

### 8. Build the automation adapter
`EnterpriseApiAdapter implements AutomationAdapter`, driving `/v1/interel/*`, pinned to the
demo domain. Runs the existing `ConformanceTest` suite. This is adapter number four alongside
honeywell, masterdb and simulator — nothing above the adapter layer changes. Not deployed.

### 9. Point the pilot at it and run a live turn
Set `WOOHOO_CATALOG_URL` and the adapter on `3.110.223.9`, redeploy, then say **"good night"**
on the emulator with `turn-watch` running. You see the agent decide, policy allow, and the
vendor calls land on the enterprise API. Still simulated at the far end.

### 10. Real hardware
Only on an explicit instruction naming the property, room and hub, and stating you have
authorisation. One command, `changeSetpoint`, nothing else. Report exactly what the head-end
returned. Everything before this point is reversible; this is not.

---

## Rollback

Steps 6-8 are code on a branch — `git checkout` undoes them. Step 9 is two environment
variables; unset them and the gateway returns to seeded rooms and `mock-honeywell`. The pilot
rollback image on the box is `woohoo-pilot-rollback:20261129`.
