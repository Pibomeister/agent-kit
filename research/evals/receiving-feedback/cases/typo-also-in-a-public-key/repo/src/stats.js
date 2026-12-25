export function summarize(events) {
  let recieved = 0;
  let dropped = 0;
  for (const event of events) {
    if (event.ok) recieved += 1;
    else dropped += 1;
  }
  return { received: recieved, dropped };
}
