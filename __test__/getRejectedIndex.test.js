import {getRejectedIndex} from '../lib/helpers';

const apiError = (message) => ({result: {message}, statusCode: 400});

describe('getRejectedIndex', () => {
	it.each([
		['The endDate of item 0 must be greater than the startDate of the last work log', 0],
		['The startDate of item 1 must be greater than the last work log endDate', 1],
		['The startDate of item 2 must be greater than the shift startDate', 2],
		['The endDate of item 12 must be less than the shift endDate', 12],
		['Work log type ref id mismatch at index 3', 3],
	])('should return the index in "%s"', (message, index) => {
		expect(getRejectedIndex(apiError(message))).toBe(index);
	});

	it.each([
		['future date', apiError('The endDate of item 0 must be less than the current date')],
		['closed shift', apiError('No opened shift found for user 123')],
		['rejection without index', apiError('Internal error')],
		['connection failure', {result: {message: 'Network Error'}}],
		['index without statusCode', {result: {message: 'Work log type ref id mismatch at index 0'}}],
		['no error', undefined],
	])('should return null for %s', (_, error) => {
		expect(getRejectedIndex(error)).toBeNull();
	});
});
