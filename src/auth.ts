import { Request, Response, NextFunction } from 'express';

declare module 'express-session' {
  interface SessionData {
    authenticated?: boolean;
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.authenticated) {
    next();
    return;
  }
  res.redirect('/admin/login');
}

export function loginHandler(req: Request, res: Response, next: NextFunction): void {
  const password = (req.body as { password?: unknown } | undefined)?.password;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!adminPassword) {
    next(new Error('ADMIN_PASSWORD is not configured'));
    return;
  }

  if (typeof password !== 'string' || password !== adminPassword) {
    res.redirect('/admin/login?error=1');
    return;
  }

  req.session.regenerate(err => {
    if (err) {
      next(err);
      return;
    }

    req.session.authenticated = true;
    req.session.save(saveError => {
      if (saveError) {
        next(saveError);
        return;
      }
      res.redirect('/admin');
    });
  });
}

export function logoutHandler(req: Request, res: Response, next: NextFunction): void {
  req.session.destroy(err => {
    if (err) {
      next(err);
      return;
    }
    res.clearCookie('connect.sid');
    res.redirect('/admin/login');
  });
}
