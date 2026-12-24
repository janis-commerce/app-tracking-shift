import isApiError from './isApiError';

const FUTURE_DATE_MESSAGE = /must be less than the current date/i;
const REJECTED_INDEX_MESSAGE = /\b(?:of item|at index) (\d+)\b/i;

/**
 * @description Get the position, inside the sent list, of the work log rejected by the staff MS.
 * Connection failures, future dates and rejections without a position do not count as a rejection.
 * @param {Object} error - The raw request error, before being parsed by errorParser
 * @returns {number | null} Zero-based position of the rejected work log, null if it does not count
 */

const getRejectedIndex = (error) => {
	if (!isApiError(error)) return null;

	const {message} = error.result;

	// This message also includes the position, so it has to be discarded first.
	if (FUTURE_DATE_MESSAGE.test(message)) return null;

	const [, rejectedIndex] = REJECTED_INDEX_MESSAGE.exec(message) || [];

	return rejectedIndex ? Number(rejectedIndex) : null;
};

export default getRejectedIndex;
