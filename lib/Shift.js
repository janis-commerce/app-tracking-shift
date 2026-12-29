import {isArray, isEmptyArray, isEmptyObject, isNumber} from '@janiscommerce/apps-helpers';
import StaffService from './StaffApiServices';
import getUserId from './helpers/userInfo/getUserId';
import Storage from './db/StorageService';
import ShiftWorklogs from './ShiftWorklogs';
import ShiftInactivity from './ShiftInactivity';
import CustomError, {INTERNAL_CODE} from './CustomError';
import {
	isShiftClosedError,
	isInternetReachable,
	isValidDate,
	parseToISOString,
	Crashlytics,
	errorParser,
	getRejectedIndex,
} from './helpers';
import {
	SHIFT_ID,
	SHIFT_STATUS,
	SHIFT_DATA,
	CURRENT_WORKLOG_DATA,
	CURRENT_WORKLOG_ID,
	EXCLUDED_WORKLOG_TYPES,
	DEFAULT_REOPENING_EXTENSION_TIME,
	WORKLOG_TYPES_DATA,
	STAFF_SETTINGS,
} from './constant';
import Formatter from './Formatter';
import OfflineData from './OfflineData';
/**
 * Class to manage work shifts
 * @class Shift
 */

class Shift {
	/**
	 * @returns {boolean} hasStaffAuthorization => true if the user has staff MS authorization, false otherwise
	 */

	get hasStaffAuthorization() {
		const {settings} = Storage.get(STAFF_SETTINGS) || {};
		const {enabledShiftAndWorkLog = false} = settings || {};
		return enabledShiftAndWorkLog;
	}

	/**
	 * @returns {boolean} hasInactivityDetectionEnabled => true if the client configured inactivity time and this is greater than 0
	 */

	get hasInactivityDetectionEnabled() {
		const {settings} = Storage.get(STAFF_SETTINGS) || {};
		const {inactivityTimeout = 0} = settings || {};
		return isNumber(inactivityTimeout) && inactivityTimeout > 0;
	}

	/**
	 * @returns {boolean} hasPendingData => true if the user has pending data, false otherwise
	 */

	get hasPendingData() {
		return OfflineData.hasData;
	}

	get id() {
		return Storage.get(SHIFT_ID);
	}

	set id(id) {
		Storage.set(SHIFT_ID, id, {expireWithVersion: true});
	}

	get status() {
		return Storage.get(SHIFT_STATUS);
	}

	set status(status) {
		Storage.set(SHIFT_STATUS, status, {expireWithVersion: true});
	}

	get hasWorkTypes() {
		const {workLogTypes = []} = Storage.get(WORKLOG_TYPES_DATA) || {};

		return !!workLogTypes?.length;
	}

	/**
	 * Get the shift data
	 * @returns {Object} data => The shift data
	 */

	get data() {
		return Storage.get(SHIFT_DATA);
	}

	/**
	 * Set the shift data
	 * @param {Object} data => The shift data to set
	 */

	set data(data) {
		Storage.set(SHIFT_DATA, data, {expireWithVersion: true});
	}

	/**
	 * Get if there is a work log in progress
	 * @returns {boolean} true if there is a work log in progress, false otherwise
	 */

	get hasWorkLogInProgress() {
		return !!Storage.get(CURRENT_WORKLOG_ID);
	}

	get isOpen() {
		return this.status === 'opened';
	}

	/**
	 * Get if the shift is paused
	 * @returns {boolean} true if the shift is paused, false otherwise
	 */

	get isPaused() {
		return this.status === 'paused';
	}

	/**
	 * Check if the staff MS is enabled
	 * @returns {Promise<boolean>} true if the staff MS is enabled, false otherwise
	 */

	async checkStaffMSAuthorization() {
		const {enabledShiftAndWorkLog = false} = (await StaffService.getSettings()) || {};

		return enabledShiftAndWorkLog;
	}

	/**
	 * get global staff settings from the storage or fetch them from the staff API
	 * @returns {Promise<{enabledShiftAndWorkLog: boolean, inactivityTimeout: number}>} => Object with the global staff settings
	 * @param {Object} settings => Object with the global staff settings
	 * @param {boolean} settings.enabledShiftAndWorkLog => The client enabled the use of shift and work log
	 * @param {number} settings.inactivityTimeout => time configured by the client to detect if the user is inactive or not
	 */

	async getGlobalStaffSettings() {
		const {enabledShiftAndWorkLog = false, inactivityTimeout = 0} =
			(await StaffService.getSettings()) || {};

		return {
			enabledShiftAndWorkLog,
			inactivityTimeout,
		};
	}

	/**
	 * Open a work shift in the staff MS and record this event in the time tracking database.
	 * @param {Object} params
	 * @throws {Error} error
	 * @returns {Promise<string>} shiftId => ID related to the shift that has just been opened for the user
	 */

	async open({warehouseId = ''} = {}) {
		try {
			Crashlytics.log('openShift:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			const userId = await getUserId();
			const remoteShift = userId ? await this.getUserOpenShift({id: this.id, userId}) : {};

			// NEW: no userId or no remote open shift for the user
			if (!userId || isEmptyObject(remoteShift)) {
				await this.deleteShiftRegisters();
				const {result: shift} = await StaffService.openShift({warehouseId});
				const {id: shiftId = ''} = shift || {};
				const openedShift = await this.getUserOpenShift({id: shiftId});

				// The id is persisted last, acting as the commit marker of the three keys:
				// everything else gates on it, so an interruption before this point leaves
				// no shift at all (recoverable through ADOPT on the next open) instead of
				// an id without its status and data.
				this._changeStatus('opened');
				this.data = openedShift;
				this.id = shiftId;

				return shiftId;
			}

			// ADOPT: remote shift open with a different id than the local one
			if (this.id !== remoteShift.id) {
				this.deleteCurrentWorkLog();
				ShiftInactivity.reset();
				this._changeStatus(remoteShift.status);
				this.data = remoteShift;
				this.id = remoteShift.id;
			}

			// REUSE: same shift. The storage is key-value without transactions, so a
			// partial write can leave the id without its status or data. Each one is
			// only set when there is nothing stored, keeping what the app already knows:
			// a local 'paused' is not reflected by the staff MS and overwriting it would
			// resume a paused shift, and the stored data may hold a dateToClose already
			// extended or a warehouseId the staff MS does not reflect yet.
			if (!this.status) this._changeStatus(remoteShift.status);

			if (isEmptyObject(this.data || {})) this.data = remoteShift;

			return remoteShift.id;
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(
				parsedError,
				'An error occurred while trying to open a shift for the user'
			);
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Update the shift data in the staff MS and record this change in shift database.
	 * @param {Object} params
	 * @param {string} params.warehouseId => Warehouse ID related to the shift
	 * @throws {Error} error
	 * @returns {Promise<string>} shiftId => ID related to the shift that has just been updated for the user
	 */

	async update({warehouseId = ''} = {}) {
		try {
			Crashlytics.log('[updateShift]:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			// Avoid unnecessary updates if warehouseId hasn't changed
			if (this.data?.warehouseId === warehouseId) {
				return this.id;
			}

			const {result: shift} = await this._withReopenRetry(() =>
				StaffService.updateShift({warehouseId})
			);
			const {id: shiftId = ''} = shift || {};

			this.data = {
				...this.data,
				warehouseId,
			};

			return shiftId;
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(
				parsedError,
				'[updateShift]: An error occurred while trying to update the shift'
			);
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Finish a work shift in the staff MS and record this event in the time tracking database.
	 * @param {Object} params
	 * @throws {Error} error
	 * @returns {Promise<string>} shiftId => ID related to the shift that has just been closed for the user
	 */

	async finish({date} = {}) {
		try {
			Crashlytics.log('closeShift:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			if (this.hasPendingData) {
				await this.sendPendingWorkLogs();
			}

			const endDate = isValidDate(date) ? parseToISOString(date) : new Date().toISOString();
			const {result: shift} = await this._withReopenRetry(() => StaffService.closeShift({endDate}));
			const {id: shiftId = ''} = shift || {};

			this.data = {
				...this.data,
				endDate,
			};

			return shiftId;
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'An error occurred while trying to close user shift');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Open a work log in the staff MS and record this event in the time tracking database.
	 * @param {Object} workLog
	 * @param {string} workLog.referenceId => Reference ID related to the work log
	 * @param {string} workLog.name => Name related to the work log
	 * @param {string} workLog.type => Type related to the work log
	 * @param {number} workLog.suggestedTime => Suggested time related to the work log
	 * @param {string|number} workLog.startDate => Start date related to the work log. Accepts an ISO 8601 string in UTC format with milliseconds (e.g. "2026-03-05T10:00:00.000Z") or milliseconds since epoch (e.g. 1709636400000). Defaults to current date if omitted or invalid.
	 * @throws {Error} error
	 * @returns {Promise<string>} workLogId => ID related to the work log that has just been opened for the user
	 */

	async openWorkLog(workLog = {}) {
		let previousWorkLog = {};
		let openWorkLog = {};

		try {
			Crashlytics.log('openWorkLog:', workLog);

			if (!ShiftWorklogs.isValidWorkLog(workLog)) {
				throw new CustomError('must provide a valid activity to open a work log', INTERNAL_CODE);
			}

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			openWorkLog = {...workLog};

			openWorkLog.startDate = isValidDate(openWorkLog.startDate)
				? parseToISOString(openWorkLog.startDate)
				: new Date().toISOString();

			delete openWorkLog.endDate;

			if (this.hasWorkLogInProgress) {
				const {startDate, ...currentRest} = this.getCurrentWorkLog();

				if (startDate > openWorkLog.startDate) {
					throw new CustomError(
						"The new activity's start date is earlier than previous activity start date.",
						INTERNAL_CODE
					);
				}

				previousWorkLog = {
					...currentRest,
					endDate: openWorkLog.startDate,
				};
			}

			openWorkLog.id = ShiftWorklogs.createId(openWorkLog.referenceId);
			openWorkLog.shiftId = this.id;
			this.setCurrentWorkLog(openWorkLog);

			// Activity is persisted BEFORE adjusting the status: an interruption leaves 'opened'
			// with activity (recoverable), never 'paused' without activity (blocking).
			// The status always reflects the activity: pausing -> paused, otherwise -> opened.
			const requirePauseShift = this._hasToPause(openWorkLog.referenceId);

			this._changeStatus(requirePauseShift ? 'paused' : 'opened');

			const hasInternet = await isInternetReachable();

			if (!hasInternet) {
				this._saveOffLineWorkLogs([previousWorkLog, openWorkLog]);
				return openWorkLog.id;
			}

			await this._deliverWorkLogs([previousWorkLog, openWorkLog], {
				updateStatusAfterReOpen: !requirePauseShift,
			});

			return openWorkLog.id;
		} catch (error) {
			if (!CustomError.isInternalError(error)) {
				this._saveOffLineWorkLogs([previousWorkLog, openWorkLog]);
			}

			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'An error occurred while trying to open user workLog');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Finish a work log in the staff MS and record this event in the time tracking database.
	 * @param {Object} workLog
	 * @param {string} workLog.referenceId => Reference ID related to the work log
	 * @param {string|number} workLog.endDate => End date related to the work log. Accepts an ISO 8601 string in UTC format with milliseconds (e.g. "2026-03-05T10:00:00.000Z") or milliseconds since epoch (e.g. 1709636400000). Defaults to current date if omitted or invalid.
	 * @throws {Error} error
	 * @returns {Promise<string>} workLogId => ID related to the work log that has just been closed for the user
	 */

	async finishWorkLog(workLog = {}) {
		let finishWorkLog = {};

		try {
			Crashlytics.log('finishWorkLog:', workLog);

			if (!ShiftWorklogs.isValidWorkLog(workLog)) {
				throw new CustomError('must provide a valid activity to close a work log', INTERNAL_CODE);
			}

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			finishWorkLog = {...workLog};

			const currentWorkLog = this.getCurrentWorkLog();

			if (!ShiftWorklogs.isValidWorkLog(currentWorkLog)) {
				throw new CustomError('There is no active worklog to close', INTERNAL_CODE);
			}

			if (currentWorkLog?.referenceId !== finishWorkLog.referenceId) {
				throw new CustomError(
					'The worklog you are trying to close is different from the one that is currently open.',
					INTERNAL_CODE
				);
			}

			// The activity belongs to the shift it was opened in, not to whatever
			// shift is current when the offline save runs.
			finishWorkLog.shiftId = currentWorkLog?.shiftId;

			finishWorkLog.endDate = isValidDate(finishWorkLog.endDate)
				? parseToISOString(finishWorkLog.endDate)
				: new Date().toISOString();
			delete finishWorkLog.startDate;

			if (currentWorkLog?.startDate > finishWorkLog.endDate) {
				throw new CustomError(
					"The activity's end date is earlier than its start date.",
					INTERNAL_CODE
				);
			}

			if (this.isPaused) {
				this._changeStatus('opened');
			}

			const hasInternet = await isInternetReachable();

			if (!hasInternet) {
				this._saveOffLineWorkLogs([finishWorkLog]);
				this.deleteCurrentWorkLog();
				return finishWorkLog.id;
			}

			await this._deliverWorkLogs([finishWorkLog]);
			this.deleteCurrentWorkLog();

			return finishWorkLog.id;
		} catch (error) {
			if (!CustomError.isInternalError(error)) {
				this._saveOffLineWorkLogs([finishWorkLog]);
				this.deleteCurrentWorkLog();
			}
			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'An error occurred while trying to close user workLog');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Get the current work log data
	 * @returns {Object} currentWorkLog => The current work log
	 */

	getCurrentWorkLog() {
		const id = Storage.get(CURRENT_WORKLOG_ID);
		const data = Storage.get(CURRENT_WORKLOG_DATA);

		return {
			...(!!id && {id}),
			...(ShiftWorklogs.isValidWorkLog(data) && {...data}),
		};
	}

	/**
	 * Set the current work log data
	 * @param {Object} workLog => The work log data to set
	 */

	setCurrentWorkLog(workLog = {}) {
		const {suggestedTime = 0, id, startDate, shiftId} = workLog;
		const suggestedFinishDate = new Date(startDate).getTime() + suggestedTime * 60 * 1000;
		const currentWorkLog = {
			...workLog,
			shiftId: shiftId ?? this.id,
			suggestedFinishDate: new Date(suggestedFinishDate).toISOString(),
		};
		Storage.set(CURRENT_WORKLOG_ID, id, {expireWithVersion: true});
		Storage.set(CURRENT_WORKLOG_DATA, currentWorkLog, {expireWithVersion: true});
	}

	/**
	 * Delete the current work log data
	 */

	deleteCurrentWorkLog() {
		Storage.remove(CURRENT_WORKLOG_ID);
		Storage.remove(CURRENT_WORKLOG_DATA);
	}

	/**
	 * Send pending work logs to the staff MS
	 * Avoid calling it while an activity is in progress: a closing saved during the request shares
	 * the record of its opening, so it is lost when the request is accepted or the opening is set aside.
	 * @throws {Error} error
	 * @returns {Promise<null>} null
	 */

	async sendPendingWorkLogs() {
		try {
			Crashlytics.log('sendPendingWorkLogs:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			if (!this.hasPendingData) return null;

			await this._deliverWorkLogs();

			return null;
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'Error posting pending work logs');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Get the open shift for a user
	 * @param {Object} params
	 * @param {string} params.userId => ID related to the user
	 * @param {string} params.id => ID related to the shift
	 * @throws {Error} error
	 * @returns {Promise<Object>} shift => The open shift for the user
	 */

	async getUserOpenShift(params = {}) {
		try {
			Crashlytics.log('getUserOpenShift:', params);

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			const {userId, id, ...rest} = params;
			const {result: shifts} = await StaffService.getShiftsList({
				filters: {
					userId,
					status: 'opened',
					...(!!id && {id}),
					...rest,
				},
			});
			const [openShift] = shifts || [];

			return openShift || {};
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'Error getting open shift in staff service');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Get the work logs for a shift
	 * @param {string} shiftId => ID related to the shift
	 * @throws {Error} error
	 * @returns {Promise<Array>} workLogs => Array of work logs
	 */

	async getWorkLogs(shiftId) {
		try {
			Crashlytics.log('getWorkLogs:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			const userShiftId = shiftId || this.id;

			if (!userShiftId) throw new CustomError('Shift ID not found', INTERNAL_CODE);

			const workLogs = await ShiftWorklogs.getList(userShiftId);

			return Formatter.formatWorkLogsFromJanis(workLogs);
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(
				parsedError,
				'An error occurred while trying to get user workLogs from staff service'
			);
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Refresh the current work log from the staff MS: fetch the shift work logs,
	 * detect the one in progress, persist it and pause the shift when it applies.
	 * @throws {Error} error
	 * @returns {Promise<void>}
	 */

	async refreshWorkLogs() {
		const workLogs = await this.getWorkLogs(this.id);
		const [openWorkLogs = []] = Formatter.splitWorkLogsByStatus(workLogs);
		const [currentWorkLog = {}] = openWorkLogs;

		if (ShiftWorklogs.isValidWorkLog(currentWorkLog)) {
			this.setCurrentWorkLog(currentWorkLog);
		}

		if (ShiftWorklogs.isPausingWorkLog(currentWorkLog)) {
			this._changeStatus('paused');
		}
	}

	/**
	 * Re open current shift in the staff MS and extend storage shift closing date.
	 * @param {Object} params
	 * @param {boolean} params.updateStatusAfterReOpen => Whether to update the shift status to opened
	 * @throws {Error} error
	 * @returns {Promise<null>} null
	 */

	async reOpen({updateStatusAfterReOpen = true} = {}) {
		try {
			Crashlytics.log('reOpenShift:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			if (this.isExpired()) {
				this._changeStatus('closed');
				throw new CustomError('The deadline for ending the shift has been exceeded', INTERNAL_CODE);
			}

			await StaffService.openShift({warehouseId: this.data?.warehouseId});
			if (updateStatusAfterReOpen) this._changeStatus('opened');
			this._extendShiftClosingDate();

			return null;
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'An error occurred while trying to re open user shift');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Check if the shift maximum closing date has been exceeded
	 * @returns {boolean} true if the shift maximum closing date has been exceeded, false otherwise
	 */

	isExpired() {
		return new Date(this.data?.dateMaxToClose).getTime() < new Date().getTime();
	}

	/**
	 * Check if the shift closing date has been exceeded
	 * @returns {Promise<boolean>} true if the shift closing date has been exceeded, false otherwise
	 */

	async isClosed() {
		const currentShift = (await this.getUserOpenShift({id: this.id})) || {};
		return currentShift?.status !== 'opened';
	}

	/**
	 * Fetch the work log types from the staff MS and prepare them for register an activity.
	 * @throws {Error} error
	 * @returns {Promise<Array>} workLogTypes => Array of work log types
	 */

	async fetchWorklogTypes() {
		try {
			Crashlytics.log('fetchWorklogTypes:');

			if (!this.hasStaffAuthorization) {
				this._throwAuthorizationError();
			}

			const {result: workLogTypes = []} = await StaffService.getWorkLogTypes();

			return Formatter.formatWorkLogTypes(workLogTypes);
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(parsedError, 'Error fetching worklog types from staff service');
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Delete all registers related to the shift in the time tracking database:
	 * shift data, current work log, inactivity timer expiry and offline buffer.
	 * @throws {Error} error
	 * @returns {Promise<boolean>} true => if the registers were deleted successfully
	 */

	async deleteShiftRegisters() {
		try {
			Crashlytics.log('deleteShiftRegisters:');
			this._deleteShiftData();
			this.deleteCurrentWorkLog();
			ShiftInactivity.reset();
			return OfflineData.deleteAll();
		} catch (error) {
			const parsedError = errorParser(error);
			Crashlytics.recordError(
				parsedError,
				'An error occurred while trying to delete shift storage data'
			);
			return Promise.reject(parsedError);
		}
	}

	/**
	 * Reset the inactivity counter
	 */

	resetInactivityTimer() {
		if (!this.hasStaffAuthorization) return;

		ShiftInactivity.resetTimer();
	}

	/**
	 * Stop the inactivity counter
	 */

	stopInactivityTimer() {
		if (!this.hasStaffAuthorization) return;

		ShiftInactivity.stopTimer();
	}

	/**
	 * @private
	 * Attempt callback(); if it fails with a closed shift error, reopen and retry once.
	 * @param {() => Promise<any>} callback => The callback to execute
	 * @param {Object} reopenOptions => The options to pass to the reOpen method
	 * @returns {Promise<any>} The result of the callback
	 */

	async _withReopenRetry(callback, reopenOptions = {}) {
		try {
			return await callback();
		} catch (error) {
			if (!isShiftClosedError(error)) throw error;
			await this.reOpen(reopenOptions);
			return callback();
		}
	}

	/**
	 * @private
	 * Send the work logs to the staff MS
	 * @param {Array} workLogs => Array of work logs
	 * @returns {Promise<boolean>} true if there was something to send, false otherwise
	 */

	async _sendWorkLogs(workLogs = []) {
		const formattedWorkLogs = ShiftWorklogs.formatForJanis(workLogs);

		if (isEmptyArray(formattedWorkLogs)) return false;

		await ShiftWorklogs.batch(formattedWorkLogs);

		return true;
	}

	/**
	 * @private
	 * Send the pending work logs followed by the new ones, and empty the buffer once they are accepted.
	 * A work log rejected for the first time is marked and stays pending. If it is rejected again it is
	 * set aside, and the rest is sent once more in the same action.
	 * @param {Array} newWorkLogs => Work logs that are not in the buffer yet
	 * @param {Object} reopenOptions => The options to pass to the reOpen method
	 * @throws {Object} error => The raw request error
	 * @returns {Promise<void>}
	 */

	async _deliverWorkLogs(newWorkLogs = [], reopenOptions = {}) {
		const shiftId = this.id;
		let sentWorkLogs = [];

		// The buffer is read on every attempt, so a retry never sends a stale list.
		const send = () =>
			this._withReopenRetry(async () => {
				const {hasPendingData} = this;
				const pendingWorkLogs = hasPendingData ? this._getOffLineWorkLogs() : [];

				// Same filter as formatForJanis: the index reported by staff refers to this list.
				sentWorkLogs = [...pendingWorkLogs, ...newWorkLogs].filter(
					(workLog) => !!workLog?.referenceId
				);
				const wasSent = await this._sendWorkLogs(sentWorkLogs);

				if (hasPendingData && wasSent) OfflineData.deleteAll();
			}, reopenOptions);

		const getRejectedWorkLog = (error) => sentWorkLogs[getRejectedIndex(error)];

		try {
			await send();
		} catch (error) {
			const rejectedWorkLog = getRejectedWorkLog(error);

			if (!rejectedWorkLog?.rejectedOnce) {
				this._markRejectedWorkLog(rejectedWorkLog, newWorkLogs);
				throw error;
			}

			// The shift was deleted while sending: there is nothing left to deliver.
			if (this.id !== shiftId) throw error;

			const isStillPending = !isEmptyArray(OfflineData.get(rejectedWorkLog.storageId));

			// Another delivery may have already set it aside: it is reported only once.
			if (isStillPending) this._setAsideWorkLog(rejectedWorkLog, error);

			try {
				await send();
			} catch (retryError) {
				this._markRejectedWorkLog(getRejectedWorkLog(retryError), newWorkLogs);
				throw retryError;
			}
		}
	}

	/**
	 * @private
	 * Report a pending work log rejected twice in a row and remove it from the buffer
	 * @param {Object} workLog => The pending work log to set aside
	 * @param {Object} error => The raw request error of the last rejection
	 */

	_setAsideWorkLog(workLog, error) {
		const {storageId, activityId, referenceId, startDate, endDate, shiftId} = workLog;

		Crashlytics.recordError(
			errorParser(error),
			'Work log set aside after being rejected twice in a row by staff service',
			{
				activityId: activityId ?? storageId,
				referenceId,
				// Crashlytics keeps the attributes between reports: an empty value avoids showing a previous one.
				// The buffer does not store these fields, so they would be those of the last logged activity.
				id: '',
				type: '',
				name: '',
				text: '',
				description: '',
				suggestedTime: '',
				suggestedFinishDate: '',
				isInternal: '',
				startDate: startDate ?? '',
				endDate: endDate ?? '',
				shiftId: shiftId ?? '',
				staffMessage: error.result.message,
			}
		);

		OfflineData.delete(storageId);
	}

	/**
	 * @private
	 * Remember in the buffer that a work log was rejected by the staff MS
	 * @param {Object} rejectedWorkLog => The rejected work log, undefined when staff did not indicate one
	 * @param {Array} newWorkLogs => Work logs of the failed delivery that are not in the buffer yet
	 */

	_markRejectedWorkLog(rejectedWorkLog, newWorkLogs) {
		if (!rejectedWorkLog) return;

		// All of them are saved, not only the rejected one, to keep the buffer in order.
		this._saveOffLineWorkLogs(newWorkLogs);

		const rejectedId = rejectedWorkLog.storageId ?? rejectedWorkLog.id;

		// The buffer may have been emptied while sending: saving the mark would create an
		// incomplete record. Without an id, OfflineData.get returns the whole buffer.
		if (!rejectedId || isEmptyArray(OfflineData.get(rejectedId))) return;

		OfflineData.save(rejectedId, {rejectedOnce: true});
	}

	/**
	 * @private
	 * Save the offline work logs to the storage
	 * @param {Array} workLogs => Array of work logs
	 */

	_saveOffLineWorkLogs(workLogs) {
		workLogs = isArray(workLogs) ? workLogs : [workLogs];

		/* istanbul ignore next */
		workLogs.forEach((workLog) => {
			const {id, referenceId, startDate, endDate, shiftId} = workLog || {};

			if (!id || !referenceId) return;

			OfflineData.save(id, {
				referenceId,
				shiftId: shiftId ?? this.id,
				...(!!startDate && {startDate}),
				...(!!endDate && {endDate}),
			});
		});
	}

	/**
	 * @private
	 * Get the offline work logs from the storage
	 * @returns {Array} workLogs => Array of work logs
	 */

	_getOffLineWorkLogs() {
		const offlineWorkLogs = OfflineData.get();
		const validWorkLogs = ShiftWorklogs.filterShiftWorkLogs({
			workLogs: offlineWorkLogs,
			shiftId: this.id,
			shiftStartDate: this.data?.startDate,
		});

		// Length differs <=> there are records from another shift or dated before this
		// one started (orphans): compact the buffer keeping only the current shift's
		// valid records to avoid stalling the drain.
		if (offlineWorkLogs.length !== validWorkLogs.length) {
			OfflineData.replaceAll(validWorkLogs);
		}

		return validWorkLogs;
	}

	/**
	 * @private
	 * Check if the work log should be paused
	 * @param {string} workLogReferenceId => Reference ID related to the work log
	 * @returns {boolean} true if the work log should be paused, false otherwise
	 */

	_hasToPause(workLogReferenceId) {
		return workLogReferenceId && !EXCLUDED_WORKLOG_TYPES.includes(workLogReferenceId);
	}

	/**
	 * @private
	 * Change the shift status
	 * @param {string} status => The status to set
	 */

	_changeStatus(status) {
		const allowedStatuses = ['opened', 'paused', 'closed'];

		/* istanbul ignore next */
		if (!allowedStatuses.includes(status)) {
			throw new CustomError(
				`Invalid shift status: ${status}. Allowed statuses are: ${allowedStatuses.join(', ')}`,
				INTERNAL_CODE
			);
		}

		this.status = status;
	}

	/**
	 * @private
	 * Delete the shift data from the storage
	 */

	_deleteShiftData() {
		Storage.remove(SHIFT_ID);
		Storage.remove(SHIFT_STATUS);
		Storage.remove(SHIFT_DATA);
	}

	/**
	 * @private
	 * Extend the shift closing date.
	 * @throws {Error} error
	 * @returns {Promise<null>} null
	 */

	_extendShiftClosingDate() {
		const shiftData = this.data; // reopeningExtensionTime is in minutes
		const {dateToClose, reopeningExtensionTime} = shiftData;
		let extensionTime = DEFAULT_REOPENING_EXTENSION_TIME;

		if (reopeningExtensionTime && isNumber(reopeningExtensionTime)) {
			extensionTime = reopeningExtensionTime * 60 * 1000; // Convert minutes to milliseconds
		}

		const updatedClosingDate = new Date(dateToClose).getTime() + extensionTime; // Add the extension time to the closing date

		this.data = {
			...shiftData,
			dateToClose: new Date(updatedClosingDate).toISOString(),
		};
	}

	/**
	 * @private
	 * Throw an error if the user does not have staff authorization
	 * @throws {Error} error
	 */

	_throwAuthorizationError() {
		throw new CustomError('Staff MS authorization is required', INTERNAL_CODE);
	}
}

export default new Shift();
