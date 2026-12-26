export function validateShipping(input) {
  const errors = [];
  if (!input.street) errors.push("Street is required");
  if (!input.city) errors.push("City is required");
  return errors;
}
