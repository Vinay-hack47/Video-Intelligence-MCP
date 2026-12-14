import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { sanitizeErrorMessage } from '../security/path-validation.js';
import { isVimError, VimError } from '../types/errors.js';

export function parseToolArgs<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    throw new VimError(
      'INVALID_INPUT',
      parsed.error.issues.map((issue) => issue.message).join('; '),
    );
  }
  return parsed.data;
}

export function jsonTextResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  };
}

export function errorToolResult(error: unknown): CallToolResult {
  if (isVimError(error)) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(error.toJSON()),
        },
      ],
    };
  }

  const fallback = new VimError('PROCESSING_FAILED', sanitizeErrorMessage(error));
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(fallback.toJSON()),
      },
    ],
  };
}

export async function executeToolSafely(
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return errorToolResult(error);
  }
}
