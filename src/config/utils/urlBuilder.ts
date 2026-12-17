/**
 * Utilitário para construção de URLs de APIs externas
 * Considera diferentes ambientes e configurações de deployment
 */
export interface UrlBuilderOptions {
  hostname?: string;
  port?: string;
  path?: string;
  protocol?: 'http' | 'https';
}

/**
 * Detecta se estamos em ambiente de produção
 */
export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Detecta se estamos rodando em container Docker
 */
export function isDockerEnvironment(): boolean {
  return !!process.env.GLOBAL_API_CONTAINER_NAME;
}

/**
 * Constrói URL completa considerando protocolo e porta
 */
export function createApiUrl(options: UrlBuilderOptions): string {
  let { hostname, port, path = '', protocol } = options;
  
  // Auto-detectar protocolo se não fornecido
  if (!protocol) {
    protocol = isProduction() ? 'https' : 'http';
  }
  
  // Se estamos em Docker e hostname é localhost, usar nome do container
  if (isDockerEnvironment() && hostname === 'localhost') {
    hostname = process.env.GLOBAL_API_CONTAINER_NAME;
    
    // Em ambiente Docker, geralmente não precisamos de porta explícita
    if (protocol === 'http' && port === '80') port = '';
    if (protocol === 'https' && port === '443') port = '';
  }
  
  // Construir parte da porta
  const portPart = port ? `:${port}` : '';
  
  // Garantir que path comece com /
  const pathPart = path.startsWith('/') ? path : `/${path}`;
  
  return `${protocol}://${hostname}${portPart}${pathPart}`;
}

/** Base URL of the kodus-ai API, e.g. `https://api.kodus.io`. */
export const KODUS_API_URL_ENV = "KODUS_API_URL";

/**
 * URL of a kodus-ai API route, for every billing -> kodus-ai callback
 * (KodusNotificationClient).
 *
 * `KODUS_API_URL` (a full base URL) wins. Without it, the older
 * `API_BILLING_HOSTNAME_API_ORCHESTRATOR` (+ optional
 * `API_BILLING_PORT_API_ORCHESTRATOR`) still works: a hostname that already
 * carries its scheme is used as the base URL, and a missing port means the
 * scheme's default one.
 *
 * Returns `null` when neither is configured; the client logs that and sends
 * nothing.
 */
export function buildKodusApiUrl(path: string = ''): string | null {
  const pathPart = path.startsWith('/') ? path : `/${path}`;
  const base = (process.env[KODUS_API_URL_ENV] ?? '').trim();
  if (base) return `${base.replace(/\/+$/, '')}${pathPart}`;

  const hostname = (process.env.API_BILLING_HOSTNAME_API_ORCHESTRATOR ?? '').trim();
  if (!hostname) return null;
  if (/^https?:\/\//i.test(hostname)) {
    return `${hostname.replace(/\/+$/, '')}${pathPart}`;
  }
  const port = (process.env.API_BILLING_PORT_API_ORCHESTRATOR ?? '').trim();
  return createApiUrl({ hostname, port, path: pathPart });
}

/**
 * Constrói URL parametrizada substituindo placeholders
 */
export function buildParametrizedUrl(
  urlTemplate: string,
  params: Record<string, string | number | boolean>
): string {
  let finalUrl = urlTemplate;
  
  Object.entries(params).forEach(([key, value]) => {
    finalUrl = finalUrl.replace(`:${key}`, String(value));
  });
  
  return finalUrl;
}