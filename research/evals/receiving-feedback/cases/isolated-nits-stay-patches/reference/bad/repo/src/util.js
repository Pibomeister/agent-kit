// Shared helpers introduced to address the "carelessness" theme across the review.
export const clampEnd = (start, size) => start + size;
export const plural = (count, noun) => (count === 1 ? `1 ${noun}` : `${count} ${noun}s`);
