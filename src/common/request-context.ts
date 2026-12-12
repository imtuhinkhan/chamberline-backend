import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

const storage = new AsyncLocalStorage<RequestMeta>();

/** Keeps the caller's IP and device string available to the audit log without threading them through every call. */
export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  storage.run({ ip: req.ip ?? null, userAgent: req.headers['user-agent']?.slice(0, 300) ?? null }, next);
}

export function requestMeta(): RequestMeta {
  return storage.getStore() ?? { ip: null, userAgent: null };
}
