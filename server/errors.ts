// Errors the engine and its domain modules raise toward the API. The API maps any error with a
// numeric `status` to that HTTP status, so callers never need to know which module threw.

/** Error with an HTTP-ish status: 400 invalid input, 404 unknown run/workflow/context/step/artifact/request, 409 invalid state. */
export class EngineError extends Error {
  readonly status: number;
  /** Validation problems, when the error is an invalid workflow. */
  readonly problems?: string[];
  constructor(status: number, message: string, problems?: string[]) {
    super(message);
    this.name = 'EngineError';
    this.status = status;
    if (problems) this.problems = problems;
  }
}
