// Error types with the same names and message shape Playwright uses, so code that checks
// `e.name === 'TimeoutError'` keeps working after the swap.
class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

// Raised for Playwright API surface that pwnative does not implement yet. Failing loudly is
// deliberate: a silent no-op would make a script look like it worked.
class NotImplementedError extends Error {
  constructor(what) {
    super(`pwnative: ${what} is not implemented yet`);
    this.name = 'NotImplementedError';
  }
}

module.exports = { TimeoutError, NotImplementedError };
