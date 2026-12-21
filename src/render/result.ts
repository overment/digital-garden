// Extracted from Wonderlands (MIT), revision 8cce218579fd963f3c0b6008321071271c09c72f.
// Copyright (c) 2026 overment. See THIRD-PARTY-NOTICES.md.
export type Result<TValue, TError> = { ok: true; value: TValue } | { ok: false; error: TError }

export const ok = <TValue>(value: TValue): Result<TValue, never> => ({
  ok: true,
  value,
})

export const err = <TError>(error: TError): Result<never, TError> => ({
  error,
  ok: false,
})
