export const MAX_HOUR = 23;
export const MAX_MINUTE = 59;

export function inRange(hours, minutes) {
  return hours <= MAX_HOUR && minutes <= MAX_MINUTE;
}
