import type { Request } from 'express';

export type Role = 'owner' | 'centre_admin' | 'doctor' | 'assistant' | 'front_desk';

export interface AuthUser {
  id: string;
  sessionId: string;
}

export interface OrgContext {
  id: string;
  type: 'practice' | 'centre';
  name: string;
  roles: Role[];
  /** Set when the caller is a doctor in this organization. */
  doctorId: string | null;
}

export interface AppRequest extends Request {
  user?: AuthUser;
  org?: OrgContext;
}

export interface AccessTokenPayload {
  sub: string;
  sid: string;
}
