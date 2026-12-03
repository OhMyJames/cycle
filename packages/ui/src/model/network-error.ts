const NETWORK =
  /\btls\b|handshake|time(?:d)?[ -]?out|\bdns\b|no such host|getaddrinfo|\bENOTFOUND\b|\bECONN(?:REFUSED|RESET)\b|\bETIMEDOUT\b|connection (?:refused|reset)/i;
export const isNetworkError = (message: string | undefined): boolean =>
  message !== undefined && NETWORK.test(message);
