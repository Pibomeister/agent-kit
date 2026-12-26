export function validateBilling(input) {
  const errors = [];
  if (!input.cardholder) errors.push("Cardholder is required");
  if (!/^[^@\s]+@[^@\s]+$/.test(input.receiptEmail ?? "")) errors.push("Receipt email is not valid");
  return errors;
}
