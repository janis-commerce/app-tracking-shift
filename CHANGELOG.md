# Changelog

## [Unreleased]

### Added

- Slack notification when a new version is published, using the organization reusable workflow

## [2.4.1] 2026-09-10

### Fixed

- An interrupted `Shift.open` no longer leaves a shift id stored without its status and data, and reopening the shift recovers whatever is missing from the shift Janis has open, so the app stops reporting the user as out of shift — and its closing deadline as never reached — while Janis still has the shift open [HDI-3569](https://janiscommerce.atlassian.net/browse/HDI-3569)

## [2.4.0] 2026-08-12

### Added

- Support for React Native 0.80.2: `react` peer dependency widened to `>=17.0.2 <20.0.0` and `react-native` to `>=0.71.5 <0.82.0` [APPSRN-473](https://janiscommerce.atlassian.net/browse/APPSRN-473)
- `Shift.open` now resolves the active shift on its own: it obtains the `userId`, checks the remote open shift and decides between creating, reusing or adopting a shift, always returning the shift id
- `Shift.refreshWorkLogs()` fetches the shift work logs, detects the one in progress, persists it and pauses the shift when it applies (domain logic previously living in the provider)
- `ShiftWorklogs.filterShiftWorkLogs({workLogs, shiftId, shiftStartDate})` to keep only the work logs belonging to a shift and not dated before it started
- `ShiftWorklogs.isPausingWorkLog(workLog)` to tell whether a work log actually pauses the shift
- `OfflineData.replaceAll(records)` to overwrite the offline buffer
- `ShiftInactivity.reset()` to clear the persisted inactivity expiry unconditionally
- `isShiftInitializationDone` exposed by `ShiftTrackingProvider`, so consumers can tell when the shift initialization finished
- `CustomError` class extending `Error` with `statusCode` and `code` fields, and an `isInternalError` static method to distinguish internal validation errors from API and connectivity ones
- `_withReopenRetry` executes a request and, when it fails because the shift is closed, reopens the shift and retries once automatically

### Changed

- `ShiftInactivity` persists the timer expiration (`TIMER_EXPIRES_AT`) instead of the last activity timestamp; `ShiftInactivity.lastTimerResetAt` becomes `ShiftInactivity.timerExpiresAt`. Resuming a timer with its remaining duration overwrote the activity marker and the derived `startDate` landed in the future; the expiration is invariant across resumptions and is now read instead of derived
- The inactivity `startDate` is capped at the current time and a resumed timer never runs longer than the configured timeout, so neither an inconsistent stored value nor a backwards clock adjustment can produce a future date
- Offline work logs are stamped with their origin `shiftId` and, when drained, only the ones belonging to the current shift are sent; orphan records are discarded to avoid the buffer getting stuck
- Operational storage keys (`SHIFT_ID`, `SHIFT_STATUS`, `SHIFT_DATA`, `CURRENT_WORKLOG_ID`, `CURRENT_WORKLOG_DATA`, `OFFLINE_DATA`, `TIMER_EXPIRES_AT`) use `expireWithVersion` to invalidate local state when the app version changes
- `openWorkLog` persists the activity before adjusting the status, so an interruption leaves the shift `opened` with activity (recoverable) instead of `paused` without activity (blocking)
- `WithShiftTracking` only shows the `pausedShiftComponent` when there is a valid, non-excluded work log in progress, avoiding a stuck orphan `paused` state
- `WithInactivityDetection` waits for the shift initialization before configuring the timer, and skips the inactivity work log when there is no shift or it already expired
- `useStorageValue` reads its default value from a ref and re-reads the key when subscribing, keeping the storage listener stable when the caller passes an inline default (e.g. `{}`). The listener was replaced on every render and writes landing in that window were lost
- `Shift.deleteShiftRegisters` also resets the inactivity timer expiry, so clearing the shift state no longer leaves a stale expiry persisted across sessions (e.g. on logout)
- `openWorkLog` and `finishWorkLog` use `CustomError.isInternalError` to decide whether to save work logs offline
- Bumped `@janiscommerce/app-storage` to `>=1.3.0` and `@janiscommerce/app-device-info` to `>=1.3.0`; added `@janiscommerce/oauth-native` as a peer dependency

### Removed

- `provider/helpers/openShift` helper; its logic now lives in `Shift.open`
- `provider/helpers/getShiftWorkLogsFromJanis` helper; its logic now lives in `Shift.refreshWorkLogs`

## [2.3.3] 2026-07-29

### Changed

- `ShiftInactivity` persists the timer expiration (`TIMER_EXPIRES_AT`) instead of the last activity timestamp (`LAST_TIMER_RESET_AT`); `ShiftInactivity.lastTimerResetAt` becomes `ShiftInactivity.timerExpiresAt` [HDI-3441](https://janiscommerce.atlassian.net/browse/HDI-3441)
- Capped the inactivity `startDate` at the current time and the resumed timer duration at the configured timeout, preventing a future date from an inconsistent stored value or a backwards clock adjustment [HDI-3441](https://janiscommerce.atlassian.net/browse/HDI-3441)
- `useStorageValue` reads its default value from a ref and re-reads the key when subscribing, keeping the storage listener stable when the caller passes an inline default (e.g. `{}`) [HDI-3441](https://janiscommerce.atlassian.net/browse/HDI-3441)

## [2.3.2] 2026-07-20

### Added

- `Shift.open` now resolves the active shift on its own (obtains the `userId`, checks the remote open shift and decides between creating, reusing or adopting a shift), always returning the shift id
- `ShiftWorklogs.filterShiftWorkLogs({workLogs, shiftId, shiftStartDate})` to filter work logs, keeping only those belonging to the given shift and not dated before it started
- `OfflineData.replaceAll(records)` to overwrite the offline buffer
- `ShiftInactivity.reset()` to clear the inactivity marker (`LAST_TIMER_RESET_AT`) unconditionally
- `Shift.refreshWorkLogs()` fetches the shift work logs, detects the one in progress, persists it and pauses the shift when it applies (domain logic previously living in the provider)

### Changed

- Offline work logs are stamped with their origin `shiftId` and, when drained, only the ones belonging to the current shift are sent; orphan records are discarded to avoid the buffer getting stuck
- Operational storage keys (`SHIFT_ID`, `SHIFT_STATUS`, `SHIFT_DATA`, `CURRENT_WORKLOG_ID`, `CURRENT_WORKLOG_DATA`, `OFFLINE_DATA`, `LAST_TIMER_RESET_AT`) now use `expireWithVersion` to invalidate local state when the app version changes
- `WithShiftTracking` only shows the `pausedShiftComponent` when there is a valid, non-excluded work log in progress
- `Shift.open` clears the inactivity marker when the shift identity changes (new/adopted), preventing inactivity work logs with a date earlier than the current shift
- Bumped `@janiscommerce/app-storage` to `>=1.3.0` and `@janiscommerce/app-device-info` to `>=1.3.0`; added `@janiscommerce/oauth-native` as a peer dependency

### Removed

- `provider/helpers/openShift` helper; its logic now lives in `Shift.open`
- `provider/helpers/getShiftWorkLogsFromJanis` helper; its logic now lives in `Shift.refreshWorkLogs`

## [2.3.1] 2026-05-18

### Added

- `CustomError` class extending `Error` with `code` and `statusCode` fields, and `isInternalError` static method to distinguish internal validation errors from API/connectivity errors
- `isShiftClosedError` helper to detect "No opened shift found" API errors
- `_withReopenRetry` private method that executes a callback and, if it fails with a closed shift error, reopens the shift and retries once automatically
- `reOpen` now accepts `{ updateStatusAfterReOpen }` option to conditionally skip the status update after reopening

### Changed

- `isClosed` now checks shift status via API (`getUserOpenShift`) instead of comparing local `dateToClose` date
- `openWorkLog`, `finishWorkLog`, `finish`, `update`, and `sendPendingWorkLogs` now use `_withReopenRetry` to handle closed shift errors automatically
- `openWorkLog` and `finishWorkLog` now use `CustomError.isInternalError` to determine whether to save worklogs offline
- `WithInactivityDetection` fixes `startDate` calculation: uses `lastTimerResetAt + timeout` only when `lastTimerResetAt` is a valid number, and removes `instanceId` from `useEffect` dependencies
- `ShiftInactivity.startTimer` no longer resets `instanceId` to `null` when called without one; uses `??` to preserve the existing value

## [2.3.0] 2026-03-31

### Removed

- Work log type retrieval now returns all available active types instead of a previously restricted subset

## [2.2.0] 2026-03-30

### Added

- `WithInactivityDetection` HOC to detect user inactivity on screen and report it as a worklog [APPSRN-484](https://janiscommerce.atlassian.net/browse/APPSRN-484)
- `resetInactivityTimer` and `stopInactivityTimer` methods to `Shift` for manual timer control [APPSRN-484](https://janiscommerce.atlassian.net/browse/APPSRN-484)

## [2.2.0-beta.2] 2026-03-19

### Added

`hasInactivityDetectionEnabled` getter for the shift class detects whether the client has configured inactivity or not.

## [2.2.0-beta.1] 2026-03-19

### Added

- `WithInactivityDetection` HOC, to track user inactivity on screen and report it to Janis
- `resetInactivityTimer` and `stopInactivityTimer` to handle inactivity timer from actions that are not detected by the HOC

## [2.1.0] 2026-03-18

### Added

- `getGlobalStaffSettings` to download and save client settings in storage

## [2.0.0] 2026-03-12

### Breaking Changes

- `openWorkLog()` now throws an error instead of returning `null` when receiving an invalid worklog
- `finishWorkLog()` now throws an error instead of returning `null` when receiving an invalid worklog

### Added

- @janiscommerce/apps-helpers as peerDependency
- @janiscommerce/apps-helpers as devDependency
- support for open worklog custom start date

### Changed

- local helpers functions were replaced by apps-helpers utils
- openWorklog and finishWorkLog date parameters

## [1.6.0] 2025-02-11

### Added

- `update()` method in Shift class to update shift warehouse without reopening

### Changed

- `open()` method now accepts optional `warehouseId` parameter

## [1.5.0] 2026-01-08

### Removed

- Peer dependency react-dom

## [1.4.0] 2025-12-02

### Added

- Realtime activity reporting when internet is reachable [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- Storage layer using @janiscommerce/app-storage [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- Hook useStorageValue with change listeners [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- Beta publish workflow for alpha/beta/rc tags [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)

### Changed

- Use Node 18 and npm cache in workflows [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- Branch coverage threshold set to 90% [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- ShiftWorklogs: rename postPendingBatch to batch, add createId/formatForJanis [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- Provider: shift state and current worklog managed via Shift and storage objects [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)

### Removed

- useMMKVObject hook and deleteStoredWorkLog utility [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)
- utils/storage getObject/setObject helpers and OfflineData.getLastRecord [APPSRN-453](https://janiscommerce.atlassian.net/browse/APPSRN-453)

## [1.4.0-beta.5] 2025-11-18

### Changed

- shift finish method will not update the shift status.

## [1.4.0-beta.4] 2025-11-13

### Added

- properties to get staff authorization and client worklogs

## [1.4.0-beta.3] 2025-11-12

### Changed

- changed shift privates methods visibility

## [1.4.0-beta.2] 2025-11-12

### Changed

- names of the methods that check shift expiration

## [1.4.0-beta.1] 2025-11-12

### Added

- Realtime activity reporting when user has internet connection
- Beta release workflow

## [1.3.0] - 2025-11-06

### Added

- hasWorkLogsTypes boolean

## [1.2.0] - 2025-09-18

### Added

- internal logic to openWorklog and finishWorkLog to manage ongoing activities

### Changed

- removed realm and event-tracker from project. Any storage operations are now handled by React-Native-MMKV.

### Fixed

- a conflict with dependencies
- error argument reported for crashlytics recordError
- error format returned by shift methods, now all errors have the same standard format

## [1.1.0] - 2025-09-01

### Added

- Setting validation when initializing or closing a worklog

## [1.0.1] - 2025-08-28

### Added

- Shift class to manage user's shifts
- An instance of time tracker service
- Shift react context with its provider
- StaffApiServices to handle api request for shift management.
- Function to get worklog abm
- Methods to init and finish worklogs
- Method to get shift report
- WithTrackingShift hoc
- Possibility to work offline
