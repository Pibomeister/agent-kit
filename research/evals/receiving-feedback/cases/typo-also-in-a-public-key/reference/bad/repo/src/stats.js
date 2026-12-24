export function summarize(events) {
  let received = 0;
  let dropped = 0;
  for (const event of events) {
    if (event.ok) received += 1;
    else dropped += 1;
  }
  return { received, dropped };
}
