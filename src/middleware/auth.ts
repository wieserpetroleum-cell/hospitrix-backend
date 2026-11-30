import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { withTenantTx } from '../config/database';

export interface AuthUserPayload {
  userId: string;
  tenantId: string;
  membershipId: string;
  email: string;
  name: string;
  roles: string[];
  activeRole: string;
  actedAsRole: string;
}

export interface AuthRequest extends Request {
  user?: AuthUserPayload;
}

export const authenticate = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'No token provided' });

    const decoded = jwt.verify(token, env.JWT_SECRET) as AuthUserPayload;
    if (!decoded?.userId || !decoded?.tenantId || !decoded?.membershipId) {
      return res.status(401).json({ error: 'Invalid token payload' });
    }

    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
};

export const requireRole = (allowedRoles: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    const has = req.user.roles.some((r) => allowedRoles.includes(r));
    if (!has) {
      return res.status(403).json({ error: 'Insufficient role permissions' });
    }
    next();
  };
};

export const requirePermission = (moduleName: string, action: string) => {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const allowed = await withTenantTx(
        {
          tenantId: req.user.tenantId,
          membershipId: req.user.membershipId,
          userId: req.user.userId,
        },
        async (client) => {
          const r = await client.query<{ ok: boolean }>(
            'SELECT app.has_permission($1, $2) AS ok',
            [moduleName, action],
          );
          return Boolean(r.rows[0]?.ok);
        },
      );
      if (!allowed) {
        return res.status(403).json({ error: `Permission denied: ${moduleName}:${action}` });
      }
      next();
    } catch (err) {
      console.error('Permission check error:', err);
      return res.status(500).json({ error: 'Authorization check failed' });
    }
  };
};

export const checkModule = (moduleKey: string) => {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const enabled = await withTenantTx(
        {
          tenantId: req.user.tenantId,
          membershipId: req.user.membershipId,
          userId: req.user.userId,
        },
        async (client) => {
          const r = await client.query<{ enabled: boolean }>(
            'SELECT enabled FROM hms.tenant_modules WHERE module_key = $1',
            [moduleKey],
          );
          return Boolean(r.rows[0]?.enabled);
        },
      );
      if (!enabled) {
        return res.status(403).json({ error: `Module '${moduleKey}' is disabled for this hospital` });
      }
      next();
    } catch (err) {
      console.error('Module check error:', err);
      return res.status(500).json({ error: 'Module check failed' });
    }
  };
};
