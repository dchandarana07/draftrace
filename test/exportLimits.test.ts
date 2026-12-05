import { expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { admitExport, releaseExport, checkExportBytes, MAX_EXPORT_BYTES } from '../server/lib/exportLimits'
const response = () => ({ locals: {}, status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() })
it('retains export capacity until the work releases it and releases exactly once', () => {
  const a = response(), b = response(), c = response(), next = vi.fn()
  admitExport({} as Request, a as unknown as Response, next)
  expect(next).toHaveBeenCalledOnce()
  admitExport({} as Request, b as unknown as Response, next)
  expect(b.status).toHaveBeenCalledWith(503)
  releaseExport(a as unknown as Response); releaseExport(a as unknown as Response)
  admitExport({} as Request, c as unknown as Response, next)
  expect(next).toHaveBeenCalledTimes(2)
  releaseExport(c as unknown as Response)
})
it('fails explicitly above the byte budget', () => {
  expect(() => checkExportBytes(MAX_EXPORT_BYTES)).not.toThrow()
  expect(() => checkExportBytes(MAX_EXPORT_BYTES + 1)).toThrow('Export exceeds')
})
