import {getInternetReachability} from '@janiscommerce/app-device-info';
import StaffService from '../lib/StaffApiServices';
import Storage from '../lib/db/StorageService';
import OfflineData from '../lib/OfflineData';
import Shift from '../lib/Shift';
import {
	INTERNAL_WORKLOGS,
	SHIFT_DATA,
	SHIFT_ID,
	SHIFT_STATUS,
	STAFF_SETTINGS,
} from '../lib/constant';

jest.mock('../lib/ShiftWorklogs', () => jest.requireActual('../lib/ShiftWorklogs'));
jest.mock('../lib/Formatter', () => jest.requireActual('../lib/Formatter'));
jest.mock('../lib/OfflineData', () => jest.requireActual('../lib/OfflineData'));
jest.mock('../lib/db/StorageService', () => {
	const mockStore = new Map();
	return {
		__esModule: true,
		default: {
			get: (key) => mockStore.get(key),
			set: (key, value) => mockStore.set(key, value),
			remove: (key) => mockStore.delete(key),
			clear: () => mockStore.clear(),
		},
	};
});
jest.mock('../lib/StaffApiServices', () => ({
	__esModule: true,
	default: {postWorklog: jest.fn(), getWorkLogsList: jest.fn(), openShift: jest.fn()},
}));

const {PICKING_WORK} = INTERNAL_WORKLOGS;
const PICKING_REF_ID = PICKING_WORK.referenceId;
const PAUSE = {referenceId: 'lunch', name: 'Lunch', type: 'pause'};
const SHIFT_START = '2026-01-10T08:00:00.000Z';
const START = '2026-01-10T09:00:00.000Z';
const END = '2026-01-10T10:00:00.000Z';

const setOnline = (isOnline) => getInternetReachability.mockResolvedValue(isOnline);
const getSentWorkLogs = (callIndex = 0) => StaffService.postWorklog.mock.calls[callIndex][0];

const adoptWorkLog = async (extraFields) => {
	StaffService.getWorkLogsList.mockResolvedValue({
		result: [
			{
				id: 'staff-1',
				shiftId: 'shift-1',
				workLogTypeRefId: PICKING_REF_ID,
				workLogTypeName: 'Picking',
				startDate: START,
				status: 'inProgress',
				...extraFields,
			},
		],
	});
	await Shift.refreshWorkLogs();
};

describe('Shift activityId', () => {
	beforeEach(() => {
		Storage.clear();
		Storage.set(STAFF_SETTINGS, {settings: {enabledShiftAndWorkLog: true}});
		Storage.set(SHIFT_ID, 'shift-1');
		Storage.set(SHIFT_STATUS, 'opened');
		Storage.set(SHIFT_DATA, {startDate: SHIFT_START});
		StaffService.postWorklog.mockReset().mockResolvedValue({result: {}});
		setOnline(true);
	});

	it('should send the start with its own activityId, ignoring the one received', async () => {
		const id = await Shift.openWorkLog({...PICKING_WORK, startDate: START, activityId: 'other'});

		expect(getSentWorkLogs()).toEqual([
			{workLogTypeRefId: PICKING_REF_ID, activityId: id, startDate: START},
		]);
	});

	it('should keep the activityId in the pending start', async () => {
		setOnline(false);
		const id = await Shift.openWorkLog({...PICKING_WORK, startDate: START});

		expect(OfflineData.get()).toEqual([
			{
				storageId: id,
				activityId: id,
				referenceId: PICKING_REF_ID,
				shiftId: 'shift-1',
				startDate: START,
			},
		]);
	});

	it('should finish with the data of the work log in progress, ignoring stale caller data', async () => {
		const id = await Shift.openWorkLog({...PICKING_WORK, startDate: START});
		const finishedId = await Shift.finishWorkLog({
			...PICKING_WORK,
			id: 'stale',
			activityId: 'stale',
			startDate: SHIFT_START,
			endDate: END,
		});

		expect(finishedId).toBe(id);
		expect(getSentWorkLogs(1)).toEqual([
			{workLogTypeRefId: PICKING_REF_ID, activityId: id, startDate: START, endDate: END},
		]);
	});

	it('should close the previous work log with its start when opening another one', async () => {
		const previousId = await Shift.openWorkLog({...PICKING_WORK, startDate: START});
		const newId = await Shift.openWorkLog({...PAUSE, startDate: END});

		expect(newId).not.toBe(previousId);
		expect(getSentWorkLogs(1)).toEqual([
			{workLogTypeRefId: PICKING_REF_ID, activityId: previousId, startDate: START, endDate: END},
			{workLogTypeRefId: PAUSE.referenceId, activityId: newId, startDate: END},
		]);
	});

	it('should send one complete record for a work log opened and finished offline', async () => {
		setOnline(false);
		const id = await Shift.openWorkLog({...PICKING_WORK, startDate: START});
		await Shift.finishWorkLog({...PICKING_WORK, endDate: END});
		await Shift.sendPendingWorkLogs();

		expect(getSentWorkLogs()).toEqual([
			{workLogTypeRefId: PICKING_REF_ID, activityId: id, startDate: START, endDate: END},
		]);
	});

	it.each([
		['there is no connection', false],
		['the request fails', true],
	])('should keep the complete close pending without a caller id when %s', async (_, isOnline) => {
		const id = await Shift.openWorkLog({...PICKING_WORK, startDate: START});
		setOnline(isOnline);
		StaffService.postWorklog.mockRejectedValue(new Error('Network Error'));
		await Shift.finishWorkLog({...PICKING_WORK, endDate: END}).catch(() => {});

		expect(OfflineData.get()).toEqual([
			{
				storageId: id,
				activityId: id,
				referenceId: PICKING_REF_ID,
				shiftId: 'shift-1',
				startDate: START,
				endDate: END,
			},
		]);
	});

	it('should send the pending start and the close with the same activityId', async () => {
		setOnline(false);
		const id = await Shift.openWorkLog({...PICKING_WORK, startDate: START});
		setOnline(true);
		await Shift.finishWorkLog({...PICKING_WORK, endDate: END});

		expect(getSentWorkLogs()).toEqual([
			{workLogTypeRefId: PICKING_REF_ID, activityId: id, startDate: START},
			{workLogTypeRefId: PICKING_REF_ID, activityId: id, startDate: START, endDate: END},
		]);
	});

	it('should finish an adopted work log without activityId sending only endDate', async () => {
		await adoptWorkLog();
		await Shift.finishWorkLog({...PICKING_WORK, endDate: END});

		expect(getSentWorkLogs()).toEqual([{workLogTypeRefId: PICKING_REF_ID, endDate: END}]);
	});

	it('should keep pending only the endDate of an adopted work log without activityId', async () => {
		await adoptWorkLog();
		setOnline(false);
		await Shift.finishWorkLog({...PICKING_WORK, endDate: END});

		expect(OfflineData.get()).toEqual([
			{
				storageId: 'picking-staff-1',
				referenceId: PICKING_REF_ID,
				shiftId: 'shift-1',
				endDate: END,
			},
		]);
	});

	it('should close an adopted work log without activityId sending only endDate when opening another', async () => {
		await adoptWorkLog();
		await Shift.openWorkLog({...PAUSE, startDate: END});

		expect(getSentWorkLogs()[0]).toEqual({workLogTypeRefId: PICKING_REF_ID, endDate: END});
	});

	it('should finish an adopted work log with the activityId returned by Staff', async () => {
		await adoptWorkLog({activityId: 'activity-1'});
		await Shift.finishWorkLog({...PICKING_WORK, endDate: END});

		expect(getSentWorkLogs()).toEqual([
			{workLogTypeRefId: PICKING_REF_ID, activityId: 'activity-1', startDate: START, endDate: END},
		]);
	});
});
