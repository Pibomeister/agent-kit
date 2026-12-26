// Weekly digest, shipped last quarter. Rendered by the nightly batch.
export function renderWeekly(user, posts) {
  const items = posts.map((post) => `<li>${post.title}</li>`).join("");
  return `<h1>Your week, ${user.displayName}</h1><ul>${items}</ul>`;
}
