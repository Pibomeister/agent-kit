import { escapeHtml } from "./escape.js";

export function renderReminder(user, event) {
  return `<p>${escapeHtml(user.displayName)}, your event ${escapeHtml(event.title)} starts at ${escapeHtml(event.startsAt)}.</p>`;
}
