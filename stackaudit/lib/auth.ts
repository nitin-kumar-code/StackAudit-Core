import 'server-only';
import crypto from 'crypto';
import { supabaseAdmin } from './supabase/client';
import {
  ConfigurationError,
  ForbiddenError,
  isLoopbackHost,
  validateDeploymentSecurity,
  validateWorkspaceConfig,
} from './deployment';

export class UnauthorizedError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export { ConfigurationError, ForbiddenError };

export function getConfiguredWorkspaceId(): string {
  return validateWorkspaceConfig();
}

export async function getValidatedWorkspaceId(): Promise<string> {
  validateDeploymentSecurity();
  const id = getConfiguredWorkspaceId();
  const { data: organization, error } = await supabaseAdmin
    .from('organizations')
    .select('id')
    .eq('id', id)
    .maybeSingle();

  if (error || !organization) {
    throw new ConfigurationError(
      'The configured StackAudit workspace was not found. Run the local setup/seed flow or set STACKAUDIT_WORKSPACE_ORG_ID to an existing organization.'
    );
  }
  return id;
}

export async function getAuthOrgId(req: Request): Promise<string> {
  const orgId = await getValidatedWorkspaceId();

  const mode = process.env.STACKAUDIT_DATABASE_MODE;
  if (mode === 'remote') {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      throw new UnauthorizedError('Authentication required in remote mode');
    }
  }

  const deploymentMode = process.env.STACKAUDIT_DEPLOYMENT_MODE?.trim().toLowerCase() || 'local';
  const operatorToken = process.env.STACKAUDIT_OPERATOR_TOKEN?.trim();

  // Cross-origin protection on state-mutating requests in local deployment mode:
  const method = req.method ? req.method.toUpperCase() : 'GET';
  if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(method) && deploymentMode === 'local') {
    const origin = req.headers.get('origin');
    if (origin) {
      let expectedOrigin: string;
      try {
        const requestUrl = new URL(req.url);
        const hostHeader = req.headers.get('host')?.trim();
        expectedOrigin = hostHeader
          ? new URL(`${requestUrl.protocol}//${hostHeader}`).origin
          : requestUrl.origin;
      } catch {
        throw new ForbiddenError('Invalid request host or URL');
      }

      let originUrl: URL;
      try {
        originUrl = new URL(origin);
      } catch {
        throw new ForbiddenError('Invalid request origin');
      }

      if (!isLoopbackHost(originUrl.host) || originUrl.origin !== expectedOrigin) {
        throw new ForbiddenError(
          `Cross-origin request from '${origin}' does not match trusted origin '${expectedOrigin}' in local deployment mode`
        );
      }
    }
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    if (operatorToken) {
      throw new UnauthorizedError('Authentication required: STACKAUDIT_OPERATOR_TOKEN is configured');
    }

    if (deploymentMode === 'local') {
      const host = req.headers.get('host');
      if (host && !isLoopbackHost(host)) {
        throw new ForbiddenError(
          `Unauthenticated operator access via non-loopback host ('${host}') is forbidden in local deployment mode.`
        );
      }
    } else if (deploymentMode === 'private-network') {
      const allowUnauth = process.env.STACKAUDIT_ALLOW_UNAUTHENTICATED_OPERATOR === 'true';
      if (!allowUnauth) {
        throw new UnauthorizedError(
          'In private-network mode, provide STACKAUDIT_OPERATOR_TOKEN or explicitly configure STACKAUDIT_ALLOW_UNAUTHENTICATED_OPERATOR=true'
        );
      }
    }

    return orgId;
  }

  const token = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) throw new UnauthorizedError('Invalid Authorization header');

  // Verify configured operator token via constant-time comparison
  if (operatorToken) {
    const tokenBuf = Buffer.from(token);
    const opBuf = Buffer.from(operatorToken);
    if (tokenBuf.length === opBuf.length && crypto.timingSafeEqual(tokenBuf, opBuf)) {
      return orgId;
    }
  }

  const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !user) throw new UnauthorizedError('Invalid or expired token');
  const userOrgId = user.app_metadata?.organization_id;
  if (!userOrgId || userOrgId !== orgId) {
    throw new ForbiddenError('The authenticated identity is not assigned to the configured local workspace');
  }
  return orgId;
}

export async function getAuthUser(req: Request) {
  const authHeader = req.headers.get('Authorization');
  const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) throw new UnauthorizedError('Missing or invalid Authorization header');
  const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !user) throw new UnauthorizedError('Invalid or expired token');
  return user;
}
