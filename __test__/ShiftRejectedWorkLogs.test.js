import {getInternetReachability} from '@janiscommerce/app-device-info';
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
});
