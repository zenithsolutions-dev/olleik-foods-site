// "12.50" or "12.5" -> 1250. A comma, a space or anything else is refused, never guessed: "12,50" must not become 1,250.00.
export const dollarsToCents = (text: string): number | null =>
  /^\d{1,7}(\.\d{1,2})?$/.test(text.trim()) ? Math.round(Number(text) * 100) : null;

// The same for a percentage: "12.5" -> 12.5, anything else NaN, which the margin rule refuses with its own message.
export const percentFrom = (text: string): number => (dollarsToCents(text) ?? NaN) / 100;
