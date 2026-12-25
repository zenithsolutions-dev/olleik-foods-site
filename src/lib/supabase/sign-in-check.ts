// True when the sign-in service did not answer (or was busy), so nothing is known about the visitor. That is not "signed out".
export const signInUnknown = (error: { status?: number } | null) =>
  error !== null && (!error.status || error.status === 429 || error.status >= 500);
