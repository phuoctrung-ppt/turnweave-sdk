/**
 * Environment for code-search worker processes. Workers never need provider
 * credentials; they need a home/cache location, temp space and proxy/CA
 * settings for model downloads.
 */
const ALLOWED = [
  'PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'XDG_CACHE_HOME',
  'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]

export function workerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of ALLOWED) if (source[name] !== undefined) env[name] = source[name]
  return env
}
