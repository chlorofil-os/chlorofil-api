# Contract coverage

Status of every operation in [contract/openapi.yaml](../contract/openapi.yaml) and every channel
and event in [contract/asyncapi.yaml](../contract/asyncapi.yaml), vendored from the framework at
tag `v0.7.1`. "Before" is the first commit (`b3fe682`, L0 only); "Now" is this tree.

- **implemented**: served with the contract's validation, status codes and persistence.
- **partial**: served, but part of what the operation can do depends on something this backend
  does not provide (named in Notes).
- **missing (501)**: answered `501 not-implemented`.
- **Auth** `bearer`: the operation needs an auth scheme other than `none` (contract), so it is
  served only with `API_USERS_FILE`; anonymous servers answer it 501 as an unadvertised level or
  feature.

## Summary

| | Before | Now |
| --- | --- | --- |
| Operations implemented | 3 / 64 | 61 / 64 |
| Operations partial | 0 | 3 |
| Operations missing (501) | 61 | 0 |
| Served anonymously | 3 | 25 (L0–L3, L5, `schemasWrite`, `export`, `import`, `importAsync`, `streamTicket`, `history`) |
| AsyncAPI channels | 0 / 2 | 2 / 2 |
| AsyncAPI event types | 0 / 11 | 11 / 11 |

## HTTP operations

| Tag | operationId | Method and path | Level · feature | Auth | Before (b3fe682) | Now | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| capabilities | `getCapabilities` | GET `/capabilities` | L0 | any | implemented | implemented |  |
| document | `getDocument` | GET `/workspaces/{ws}/document` | L0 | any | implemented | implemented | weak `If-None-Match` list match; `*` does not 304 |
| document | `putDocument` | PUT `/workspaces/{ws}/document` | L0 | any | implemented | implemented | at L1+ derives records, tombstones dropped cards, `workspace.reset` (`document-replaced`) |
| workspaces | `listWorkspaces` | GET `/workspaces` | L1 | any | missing (501) | implemented | keyset pages by workspace id (`limit` default 200, at most `maxPullLimit`) |
| workspaces | `createWorkspace` | POST `/workspaces` | L1 | any | missing (501) | implemented |  |
| workspaces | `getWorkspace` | GET `/workspaces/{ws}` | L1 | any | missing (501) | implemented |  |
| workspaces | `deleteWorkspace` | DELETE `/workspaces/{ws}` | L1 | any | missing (501) | implemented | drops the workspace's scheduled notifications |
| cards | `createCard` | POST `/workspaces/{ws}/cards` | L1 | any | missing (501) | implemented |  |
| cards | `getCard` | GET `/workspaces/{ws}/cards/{id}` | L1 | any | missing (501) | implemented |  |
| cards | `patchCard` | PATCH `/workspaces/{ws}/cards/{id}` | L1 | any | missing (501) | implemented |  |
| cards | `deleteCard` | DELETE `/workspaces/{ws}/cards/{id}` | L1 | any | missing (501) | implemented |  |
| cards | `moveCard` | POST `/workspaces/{ws}/cards/{id}/move` | L1 | any | missing (501) | implemented |  |
| cards | `getHistory` | GET `/workspaces/{ws}/cards/{id}/history` | L1 · history | any | missing (501) | implemented |  |
| blobs | `uploadBlob` | POST `/workspaces/{ws}/blobs` | L5 | any | missing (501) | implemented |  |
| blobs | `getBlob` | GET `/workspaces/{ws}/blobs/{blobId}` | L5 | any | missing (501) | implemented |  |
| blobs | `deleteBlob` | DELETE `/workspaces/{ws}/blobs/{blobId}` | L5 | any | missing (501) | implemented |  |
| sync | `syncPull` | GET `/workspaces/{ws}/sync/pull` | L2 | any | missing (501) | implemented | an empty page answers the request's checkpoint |
| sync | `syncPush` | POST `/workspaces/{ws}/sync/push` | L2 | any | missing (501) | implemented |  |
| sync | `syncStream` | GET `/workspaces/{ws}/sync/stream` | L3 | any | missing (501) | implemented | SSE, `Last-Event-ID` / `lastEventId` resume, tickets |
| sync | `createStreamTicket` | POST `/workspaces/{ws}/sync/stream-ticket` | L3 · streamTicket | any | missing (501) | implemented | single use, 60 s, saved hashed in SQLite |
| share | `getEffectivePermissions` | GET `/workspaces/{ws}/cards/{id}/permissions` | L4 | bearer | missing (501) | implemented |  |
| share | `listGrants` | GET `/workspaces/{ws}/cards/{id}/grants` | L4 | bearer | missing (501) | implemented |  |
| share | `createGrant` | POST `/workspaces/{ws}/cards/{id}/grants` | L4 | bearer | missing (501) | implemented |  |
| share | `deleteGrant` | DELETE `/workspaces/{ws}/cards/{id}/grants/{grantId}` | L4 | bearer | missing (501) | implemented |  |
| share | `listLinkTokens` | GET `/workspaces/{ws}/cards/{id}/links` | L4 | bearer | missing (501) | implemented |  |
| share | `createLinkToken` | POST `/workspaces/{ws}/cards/{id}/links` | L4 | bearer | missing (501) | implemented |  |
| share | `revokeLinkToken` | DELETE `/workspaces/{ws}/cards/{id}/links/{linkId}` | L4 | bearer | missing (501) | implemented |  |
| share | `redeemLinkToken` | POST `/links/{token}` | L4 | bearer | missing (501) | implemented | 401 without a signed-in caller |
| schemas | `getSchemas` | GET `/workspaces/{ws}/schemas` | L1 | any | missing (501) | implemented |  |
| schemas | `putSchemas` | PUT `/workspaces/{ws}/schemas` | L1 · schemasWrite | any | missing (501) | implemented |  |
| transfer | `exportWorkspace` | GET `/workspaces/{ws}/export` | L0 · export | any | missing (501) | implemented |  |
| transfer | `importWorkspace` | POST `/workspaces/{ws}/import` | L0 · import | any | missing (501) | implemented |  |
| assistant | `createAssistantTurn` | POST `/workspaces/{ws}/assistant/turns` | L0 · assistant | any | missing (501) | partial | relay to `API_ASSISTANT_UPSTREAM` (e.g. contract/dev/assistant.mjs) or scripted turns (`API_ASSISTANT_SCRIPT`); 501 when neither is set |
| transfer | `getJob` | GET `/jobs/{id}` | L0 · importAsync | any | missing (501) | implemented | jobs saved in SQLite for 7 days; one a restart interrupted reads `failed` |
| identity | `getMe` | GET `/me` | L0 | bearer | missing (501) | implemented | bearer auth only (501 anonymous) |
| identity | `listPeople` | GET `/workspaces/{ws}/people` | L4 | bearer | missing (501) | implemented | users file + groups |
| activity | `listActivity` | GET `/workspaces/{ws}/activity` | L1 · activity | bearer | missing (501) | implemented |  |
| notifications | `listNotifications` | GET `/me/notifications` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `markNotificationsRead` | POST `/me/notifications/read` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `deleteNotification` | DELETE `/me/notifications/{notificationId}` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `createNotification` | POST `/workspaces/{ws}/notifications` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `listScheduledNotifications` | GET `/workspaces/{ws}/notifications/scheduled` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `cancelScheduledNotification` | DELETE `/workspaces/{ws}/notifications/scheduled/{key}` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `userStream` | GET `/me/stream` | L0 · notifications | bearer | missing (501) | implemented | SSE, replay of the last 1000 events per user (saved in SQLite, so across restarts), else `user.reset` |
| notifications | `createUserStreamTicket` | POST `/me/stream-ticket` | L0 · notifications | bearer | missing (501) | implemented | as createStreamTicket |
| notifications | `listChannels` | GET `/me/notification-channels` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `createChannel` | POST `/me/notification-channels` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `updateChannel` | PATCH `/me/notification-channels/{channelId}` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `deleteChannel` | DELETE `/me/notification-channels/{channelId}` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `testChannel` | POST `/me/notification-channels/{channelId}/test` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `connectChannel` | POST `/me/notification-channels/connect/{kind}` | L0 · notifications | bearer | missing (501) | partial | no OAuth connector is declared, so every kind answers 400 (contract-valid) |
| notifications | `listWorkspaceChannels` | GET `/workspaces/{ws}/notification-channels` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `createWorkspaceChannel` | POST `/workspaces/{ws}/notification-channels` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `updateWorkspaceChannel` | PATCH `/workspaces/{ws}/notification-channels/{channelId}` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `deleteWorkspaceChannel` | DELETE `/workspaces/{ws}/notification-channels/{channelId}` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `testWorkspaceChannel` | POST `/workspaces/{ws}/notification-channels/{channelId}/test` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `connectWorkspaceChannel` | POST `/workspaces/{ws}/notification-channels/connect/{kind}` | L0 · notifications | bearer | missing (501) | partial | as connectChannel |
| notifications | `getNotificationPreferences` | GET `/me/notification-preferences` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `putNotificationPreferences` | PUT `/me/notification-preferences` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `createPushSubscription` | POST `/me/push-subscriptions` | L0 · notifications | bearer | missing (501) | implemented | Web Push sent only with `API_VAPID_*` set |
| notifications | `deletePushSubscription` | DELETE `/me/push-subscriptions` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `listWatches` | GET `/me/watches` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `putWatch` | POST `/me/watches` | L0 · notifications | bearer | missing (501) | implemented |  |
| notifications | `deleteWatch` | DELETE `/me/watches/{watchId}` | L0 · notifications | bearer | missing (501) | implemented |  |

## AsyncAPI channels and events

| Channel | Event | Before | Now | Notes |
| --- | --- | --- | --- | --- |
| `workspaceStream` `GET /workspaces/{ws}/sync/stream` | `card.upserted` | missing | implemented | CloudEvents 1.0 envelope, `id` = checkpoint |
| | `card.deleted` | missing | implemented | tombstones go to every reader (L4) |
| | `card.moved` | missing | implemented | parentId or orderKey changed |
| | `workspace.reset` | missing | implemented | document PUT at L1+, import, expired `Last-Event-ID` |
| | `activity.appended` | missing | implemented | feature `activity` (bearer) |
| `userStream` `GET /me/stream` | `notification.created` | missing | implemented | feature `notifications` (bearer) |
| | `notification.read` | missing | implemented | |
| | `notification.deleted` | missing | implemented | |
| | `watch.changed` | missing | implemented | |
| | `watch.deleted` | missing | implemented | |
| | `user.reset` | missing | implemented | resume past the kept 1000 events, or after a restart |

## Checks

- `npm run check`: `node --test` over `test/*.test.js`: L0 document rules, L1 tree and placement
  rules, schemas, history, export/import (async job), L2 push/pull (replay, conflicts,
  rejections, paging, expired checkpoints), L3 stream (live, resume, reset, tickets), L4 grants,
  groups, links, people, last owner, activity, notifications, scheduled notifications, watches,
  channels, L5 blobs, restarts against the same SQLite file, plus unit tests of the users file,
  Web Push encryption and VAPID, and webhook address filtering.
- `npm run contract:fuzz`: Schemathesis 4.31.0 with the framework's `schemathesis.toml` against
  a bearer-auth server at L0–L5 with every feature but `assistant`; the SSE streams and the
  assistant are excluded, as in the framework's own fuzz run against its fake.

### Schemathesis diagnosis

From a run with `--report har,ndjson,json` (4912 cases) and the default run (24061 cases), checked
again against the 0.7.1 contract in CI (12741 cases, 6 errored, no failure):

- **Errored cases** (1 to 34 per run): the run report lists no error and the HAR has one response
  fewer than cases, with no 5xx at all. They are cases Schemathesis could not send: its capability
  probe reports that a NULL byte in a header is refused, which Node's HTTP parser does before the
  server sees the request. No server defect.
- **"Schema validation mismatch"** (15 to 17 operations; 0.7 adds `PATCH /tenants/{tenantId}` and
  `POST /links/{token}`, for a generated tenant or token): `positive_data_acceptance` passed for every
  operation, so no schema-valid request got an undocumented status. Per operation, the 4xx are:
  - state the generator cannot know: a generated `If-Match` → 412 (`putDocument` 414 of 456,
    `importWorkspace` 390 of 417, `putSchemas` 198 of 215, `moveCard`, `deleteCard`,
    `deleteWorkspace`); a generated checkpoint → 410 (`syncPull`); ids outside the seeded
    workspace → 404 (`patchCard` 208 of 222, `moveCard`, `deleteWorkspace` 30 of 38); a generated
    `parentId` → 409 (`createCard`);
  - documented rules beyond the JSON Schema: recipients without access (`createNotification`), a
    connector kind the backend does not declare and `config` against its `configSchema` (the four
    channel and connect operations), a cursor the server did not issue
    (`listScheduledNotifications`), a non-`*` `If-None-Match` on `putDocument`;
  - the negative-data cases of the coverage phase, which also count towards the warning.
- **"Authentication failed"** on `DELETE /tenants/{tenantId}/members/{userId}`: only 403, the
  contract's `NotMember` for a generated tenant the fuzz user is not in; in its own tenant the one
  admin is the last one (409 `last-admin`). No server defect.
- **"Missing test data"** (8 operations): generated ids find nothing (404); 7 of them are reached
  through links whose data the run cannot reuse, and nothing links to a scheduled notification's
  `key`.
- Contract side: no OpenAPI link carries `$response.header.ETag` from `getDocument`,
  `getWorkspace` or `getSchemas` to `putDocument`, `importWorkspace`, `deleteWorkspace` or
  `putSchemas`, so Schemathesis never sends a current `If-Match` there and mostly sees 412.

## Not provided

- OAuth notification connectors (`connect: oauth`) and email channels: none is declared, so
  clients never offer them.
- Model access for `createAssistantTurn`: relayed to a separate assistant server.
