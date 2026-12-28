import { displayPath } from './git';

// Git addresses that come from a `remote` line or the command line. A shared file is written by somebody else, so only
// forms that name a repository pass; Git also accepts forms that start a program (`ext::`, any unknown scheme).

const SCHEMES = ['https', 'http', 'ssh', 'git', 'file', 'git+ssh', 'ssh+git'];

interface Address {
  kind: 'url' | 'scp' | 'absolute' | 'relative';
  scheme?: string;
  /** Everything before the "@", a password included. */
  user?: string;
  host?: string;
  path: string;
}

function parseAddress(url: string): Address {
  // Git also takes a digit first, and starts `git-remote-<scheme>` for one it does not know.
  const scheme = /^([A-Za-z0-9][A-Za-z0-9+.-]*):\/\/([^/\\]*)(.*)$/s.exec(url);
  if (scheme) {
    const at = scheme[2].lastIndexOf('@');
    return {
      kind: 'url',
      scheme: scheme[1],
      ...(at === -1 ? {} : { user: scheme[2].slice(0, at) }),
      host: scheme[2].slice(at + 1).replace(/:\d*$/, ''),
      path: scheme[3],
    };
  }
  if (/^([A-Za-z]:)?[\\/]/.test(url)) {
    return { kind: 'absolute', path: url };
  }
  // Git reads `host:path` as SSH only when no slash comes before the colon.
  const scp = /^(?:([^/]*)@)?(\[[^\]/]*\]|[^:/@]+):(.*)$/s.exec(url);
  return scp
    ? { kind: 'scp', ...(scp[1] === undefined ? {} : { user: scp[1] }), host: scp[2], path: scp[3] }
    : { kind: 'relative', path: url };
}

export function isRelativePath(url: string): boolean {
  return remoteUrlProblem(url, false) === undefined && parseAddress(url).kind === 'relative';
}

/**
 * Why Workler does not hand `url` to Git, or undefined. `shared`: it stands in a file other people use, so an address
 * that depends on the folder it is used in, or that makes Windows log in to a file server, is refused too.
 */
export function remoteUrlProblem(url: string, shared: boolean): string | undefined {
  if (url === '') {
    return 'it is empty';
  }
  if (/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(url)) {
    return 'it holds control characters';
  }
  if (url.startsWith('-')) {
    return 'it starts with "-", which Git reads as an option';
  }
  if (/^[A-Za-z0-9+.-]*::/.test(url)) {
    return '"<name>::" addresses run a program';
  }
  const address = parseAddress(url);
  if (address.scheme !== undefined && !SCHEMES.includes(address.scheme)) {
    return `"${address.scheme}://" is not supported (use ${SCHEMES.slice(0, 5).join(', ')})`;
  }
  // ssh would read either as an option.
  if (/^(-|%2d)/i.test(address.host ?? '') || /^(-|%2d)/i.test(address.user ?? '') || (address.kind === 'scp' && address.path.startsWith('-'))) {
    return 'its host, user or path starts with "-"';
  }
  if (!shared) {
    return undefined;
  }
  if (address.kind === 'relative') {
    return 'it is a relative path, which means another place on each machine';
  }
  if (address.kind === 'absolute' || address.scheme === 'file') {
    // Byte by byte, as Git does: a path need not be UTF-8.
    const target = address.scheme === 'file' ? address.path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : address.path;
    // Windows logs in to the server of `\\server\share` and `\??\UNC\...`, in either slash.
    if (/^[\\/]([\\/]|\?\?[\\/])/.test(target) || (address.scheme === 'file' && !target.startsWith('/')) || !['', 'localhost', undefined].includes(address.host)) {
      return 'it names a file server';
    }
  }
  return undefined;
}

/** Why `init` does not write an `origin` into a shared file. The reason never repeats the address: it may hold a secret. */
export function unshareableReason(url: string): string | undefined {
  const problem = remoteUrlProblem(url, false);
  if (problem !== undefined) {
    return `its origin cannot be used: ${problem}`;
  }
  const address = parseAddress(url);
  if (address.kind === 'absolute' || address.kind === 'relative' || address.scheme === 'file') {
    return 'its origin is a path on this machine';
  }
  const ssh = address.kind === 'scp' || address.scheme?.includes('ssh');
  if ((address.user !== undefined && !(ssh && address.user === 'git')) || address.path.includes('@')) {
    return 'its origin holds a login';
  }
  if (/[?#]/.test(url)) {
    return 'its origin may hold a token (it has a "?" or "#" part)';
  }
  const host = address.host ?? '';
  // An SSH alias from ~/.ssh/config, a url.insteadOf shorthand, or localhost.
  if (host.startsWith('[') ? /^\[(::1?|0*(:0*)*:0*1)\]$/.test(host) : !host.includes('.') || /^(127\.|0\.0\.0\.0$)/.test(host) || /\.localhost$/i.test(host)) {
    return 'its origin names a host that may exist only for this machine';
  }
  return undefined;
}

/** For messages: without the user, password and query a URL may hold, and always with the host Git contacts. */
export function displayUrl(url: string): string {
  const address = parseAddress(url);
  if (address.kind !== 'url') {
    return displayPath(url);
  }
  const authority = url.slice(`${address.scheme}://`.length, url.length - address.path.length);
  // In `https://me:pass/word@host` Git reads `me` as the host and the password as port and path.
  // In `https://host?token=x` the query comes right after the host.
  if (/[?#]/.test(authority) || (address.user === undefined && address.path.includes('@') && authority.replace(/^\[[^\]]*\]/, '').includes(':'))) {
    return `${address.scheme}://***`;
  }
  const user = address.user === undefined || address.user === 'git' ? '' : '***@';
  const shown = user === '' ? authority : `${user}${authority.slice(authority.lastIndexOf('@') + 1)}`;
  return displayPath(`${address.scheme}://${shown}${address.path.replace(/[?#].*$/s, '?***')}`);
}

/** The folder `git clone` would pick, or undefined when the address gives no usable name. */
export function folderNameFor(url: string): string | undefined {
  const address = parseAddress(url);
  const pathOnly = address.kind === 'url' ? address.path.replace(/[?#].*$/s, '') : address.path;
  const trimmed = pathOnly.replace(/[\\/]+$/, '').replace(/[\\/]\.git$/, '');
  const name = (trimmed.split(/[\\/]/).pop() ?? '').replace(/\.git$/, '');
  return name === '' || name === '.' || name === '..' || name.startsWith('-') ? undefined : name;
}
