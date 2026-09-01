import { setGlobalDispatcher, ProxyAgent } from 'undici';
const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
if (proxy) {
  setGlobalDispatcher(new ProxyAgent(proxy));
  process.emitWarning(`Global undici proxy enabled: ${proxy.replace(/:\/\/[^@]+@/, '://<redacted>@')}`, { code: 'TDAI_PROXY_AGENT' });
}
