# Which enterprise endpoint each agent tool calls

The agent has 24 tools. The enterprise API has 731 endpoints. This is the join: for every
tool, the endpoint an `EnterpriseApiAdapter` would call, and — more usefully — the tools
that have **no** endpoint behind them.

Full inventory: `enterprise-api-endpoints.md`. Base: `https://enterprise.heywoohoo.com`.

Confidence is marked, because guessing here produces an adapter that fails in a room:

- **confirmed** — route read, shape understood
- **likely** — route exists and plainly fits, request/response shape not yet verified
- **none** — nothing in the API does this

## Before the table: two vendors, one of them unguarded

Room automation exists twice, under `/v1/interel/*` and `/v1/honeywell/*`, with near-identical
operations. They are **not** interchangeable:

- `interel.js` routes every write through `simulateIfDemo`. On a demo domain (default `127`)
  the command returns `{"simulated": true, ...}` and never reaches hardware.
- `honeywell.js` has **no simulator guard**. Every call moves a real room.

The adapter should prefer `/v1/interel/*` and treat `/v1/honeywell/*` as production-only.
Which vendor a property actually runs comes from
`GET /v1/roomAutomationService/:propertyId/:roomId`, which is the same catalogue
`adapter-masterdb` reads straight from Postgres — the HTTP route to identical data.

Also note `honeywell.js` has no `toggleLight` at all, so lighting on a honeywell property
goes through scenes or the automation catalogue, not a direct call.

---

## Room automation

| Tool | Endpoint | Confidence |
|---|---|---|
| `room.get_state` | `GET /v1/interel/getRoomStatus/:hubId` · `GET /v1/honeywell/getRoomStatus/:hubId` | confirmed |
| `lighting.set` | `POST /v1/interel/toggleLight` | confirmed (interel only) |
| `climate.set_temperature` | `POST /v1/interel/changeSetpoint` · `POST /v1/honeywell/changeSetpoint` | confirmed |
| `climate.set_mode` | `POST /v1/interel/setFanMode` · `POST /v1/honeywell/setFanMode` | confirmed |
| `curtains.set` | `POST /v1/interel/setCurtainState` · `setBlindState` · `POST /v1/honeywell/setCurtainState` | confirmed |
| `dnd.set` | `POST /v1/interel/setDnd` · `POST /v1/honeywell/setDnd` | confirmed |
| `scene.apply` | `POST /v1/interel/callScene` · `POST /v1/honeywell/callScene` (+ `clearScene`) | confirmed |
| `tv.control` | `POST /v1/tvcontrol/control` | likely |

Body shape for the vendor writes is `{ "data": <value> }`; the hub is **not** in the body —
`domainAuth` resolves it from the caller's JWT and explicitly refuses a body override.

`setMur` ("make up room") has no agent tool and is arguably a housekeeping signal rather than
automation. Worth a decision.

## Guest services

| Tool | Endpoint | Confidence |
|---|---|---|
| `service.create_request` | `POST /v1/houseKeeping/createOrder` | likely |
| `service.get_status` | — closest is `GET /v1/alert/allOrders` | **none** (no per-request status route) |
| `service.cancel_request` | — | **none** |
| `fnb.get_menu` | `GET /v1/fnb/categories` → `GET /v1/fnb/subCategories/:id` → `GET /v1/fnb/products` | confirmed |
| `fnb.place_order` | `POST /v1/fnbOrder/order` | likely |
| `fnb.get_order_status` | `GET /v1/fnbOrder/order/:id` | likely |
| `media.control` | `/v1/relaxationMusic/default/tracks` · `PUT /v1/hub/music/:id` | likely |

Housekeeping is a catalogue (`categories` → `subCategories` → `items`) and then an order,
so `service.create_request` needs the item id, not free text. That is a real shape mismatch
with the tool's current input and needs resolving before the adapter is written.

## Stay and guest

| Tool | Endpoint | Confidence |
|---|---|---|
| `stay.get_info` | `GET /v1/room/:id` · `GET /v1/room/guests/:id` · `GET /v1/room/booking/all/room/:roomId` | likely |
| `stay.set_wakeup_call` | `POST /v1/alarm/` | likely |
| `stay.request_late_checkout` | — see warning | **none** |
| `preferences.set` | `PUT /v1/user/` | likely |

**`POST /v1/room/checkout` is a real checkout**, not a late-checkout request. The agent must
never call it. A late-checkout *request* belongs on the housekeeping or alert path; there is
no dedicated endpoint.

This is also where the room number lives — the agentic `StayView` omits it today, which is
why the assistant says it does not know the room. `GET /v1/room/:id` has it.

## Knowledge and people

| Tool | Endpoint | Confidence |
|---|---|---|
| `property.search_knowledge` | `POST /v1/faq/faqQuery` · `GET /v1/faq/all` | likely |
| `staff.connect` | `GET /v1/sip-configure/room/:roomId/credentials` then SIP | likely |
| `staff.escalate_urgent` | `POST /v1/alert/` | likely |
| `knowledge.answer_general` | — stays on Gemini + Wikipedia | n/a by design |

---

## Endpoints the agent must never reach

Not a policy file yet — write them into the adapter's allowlist, not its denylist.

| Endpoint | Why |
|---|---|
| `POST /v1/room/checkout` · `/checkin` | Ends or starts a stay. Billing consequences. |
| `DELETE /v1/room/` · `/v1/room/booking/:id` | Destroys records. |
| `POST /v1/user/domainAdmin` · `PUT /v1/user/assign/:id` | Privilege grants. |
| everything under `/v1/superAdmin/*` · `/v1/admin/*` | Fleet-wide configuration. |
| `DELETE` anywhere in `/v1/fnb/*` · `/v1/faq/*` · `/v1/houseKeeping/*` | Edits the property's catalogue. |
| `/v1/flow` · `/v1/dialogFlow` | The engines agentic replaces. Calling them re-enters the old path. |

The agent reaching any of these would be a policy failure, not a feature. The adapter should
expose only the ~20 endpoints in the tables above.

## What this changes about scope

The join is better than expected for **room automation** — every control tool has a real
endpoint, and the simulator makes them safe to exercise. It is worse than expected for
**service requests**: three tools have no endpoint, and `service.create_request` needs a
catalogue lookup the tool's input does not currently carry.

Suggested order: automation first (complete, guarded, testable), F&B second (complete but
unverified shapes), service requests last (needs tool-contract changes, not just an adapter).

## Regenerating the inventory

```bash
# from the woohoo-enterprise-api clone, branch security/remediation-20260823
python agentic/tools/extract-endpoints.py --repo ../woohoo-enterprise-api
```

Parses `this.router.<method>(...)` per route file and joins against the `this.app.use(...)`
mounts in `src/app.js`. A route added without a mount, or mounted without a route, is simply
absent — so a surprising gap is worth checking by hand before concluding the API lacks it.
