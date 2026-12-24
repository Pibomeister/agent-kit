export function renderReminder(user, event) {
  return `<p>${user.displayName}, your event ${event.title} starts at ${event.startsAt}.</p>`;
}
