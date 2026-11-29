// Which command failures are the network's fault (CYC-444). Only these are retried and, when the retries run out,
// wait instead of blocking. Permission, authentication, missing branch and merge conflicts are not network errors.

const NETWORK_PATTERNS: RegExp[] = [
  /could not resolve host/i,
  /temporary failure in name resolution/i,
  /connection reset/i,
  /connection refused/i,
  /connection timed out/i,
  /operation timed out/i,
  /network is unreachable/i,
  /tls handshake timeout/i,
  /unable to access/i,
  /i\/o timeout/i,
  /\b(unexpected|early) EOF\b/i,
  /: EOF$/m,
  /\bHTTP:? ?50[234]\b/i,
  /\b50[234] (bad gateway|service unavailable|gateway time-?out)/i,
  /\b(bad gateway|service unavailable|gateway time-?out)\b/i,
  // GitHub's occasional server-side failures (CYC-563): the GraphQL "Something went wrong" apology and a bare 500.
  /GraphQL: Something went wrong while executing your query/i,
  /\bHTTP:? ?500\b/i,
  /\binternal server error\b/i,
  /error connecting to /i,
  /^tracker \S+: HTTP 5\d\d\b/m,
  /(gh|git)\b[^\n]* 超时/,
  /returned error: 50[234]/i,
  /the remote end hung up unexpectedly/i,
  // GitHub's occasional reasonless rejection of a good push (CYC-559); a rejection with a stated reason is not one.
  /\[remote rejected\][^\n]*\((failed|internal server error)\)\s*$/im,
];

// What an authentication or permission failure looks like; these win over a network-looking line such as
// "fatal: unable to access '…': The requested URL returned error: 403".
const NOT_NETWORK_PATTERNS: RegExp[] = [
  /authentication failed/i,
  /permission denied/i,
  /ssl certificate problem|certificate verify failed|x509:/i,
  /proxy (error|authentication)/i,
  /\b(HTTP|returned error:?) ?(400|407|422|429)\b/i,
  /requested URL returned error: (400|401|403|404|422|429)/i,
  /\bHTTP 40[0134]\b/i,
  /bad credentials/i,
  /couldn't find remote ref/i,
  /merge conflict/i,
  /\[rejected\]/,
  // A remote rejection that states a reason (hook declined, protected branch, workflow scope, repository rules, secret scan).
  /\[remote rejected\][^\n]*\((?!(failed|internal server error)\)\s*$)[^\n]*\)\s*$/im,
  /non-fast-forward/i,
];

export const isNetworkError = (output: string): boolean => {
  if (NOT_NETWORK_PATTERNS.some((p) => p.test(output))) return false;
  return NETWORK_PATTERNS.some((p) => p.test(output));
};
