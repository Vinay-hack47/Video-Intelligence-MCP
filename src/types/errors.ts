export type VimErrorCode =
  | 'INVALID_INPUT'
  | 'PATH_VALIDATION_ERROR'
  | 'FILE_NOT_FOUND'
  | 'UNSUPPORTED_MEDIA'
  | 'DEPENDENCY_MISSING'
  | 'ANALYSIS_NOT_FOUND'
  | 'FRAME_NOT_FOUND'
  | 'TRANSCRIPTION_UNAVAILABLE'
  | 'OCR_UNAVAILABLE'
  | 'PROCESS_TIMEOUT'
  | 'PROCESSING_FAILED';

/**
 * Structured domain error surfaced cleanly across coordinator and MCP layers.
 */
export class VimError extends Error {
  readonly code: VimErrorCode;
  readonly details?: Record<string, unknown>;
  readonly hint?: string;

  constructor(
    code: VimErrorCode,
    message: string,
    options: {
      details?: Record<string, unknown>;
      hint?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'VimError';
    this.code = code;
    this.details = options.details;
    this.hint = options.hint;
  }

  toJSON(): {
    error: {
      code: VimErrorCode;
      message: string;
      hint?: string;
      details?: Record<string, unknown>;
    };
  } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint ? { hint: this.hint } : {}),
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function isVimError(error: unknown): error is VimError {
  return error instanceof VimError;
}
