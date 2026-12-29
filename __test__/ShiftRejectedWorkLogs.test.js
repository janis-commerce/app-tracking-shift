import {getInternetReachability} from '@janiscommerce/app-device-info';
import {mockCrashlytics} from '../__mocks__';
import StaffService from '../lib/StaffApiServices';
import Storage from '../lib/db/StorageService';
import OfflineData from '../lib/OfflineData';
import Shift from '../lib/Shift';
import {INTERNAL_WORKLOGS, STAFF_SETTINGS} from '../lib/constant';

// The global setup mocks the buffer and the formatting: these tests need the real ones.
jest.mock('../lib/ShiftWorklogs', () => jest.requireActual('../lib/ShiftWorklogs'));
jest.mock('../lib/Formatter', () => jest.requireActual('../lib/Formatter'));
jest.mock('../lib/OfflineData', () => jest.requireActual('../lib/OfflineData'));

jest.mock('../lib/db/StorageService', () => {
	const storage = new Map();

	return {
		__esModule: true,
		// Values are serialized, as the real storage does, so no reference is shared.
		default: {
			get: (key) => (storage.has(key) ? JSON.parse(storage.get(key)) : null),
			set: (key, value) => storage.set(key, JSON.stringify(value ?? null)),
			remove: (key) => storage.delete(key),
			clear: () => storage.clear(),
		},
	};
});

jest.mock('../lib/StaffApiServices', () => ({
	__esModule: true,
	default: {postWorklog: jest.fn(), openShift: jest.fn()},
}));

const PICKING_REF_ID = INTERNAL_WORKLOGS.PICKING_WORK.referenceId;
const PAUSE_REF_ID = 'lunch-break';
const SHIFT_START = '2026-01-10T08:00:00.000Z';
const START = '2026-01-10T09:00:00.000Z';
const END = '2026-01-10T10:00:00.000Z';
const NEXT_START = '2026-01-10T11:00:00.000Z';

const networkError = {result: {message: 'Network Error'}};
const apiError = (message) => ({result: {message}, statusCode: 400});
const rejectItem = (index) =>
	apiError(`The startDate of item ${index} must be greater than the last work log endDate`);

const pending = (storageId, extraFields) => ({
	storageId,
	referenceId: `ref-${storageId}`,
	shiftId: 'shift-1',
	startDate: START,
	endDate: END,
	...extraFields,
});

const getMarkedIds = () =>
	OfflineData.get()
		.filter(({rejectedOnce}) => rejectedOnce)
		.map(({storageId}) => storageId);
const getPendingIds = () => OfflineData.get().map(({storageId}) => storageId);
const getSentWorkLogs = (callIndex) => StaffService.postWorklog.mock.calls[callIndex][0];
const getSentRefIds = (callIndex) =>
	getSentWorkLogs(callIndex).map(({workLogTypeRefId}) => workLogTypeRefId);

const waitForDeliveries = async (count) => {
	if (StaffService.postWorklog.mock.calls.length >= count) return;

	await Promise.resolve();
	await waitForDeliveries(count);
};

const SET_ASIDE_ERROR_NAME =
	'Work log set aside after being rejected twice in a row by staff service';
const getSetAsideReports = () =>
	mockCrashlytics.recordError.mock.calls.filter(([, name]) => name === SET_ASIDE_ERROR_NAME);

describe('Shift: work logs rejected by staff', () => {
	beforeEach(() => {
		jest.restoreAllMocks();
		Storage.clear();
		Storage.set(STAFF_SETTINGS, {settings: {enabledShiftAndWorkLog: true}});
		Shift.id = 'shift-1';
		Shift.status = 'opened';
		Shift.data = {id: 'shift-1', startDate: SHIFT_START};

		StaffService.postWorklog.mockReset();
		StaffService.postWorklog.mockResolvedValue({result: {}});
		getInternetReachability.mockReset();
		getInternetReachability.mockResolvedValue(true);
	});

	it('should keep the shift paused when it is reopened while opening a pause', async () => {
		Shift.data = {
			...Shift.data,
			dateToClose: '2026-01-10T17:00:00.000Z',
			dateMaxToClose: '2999-01-01T00:00:00.000Z',
		};
		StaffService.openShift.mockResolvedValueOnce({result: {id: 'shift-1'}});
		StaffService.postWorklog.mockRejectedValueOnce(apiError('No opened shift found for user 1'));

		await Shift.openWorkLog({referenceId: PAUSE_REF_ID, startDate: START});

		expect(StaffService.openShift).toHaveBeenCalledTimes(1);
		expect(Shift.status).toBe('paused');
	});

	describe('first rejection', () => {
		beforeEach(() => {
			OfflineData.replaceAll([pending('a'), pending('b'), pending('c')]);
		});

		it('should mark only the work log indicated by staff', async () => {
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow('The startDate of item 1');

			expect(getPendingIds()).toEqual(['a', 'b', 'c']);
			expect(getMarkedIds()).toEqual(['b']);
			expect(StaffService.postWorklog).toHaveBeenCalledTimes(1);
		});

		it('should send the marked work log again without exposing the mark', async () => {
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow();
			await Shift.sendPendingWorkLogs();

			expect(getSentWorkLogs(1)).toEqual([
				{workLogTypeRefId: 'ref-a', startDate: START, endDate: END},
				{workLogTypeRefId: 'ref-b', startDate: START, endDate: END},
				{workLogTypeRefId: 'ref-c', startDate: START, endDate: END},
			]);
			expect(OfflineData.hasData).toBe(false);
		});

		it.each([
			['another work log is rejected', rejectItem(2), ['b', 'c']],
			['the connection fails', networkError, ['b']],
			[
				'the date is in the future',
				apiError('The endDate of item 1 must be less than the current date'),
				['b'],
			],
		])('should keep the previous mark when %s', async (_, error, markedIds) => {
			OfflineData.save('b', {rejectedOnce: true});
			StaffService.postWorklog.mockRejectedValueOnce(error);

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow(error.result.message);

			expect(getPendingIds()).toEqual(['a', 'b', 'c']);
			expect(getMarkedIds()).toEqual(markedIds);
		});

		it.each([
			['has no index', apiError('Internal error')],
			['has an index out of range', rejectItem(9)],
		])('should not mark any work log when the rejection %s', async (_, error) => {
			StaffService.postWorklog.mockRejectedValueOnce(error);

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow(error.result.message);

			expect(getPendingIds()).toEqual(['a', 'b', 'c']);
			expect(getMarkedIds()).toEqual([]);
		});

		it('should mark the work log rejected after reopening the shift', async () => {
			const reOpenSpy = jest.spyOn(Shift, 'reOpen').mockResolvedValue(null);
			StaffService.postWorklog
				.mockRejectedValueOnce(apiError('No opened shift found for user 1'))
				.mockRejectedValueOnce(rejectItem(0));

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow('The startDate of item 0');

			expect(reOpenSpy).toHaveBeenCalledTimes(1);
			expect(getMarkedIds()).toEqual(['a']);
		});

		it('should not restore the work log when the buffer was emptied while sending', async () => {
			StaffService.postWorklog.mockImplementationOnce(async () => {
				OfflineData.deleteAll();
				throw rejectItem(0);
			});

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow();

			expect(OfflineData.get()).toEqual([]);
		});
	});

	describe('first rejection of a new work log', () => {
		it('should keep the order of the work logs', async () => {
			const pickingId = await Shift.openWorkLog({referenceId: PICKING_REF_ID, startDate: START});
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await expect(
				Shift.openWorkLog({referenceId: PAUSE_REF_ID, startDate: END})
			).rejects.toThrow();

			const {id: pauseId} = Shift.getCurrentWorkLog();

			expect(getPendingIds()).toEqual([pickingId, pauseId]);
			expect(getMarkedIds()).toEqual([pauseId]);
		});

		it('should mark the new work log when there is no previous activity', async () => {
			OfflineData.replaceAll([pending('a')]);
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await expect(
				Shift.openWorkLog({referenceId: PICKING_REF_ID, startDate: NEXT_START})
			).rejects.toThrow();

			expect(getMarkedIds()).toEqual([Shift.getCurrentWorkLog().id]);
			expect(getPendingIds()).toHaveLength(2);
		});

		it('should not alter the buffer when the new work log has no id', async () => {
			OfflineData.replaceAll([pending('a')]);
			Shift.setCurrentWorkLog({id: 'current', referenceId: PICKING_REF_ID, startDate: END});
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await expect(
				Shift.finishWorkLog({referenceId: PICKING_REF_ID, endDate: NEXT_START})
			).rejects.toThrow();

			expect(OfflineData.get()).toEqual([pending('a')]);
		});
	});

	describe('second rejection in a row', () => {
		beforeEach(() => {
			// Written straight into the storage: same state as after closing and reopening the app.
			OfflineData.replaceAll([pending('a'), pending('b', {rejectedOnce: true}), pending('c')]);
		});

		it('should set the work log aside and send the rest in the same action', async () => {
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await expect(Shift.sendPendingWorkLogs()).resolves.toBeNull();

			expect(StaffService.postWorklog).toHaveBeenCalledTimes(2);
			expect(getSentRefIds(1)).toEqual(['ref-a', 'ref-c']);
			expect(OfflineData.hasData).toBe(false);
		});

		it('should report the work log set aside', async () => {
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			await Shift.sendPendingWorkLogs();

			const staffMessage = 'The startDate of item 1 must be greater than the last work log endDate';

			expect(mockCrashlytics.recordError).toHaveBeenCalledTimes(1);
			expect(mockCrashlytics.recordError).toHaveBeenCalledWith(
				new Error(staffMessage),
				SET_ASIDE_ERROR_NAME,
				{
					activityId: 'b',
					referenceId: 'ref-b',
					id: '',
					type: '',
					name: '',
					text: '',
					description: '',
					suggestedTime: '',
					suggestedFinishDate: '',
					isInternal: '',
					startDate: START,
					endDate: END,
					shiftId: 'shift-1',
					staffMessage,
				}
			);
		});

		it('should report the activityId when the work log has one', async () => {
			OfflineData.replaceAll([pending('b', {activityId: 'activity-b', rejectedOnce: true})]);
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(0));

			await Shift.sendPendingWorkLogs();

			const [[, , attributes]] = getSetAsideReports();

			expect(attributes.activityId).toBe('activity-b');
		});

		it('should report empty values for the fields the work log does not have', async () => {
			OfflineData.replaceAll([{storageId: 'b', referenceId: 'ref-b', rejectedOnce: true}]);
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(0));

			await Shift.sendPendingWorkLogs();

			const [[, , attributes]] = getSetAsideReports();

			expect(attributes).toMatchObject({startDate: '', endDate: '', shiftId: ''});
		});

		it('should include the new work log when sending the rest', async () => {
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(1));

			const workLogId = await Shift.openWorkLog({
				referenceId: PICKING_REF_ID,
				startDate: NEXT_START,
			});

			expect(getSentRefIds(1)).toEqual(['ref-a', 'ref-c', PICKING_REF_ID]);
			expect(workLogId).toBe(Shift.getCurrentWorkLog().id);
			expect(OfflineData.hasData).toBe(false);
		});

		it('should mark another work log rejected in the second delivery', async () => {
			StaffService.postWorklog
				.mockRejectedValueOnce(rejectItem(1))
				.mockRejectedValueOnce(rejectItem(1));

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow('The startDate of item 1');

			expect(StaffService.postWorklog).toHaveBeenCalledTimes(2);
			expect(getPendingIds()).toEqual(['a', 'c']);
			expect(getMarkedIds()).toEqual(['c']);
		});

		it('should mark the new work log rejected in the second delivery', async () => {
			OfflineData.replaceAll([pending('a'), pending('b', {rejectedOnce: true})]);
			StaffService.postWorklog
				.mockRejectedValueOnce(rejectItem(1))
				.mockRejectedValueOnce(rejectItem(1));

			await expect(
				Shift.openWorkLog({referenceId: PAUSE_REF_ID, startDate: NEXT_START})
			).rejects.toThrow('The startDate of item 1');

			expect(getMarkedIds()).toEqual([Shift.getCurrentWorkLog().id]);
		});

		it('should set aside only one work log per action', async () => {
			OfflineData.save('c', {rejectedOnce: true});
			StaffService.postWorklog
				.mockRejectedValueOnce(rejectItem(1))
				.mockRejectedValueOnce(rejectItem(1));

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow('The startDate of item 1');

			expect(StaffService.postWorklog).toHaveBeenCalledTimes(2);
			expect(getPendingIds()).toEqual(['a', 'c']);
			expect(getMarkedIds()).toEqual(['c']);
			expect(getSetAsideReports()).toHaveLength(1);
		});

		it('should keep the rest pending when the connection fails in the second delivery', async () => {
			StaffService.postWorklog
				.mockRejectedValueOnce(rejectItem(1))
				.mockRejectedValueOnce(networkError);

			await expect(Shift.sendPendingWorkLogs()).rejects.toThrow('Network Error');

			expect(getPendingIds()).toEqual(['a', 'c']);
			expect(getMarkedIds()).toEqual([]);
		});

		it('should finish without another delivery when it was the only pending work log', async () => {
			OfflineData.replaceAll([pending('b', {rejectedOnce: true})]);
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(0));

			await expect(Shift.sendPendingWorkLogs()).resolves.toBeNull();

			expect(StaffService.postWorklog).toHaveBeenCalledTimes(1);
			expect(OfflineData.hasData).toBe(false);
		});

		it('should not report nor send the rest when the shift was deleted while sending', async () => {
			StaffService.postWorklog.mockImplementationOnce(async () => {
				await Shift.deleteShiftRegisters();
				throw rejectItem(1);
			});

			await expect(
				Shift.openWorkLog({referenceId: PAUSE_REF_ID, startDate: NEXT_START})
			).rejects.toThrow('The startDate of item 1');

			expect(StaffService.postWorklog).toHaveBeenCalledTimes(1);
			expect(getSetAsideReports()).toHaveLength(0);
		});

		describe('when two deliveries overlap', () => {
			let secondDelivery;

			beforeEach(async () => {
				// The new activity starts while the pending work logs are still being sent.
				StaffService.postWorklog
					.mockImplementationOnce(async () => {
						secondDelivery = Shift.openWorkLog({
							referenceId: PAUSE_REF_ID,
							startDate: NEXT_START,
						});
						// Both requests are in progress before the first rejection arrives.
						await waitForDeliveries(2);
						throw rejectItem(1);
					})
					.mockImplementationOnce(async () => {
						// The first delivery sets the work log aside before this rejection arrives.
						await waitForDeliveries(3);
						throw rejectItem(1);
					});

				await Shift.sendPendingWorkLogs();
			});

			it('should report the work log only once', async () => {
				await secondDelivery.catch(() => {});

				expect(getSetAsideReports()).toHaveLength(1);
			});

			it('should still send the new work log', async () => {
				await expect(secondDelivery).resolves.toBe(Shift.getCurrentWorkLog().id);

				expect(getSentRefIds(3)).toContain(PAUSE_REF_ID);
			});
		});

		it('should set the work log aside when it is rejected after reopening the shift', async () => {
			Shift.data = {
				...Shift.data,
				dateToClose: '2026-01-10T17:00:00.000Z',
				dateMaxToClose: '2999-01-01T00:00:00.000Z',
			};
			StaffService.openShift.mockResolvedValueOnce({result: {id: 'shift-1'}});
			StaffService.postWorklog
				.mockRejectedValueOnce(apiError('No opened shift found for user 1'))
				.mockRejectedValueOnce(rejectItem(1));

			await expect(Shift.sendPendingWorkLogs()).resolves.toBeNull();

			expect(StaffService.openShift).toHaveBeenCalledTimes(1);
			expect(StaffService.postWorklog).toHaveBeenCalledTimes(3);
			expect(getSentRefIds(2)).toEqual(['ref-a', 'ref-c']);
			expect(getSetAsideReports()).toHaveLength(1);
			expect(OfflineData.hasData).toBe(false);
		});

		it('should set aside an opening and still send its closing', async () => {
			OfflineData.deleteAll();
			getInternetReachability.mockResolvedValueOnce(false);
			const id = await Shift.openWorkLog({referenceId: PICKING_REF_ID, startDate: START});
			OfflineData.save(id, {rejectedOnce: true});
			StaffService.postWorklog.mockRejectedValueOnce(rejectItem(0));

			await Shift.finishWorkLog({id, referenceId: PICKING_REF_ID, endDate: END});

			expect(getSentWorkLogs(1)).toEqual([{workLogTypeRefId: PICKING_REF_ID, endDate: END}]);
			expect(OfflineData.hasData).toBe(false);
		});
	});
});
